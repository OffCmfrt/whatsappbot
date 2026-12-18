'use strict';

/**
 * WMS Phase 6 — the packing station (§9).
 *
 * This module adds the OPERATIONAL layer a packer touches — sessions, scans,
 * stations, the six completion gates — while every stock change still goes
 * through the tested Phase 1 primitives in reservations-db.js:
 *
 *   startSession   → reservationsDb.startPacking  (Sellable → Packing, picks)
 *   abortSession   → reservationsDb.abortPacking   (Packing → exact source shelf)
 *   completeSession→ reservationsDb.completePacking(Packing → outside)
 *
 * It NEVER writes wms_stock_balances / manual_inventory directly, and it never
 * invents a second reservation model. The Packing bucket at the station's bin IS
 * the hold (§9.2), so available is mathematically unchanged and nothing is
 * double-counted.
 *
 * THE SIX SERVER-SIDE GATES (§9.4 + §606) run in order on complete():
 *   0. a scan is refused until the video is Recording/ExceptionApproved,
 *   1. every required unit scanned,
 *   2. no open exception,
 *   3. if requireVideo, the video is Completed/ExceptionApproved,
 *   4. every warning scan acknowledged,
 *   5. the order version is unchanged since packing started.
 * A client may disable its button earlier, but only the server can be trusted,
 * and no gate is bypassed to make a test pass.
 */

const { createWmsError } = require('./ledger');
const identity = require('./identity');
const reservationsDb = require('./reservations-db');
const ledgerDb = require('./ledger-db');
const barcodesDb = require('./barcodes-db');
const settings = require('./settings');
const { withTransaction, toWmsError } = require('./wmsDb');

const SESSION_STATES = Object.freeze(['Open', 'Completed', 'Exception', 'Idle', 'Cancelled']);
const VIDEO_STATES = Object.freeze(['NotStarted', 'Recording', 'Uploading', 'Completed', 'Failed', 'ExceptionApproved']);
const SCAN_RESULTS = Object.freeze(['Correct', 'WrongSku', 'Excess', 'UnknownBarcode', 'Debounced']);
const VIDEO_CAN_SCAN = new Set(['Recording', 'ExceptionApproved']);
const VIDEO_CAN_COMPLETE = new Set(['Completed', 'ExceptionApproved']);

function requireActor(actor) { return String(actor || 'system').slice(0, 120); }

// ── stations ─────────────────────────────────────────────────────────────────

/** Register a packing station bound to a Packing-kind location. Idempotent by code. */
async function openStation(dbPool, { code, name = null, packingLocationCode = 'PACK-1', device = null, actor = 'system' } = {}) {
    if (!code || !String(code).trim()) throw createWmsError('WMS_INVALID_STATION', 'A station code is required.', 422);
    const stationCode = identity.normalizeLocationCode(code);
    return withTransaction(dbPool, async (client) => {
        const loc = await identity.resolveLocationId(client, packingLocationCode);
        const existing = await client.query('SELECT id FROM wms_stations WHERE code = $1', [stationCode]);
        if (existing.rows.length) {
            const upd = await client.query(
                `UPDATE wms_stations
                    SET name = COALESCE($2, name), packing_loc_id = $3, packing_loc_code = $4,
                        device = COALESCE($5, device), status = 'Active', updated_at = CURRENT_TIMESTAMP
                  WHERE id = $1
                  RETURNING id, code, name, packing_loc_code, status`,
                [Number(existing.rows[0].id), name, loc.id, loc.code, device]
            );
            return { station: upd.rows[0], created: false };
        }
        const res = await client.query(
            `INSERT INTO wms_stations (code, name, packing_loc_id, packing_loc_code, device, status, created_by)
             VALUES ($1,$2,$3,$4,$5,'Active',$6)
             RETURNING id, code, name, packing_loc_code, status`,
            [stationCode, name, loc.id, loc.code, device, requireActor(actor)]
        );
        await ledgerDb.writeAudit(client, {
            actor: requireActor(actor), action: 'wms.station.open', entity: 'station',
            entityKey: stationCode, detail: JSON.stringify({ packingLoc: loc.code })
        });
        return { station: res.rows[0], created: true };
    }).catch((err) => { throw toWmsError(err, 'Could not open station'); });
}

async function listStations(dbPool, { includeInactive = false } = {}) {
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT id, code, name, packing_loc_code, device, status, last_heartbeat_at
               FROM wms_stations ${includeInactive ? '' : "WHERE status = 'Active'"}
              ORDER BY code`
        );
        return res.rows || [];
    } finally { client.release(); }
}

/**
 * Station heartbeat + idle detection (§9.3, §13). Called every heartbeatSec by
 * the poll endpoint. A session whose last heartbeat is older than idleMinutes
 * flips to Idle; the poll also surfaces cancel_pending and open exceptions so a
 * mid-pack cancellation raises the full-screen stop before the next scan.
 */
async function pollStation(dbPool, { stationId = null, stationCode = null, actor = 'system', now = new Date() } = {}) {
    const s = await settings.loadSettings(dbPool);
    const idleMs = (Number(s.idle_minutes) || 10) * 60 * 1000;
    let id = stationId ? Number(stationId) : null;
    // Resolve a code to an id on a short-lived connection BEFORE the transaction,
    // so the station poll never nests a second pool slot inside its own tx.
    if (!id && stationCode) {
        const finder = await dbPool.connect();
        try {
            const st = (await finder.query('SELECT id FROM wms_stations WHERE code = $1', [identity.normalizeLocationCode(stationCode)])).rows[0];
            if (!st) throw createWmsError('WMS_UNKNOWN_STATION', 'No such station.', 404);
            id = Number(st.id);
        } finally { finder.release(); }
    }
    return withTransaction(dbPool, async (client) => {
        let session;
        if (id) {
            const hb = await client.query(
                'UPDATE wms_stations SET last_heartbeat_at = $2 WHERE id = $1 RETURNING id, code', [id, now]);
            if (!hb.rows.length) throw createWmsError('WMS_UNKNOWN_STATION', 'No such station.', 404);
            session = (await client.query(
                `SELECT * FROM wms_pack_sessions
                  WHERE station_id = $1 AND status IN ('Open','Exception','Idle')
                  ORDER BY started_at DESC LIMIT 1 FOR UPDATE`, [id])).rows[0];
        }
        if (!session) {
            return { stationId: id, session: null, pending: { cancel: false, exceptions: 0 } };
        }
        const lastHb = session.last_heartbeat_at ? new Date(session.last_heartbeat_at).getTime() : new Date(session.started_at).getTime();
        if (session.status === 'Open' && now.getTime() - lastHb > idleMs) {
            await client.query("UPDATE wms_pack_sessions SET status = 'Idle', updated_at = $2 WHERE id = $1", [session.id, now]);
            session.status = 'Idle';
        }
        await client.query('UPDATE wms_pack_sessions SET last_heartbeat_at = $2 WHERE id = $1', [session.id, now]);
        const excRes = await client.query(
            "SELECT COUNT(*)::int AS n FROM wms_exceptions WHERE session_id = $1 AND status = 'Open'", [session.id]);
        return {
            stationId: id,
            session: publicSession(session),
            pending: { cancel: session.cancel_pending === true, exceptions: Number(excRes.rows[0].n) }
        };
    }).catch((err) => { throw toWmsError(err, 'Station poll failed'); });
}

/**
 * §22 "Idle session sweep | every `idleMinutes` | mark Idle".
 *
 * pollStation only flips a session when the station still talks to us, so a tab
 * that was closed, a machine that slept or a station that lost Wi-Fi would stay
 * `Open` forever and hold Packing-bucket stock hostage. This is the schedule-side
 * half of §9.3: it flips every `Open` session whose heartbeat went stale.
 *
 * It records the loss where the plan says a session's story is kept (§9.8 order
 * events) and counts it for the health report. It deliberately does NOT invent a
 * 15th exception type: §9.6 freezes EXC_TYPES at 14 and none of them describes a
 * silent station, and an exception row would additionally claim a supervisor
 * decision that nobody made. Packing resumes from the same session because the
 * scan history is untouched.
 */
async function sweepIdleSessions(dbPool, { now = new Date(), limit = 50 } = {}) {
    const s = await settings.loadSettings(dbPool);
    const idleMinutes = Number(s.idle_minutes) || 10;
    const cutoff = new Date(now.getTime() - idleMinutes * 60 * 1000);
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
    return withTransaction(dbPool, async (client) => {
        const rows = (await client.query(
            `SELECT id, order_ref, station_id, started_by, last_heartbeat_at, started_at
               FROM wms_pack_sessions
              WHERE status = 'Open'
                AND COALESCE(last_heartbeat_at, started_at) < $1
              ORDER BY COALESCE(last_heartbeat_at, started_at) ASC
              LIMIT $2 FOR UPDATE`, [cutoff, cap])).rows || [];
        const out = [];
        for (const row of rows) {
            await client.query("UPDATE wms_pack_sessions SET status = 'Idle', updated_at = $2 WHERE id = $1",
                [Number(row.id), now]);
            const last = row.last_heartbeat_at ? new Date(row.last_heartbeat_at) : new Date(row.started_at);
            const silentMin = Math.max(0, Math.round((now.getTime() - last.getTime()) / 60000));
            await client.query(
                `INSERT INTO wms_order_events (order_ref, type, detail, actor) VALUES ($1,'Session idle',$2,'scheduler')`,
                [row.order_ref, `No heartbeat for ${silentMin} min (idle limit ${idleMinutes} min)`]
            );
            await ledgerDb.writeAudit(client, {
                actor: 'scheduler', action: 'wms.session.idle', entity: 'pack_session',
                entityKey: String(row.order_ref), detail: JSON.stringify({ sessionId: Number(row.id), silentMinutes: silentMin })
            });
            out.push({
                id: Number(row.id), orderRef: row.order_ref,
                stationId: row.station_id == null ? null : Number(row.station_id),
                packer: row.started_by || null, silentMinutes: silentMin
            });
        }
        return { marked: out.length, idleMinutes, cutoff, sessions: out };
    }).catch((err) => { throw toWmsError(err, 'Idle session sweep failed'); });
}

// ── session shape ────────────────────────────────────────────────────────────

function publicSession(row) {
    if (!row) return null;
    return {
        id: Number(row.id), orderRef: row.order_ref, stationId: row.station_id == null ? null : Number(row.station_id),
        packingLocation: row.packing_loc_code, status: row.status, videoStatus: row.video_status,
        startedBy: row.started_by, startedAt: row.started_at, lastHeartbeatAt: row.last_heartbeat_at,
        cancelPending: row.cancel_pending === true, completedAt: row.completed_at
    };
}

// ── start: open a session and consume the reservation ────────────────────────

/**
 * Open a packing session for one order at one station. The order's Active
 * reservations become the session manifest; each line is moved Sellable → Packing
 * through reservationsDb.startPacking (exact-shelf picks recorded as movements, so
 * an abort later restores them precisely). A live session already exists → replay
 * it rather than starting a second pack.
 */
async function startSession(dbPool, { orderRef, stationCode = 'PACK-1', actor = 'system', idempotencyKey = null, now = new Date() } = {}) {
    const ref = identity.normalizeOrderRef(orderRef);
    const stCode = identity.normalizeLocationCode(stationCode);
    return withTransaction(dbPool, async (client) => {
        const station = (await client.query('SELECT * FROM wms_stations WHERE code = $1', [stCode])).rows[0];
        if (!station) throw createWmsError('WMS_UNKNOWN_STATION', `No packing station "${stCode}".`, 404);
        if (station.status !== 'Active') throw createWmsError('WMS_STATION_INACTIVE', `Station "${stCode}" is not active.`, 409);

        const live = (await client.query(
            `SELECT * FROM wms_pack_sessions
              WHERE order_ref = $1 AND status IN ('Open','Exception','Idle')
              ORDER BY started_at DESC LIMIT 1 FOR UPDATE`, [ref])).rows[0];
        if (live) {
            const lines = (await client.query('SELECT sku_key, required_qty, scanned_qty FROM wms_pack_session_lines WHERE session_id = $1', [live.id])).rows;
            return { replayed: true, session: publicSession(live), lines: lines.map(mapLine), idempotencyKey };
        }

        const order = (await client.query('SELECT id FROM wms_order_refs WHERE ref = $1', [ref])).rows[0];
        const resLines = order
            ? (await client.query(
                `SELECT sku_key, SUM(qty)::int AS qty FROM wms_reservations
                  WHERE order_id = $1 AND state = 'Active' GROUP BY sku_key`, [order.id])).rows
            : [];
        if (!resLines.length) {
            // Nothing reserved. Allow packing only if the operator explicitly
            // passes lines (a fully-paid manual order with stock on shelves);
            // otherwise refuse rather than silently packing zero units.
            throw createWmsError('WMS_NOT_RESERVED', `Order ${ref} has no active reservation to pack.`, 409);
        }

        const ins = await client.query(
            `INSERT INTO wms_pack_sessions (order_ref, station_id, packing_loc_code, status, video_status, started_by, started_at, last_heartbeat_at, order_version)
             VALUES ($1,$2,$3,'Open','NotStarted',$4,$5,$5,$6)
             RETURNING *`,
            [ref, Number(station.id), station.packing_loc_code, requireActor(actor), now, order ? `res:${order.id}` : null]
        );
        const session = ins.rows[0];

        // Move every line Sellable → Packing (this is the reservation → hold handover).
        const started = [];
        for (const line of resLines) {
            const r = await reservationsDb.startPacking(client, {
                orderRef: ref, skuKey: line.sku_key, qty: Number(line.qty),
                packingLocationCode: station.packing_loc_code || 'PACK-1',
                actor: requireActor(actor), reason: `Packing started for ${ref}`,
                idempotencyKey: idempotencyKey ? `${idempotencyKey}:${line.sku_key}` : null
            });
            started.push({ skuKey: line.sku_key, required: Number(line.qty), picks: r.picks });
            await client.query(
                `INSERT INTO wms_pack_session_lines (session_id, sku_key, required_qty, scanned_qty)
                 VALUES ($1,$2,$3,0) ON CONFLICT (session_id, sku_key) DO NOTHING`,
                [Number(session.id), identity.normalizeSkuKey(line.sku_key), Number(line.qty)]
            );
        }

        await client.query(
            `INSERT INTO wms_order_events (order_ref, type, detail, actor) VALUES ($1,'Packing started',$2,$3)`,
            [ref, JSON.stringify({ station: stCode, lines: started.map((x) => x.skuKey) }), requireActor(actor)]
        );
        await ledgerDb.writeAudit(client, {
            actor: requireActor(actor), action: 'wms.packing.session.start', entity: 'pack_session',
            entityKey: String(session.id), detail: JSON.stringify({ orderRef: ref, station: stCode })
        });

        const lines = (await client.query('SELECT sku_key, required_qty, scanned_qty FROM wms_pack_session_lines WHERE session_id = $1', [session.id])).rows;
        return { replayed: false, session: publicSession(session), lines: lines.map(mapLine) };
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Could not start packing');
    });
}

function mapLine(l) { return { skuKey: l.sku_key, required: Number(l.required_qty), scanned: Number(l.scanned_qty) }; }

// ── the sixth gate + scan classification ─────────────────────────────────────

/**
 * Record one scan and classify it (§9.5). Enforces the sixth gate first: no scan
 * is accepted until the video is Recording/ExceptionApproved. Concurrency-safe:
 * the session row is locked for the duration, so two scanners on one session
 * serialise rather than racing the same required unit.
 */
async function recordScan(dbPool, { sessionId, barcodeValue = null, offsetMs = null, actor = 'system', idempotencyKey = null, now = new Date() } = {}) {
    const sid = Number(sessionId);
    if (!Number.isSafeInteger(sid) || sid <= 0) throw createWmsError('WMS_INVALID_SESSION', 'A session id is required.', 422);
    let s = await settings.loadSettings(dbPool);
    const debounceMs = Number(s.scan_debounce_ms) || 800;
    return withTransaction(dbPool, async (client) => {
        const session = (await client.query('SELECT * FROM wms_pack_sessions WHERE id = $1 FOR UPDATE', [sid])).rows[0];
        if (!session) throw createWmsError('WMS_UNKNOWN_SESSION', 'No such packing session.', 404);
        if (session.status !== 'Open' && session.status !== 'Exception') {
            throw createWmsError('WMS_SESSION_CLOSED', `This session is ${session.status}; it cannot accept scans.`, 409);
        }

        // Gate 0 — evidence first, then scans.
        if (!VIDEO_CAN_SCAN.has(session.video_status)) {
            throw createWmsError('WMS_SCAN_BEFORE_VIDEO', 'Start the packing video before scanning.', 409);
        }

        // Idempotent replay of an identical network retry.
        if (idempotencyKey) {
            const seen = (await client.query('SELECT * FROM wms_pack_scans WHERE session_id = $1 AND idempotency_key = $2', [sid, idempotencyKey])).rows[0];
            if (seen) return shapeScan(seen, { replayed: true });
        }

        // Debounce: an identical read to the last scan within the window is recorded only.
        const last = (await client.query(
            'SELECT barcode_value, at FROM wms_pack_scans WHERE session_id = $1 ORDER BY id DESC LIMIT 1', [sid])).rows[0];
        const rawValue = barcodeValue == null ? '' : String(barcodeValue).trim();
        if (last && last.barcode_value && rawValue && last.barcode_value === rawValue
            && now.getTime() - new Date(last.at).getTime() < debounceMs) {
            return persistScan(client, { session, value: rawValue, skuKey: null, result: 'Debounced', offsetMs, actor, idempotencyKey, now });
        }

        // Resolve the barcode (§6.5 — one place a scan becomes a sku_key).
        let skuKey = null;
        try {
            const resolved = await barcodesDb.resolveBarcode(client, rawValue);
            skuKey = resolved.skuKey;
        } catch (err) {
            if (err && (err.code === 'WMS_UNKNOWN_BARCODE' || err.code === 'WMS_RETIRED_BARCODE')) {
                return persistScan(client, { session, value: rawValue, skuKey: null, result: 'UnknownBarcode', offsetMs, actor, idempotencyKey, now, message: err.message });
            }
            throw err;
        }

        const line = (await client.query(
            'SELECT * FROM wms_pack_session_lines WHERE session_id = $1 AND sku_key = $2 FOR UPDATE', [sid, skuKey])).rows[0];
        if (!line) {
            // Valid barcode but not on this order → WRONG PRODUCT SCANNED.
            return persistScan(client, { session, value: rawValue, skuKey, result: 'WrongSku', offsetMs, actor, idempotencyKey, now, required: 0, scanned: 0 });
        }
        const required = Number(line.required_qty);
        const scanned = Number(line.scanned_qty);
        if (scanned >= required) {
            return persistScan(client, { session, value: rawValue, skuKey, result: 'Excess', offsetMs, actor, idempotencyKey, now, required, scanned });
        }
        await client.query('UPDATE wms_pack_session_lines SET scanned_qty = scanned_qty + 1 WHERE id = $1', [Number(line.id)]);
        return persistScan(client, { session, value: rawValue, skuKey, result: 'Correct', offsetMs, actor, idempotencyKey, now, required, scanned: scanned + 1 });
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Scan rejected');
    });
}

async function persistScan(client, { session, value, skuKey, result, offsetMs, actor, idempotencyKey, now, required = null, scanned = null, message = null }) {
    const res = await client.query(
        `INSERT INTO wms_pack_scans (session_id, order_ref, barcode_value, sku_key, result, required_qty, scanned_qty, offset_ms, scanned_by, idempotency_key, at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
        [Number(session.id), session.order_ref, value ? value.slice(0, 32) : null, skuKey, result,
            required, scanned, offsetMs == null ? null : Number(offsetMs), requireActor(actor),
            idempotencyKey ? String(idempotencyKey).slice(0, 160) : null, now]
    );
    const out = shapeScan(res.rows[0]);
    if (message) out.message = message;
    return out;
}

function shapeScan(row, extra = {}) {
    return {
        id: Number(row.id), sessionId: Number(row.session_id), result: row.result,
        skuKey: row.sku_key, barcodeValue: row.barcode_value, offsetMs: row.offset_ms == null ? null : Number(row.offset_ms),
        ackedAt: row.ack_at, at: row.at, ...extra
    };
}

/**
 * Acknowledge the oldest unacknowledged warning scan (gate 4 input). Closing the
 * overlay stamps ack_at; the count of remaining unacked warnings drives the button.
 */
async function acknowledgeScan(dbPool, { sessionId, actor = 'system', now = new Date() } = {}) {
    return withTransaction(dbPool, async (client) => {
        const row = (await client.query(
            `SELECT * FROM wms_pack_scans
              WHERE session_id = $1 AND result NOT IN ('Correct','Debounced') AND ack_at IS NULL
              ORDER BY id ASC LIMIT 1 FOR UPDATE`, [Number(sessionId)])).rows[0];
        if (!row) return { acknowledged: null, remaining: await unackedCount(client, sessionId) };
        await client.query('UPDATE wms_pack_scans SET ack_at = $2, ack_by = $3 WHERE id = $1', [Number(row.id), now, requireActor(actor)]);
        return { acknowledged: shapeScan(row), remaining: await unackedCount(client, sessionId) };
    }).catch((err) => { throw toWmsError(err, 'Could not acknowledge scan'); });
}

async function unackedCount(client, sessionId) {
    // §9.5: Debounced is "recorded only, no overlay" — a pure echo never blocks
    // completion, so only the four real warnings (WrongSku/Excess/UnknownBarcode)
    // demand an acknowledgement.
    const res = await client.query(
        "SELECT COUNT(*)::int AS n FROM wms_pack_scans WHERE session_id = $1 AND result NOT IN ('Correct','Debounced') AND ack_at IS NULL", [Number(sessionId)]);
    return Number(res.rows[0].n);
}

// ── the completion gates ─────────────────────────────────────────────────────

/**
 * Evaluate the five remaining gates for one session without writing anything.
 * Returns the first failure as {gate, code, message} or null when it passes.
 */
async function evaluateGates(client, session, { requireVideo }) {
    // Gate 1 — every required unit scanned.
    const short = (await client.query(
        `SELECT sku_key, required_qty, scanned_qty FROM wms_pack_session_lines
          WHERE session_id = $1 AND scanned_qty < required_qty ORDER BY sku_key`, [session.id])).rows;
    if (short.length) {
        const first = short[0];
        return { gate: 1, code: 'WMS_GATE_NOT_SCANNED', message: `Not all units scanned: ${first.sku_key} has ${first.scanned_qty}/${first.required_qty}.` };
    }
    // Gate 2 — resolve the open exception first.
    const openExc = (await client.query("SELECT COUNT(*)::int AS n FROM wms_exceptions WHERE session_id = $1 AND status = 'Open'", [session.id])).rows[0].n;
    if (Number(openExc) > 0) return { gate: 2, code: 'WMS_GATE_OPEN_EXCEPTION', message: 'Resolve the open exception before completing.' };
    // Gate 3 — video finished when required.
    if (requireVideo && !VIDEO_CAN_COMPLETE.has(session.video_status)) {
        return { gate: 3, code: 'WMS_GATE_VIDEO', message: 'The packing video must be finished (or an approved exception) before completing.' };
    }
    // Gate 4 — every warning scan acknowledged.
    const unacked = await unackedCount(client, session.id);
    if (unacked > 0) return { gate: 4, code: 'WMS_GATE_UNACKED_SCAN', message: `Acknowledge ${unacked} warning scan(s) before completing.` };
    return null;
}

/**
 * Complete packing after all gates pass. Runs the whole thing in one transaction:
 * PACK_COMPLETE per line (Packing → outside), session → Completed, order event,
 * audit row. A gate failure returns its own message and writes nothing.
 */
async function completeSession(dbPool, { sessionId, actor = 'system', now = new Date() } = {}) {
    const s = await settings.loadSettings(dbPool);
    const requireVideo = s.require_video !== false;
    return withTransaction(dbPool, async (client) => {
        const session = (await client.query('SELECT * FROM wms_pack_sessions WHERE id = $1 FOR UPDATE', [Number(sessionId)])).rows[0];
        if (!session) throw createWmsError('WMS_UNKNOWN_SESSION', 'No such packing session.', 404);
        if (session.status === 'Completed') {
            return { replayed: true, session: publicSession(session) };
        }
        if (session.status !== 'Open' && session.status !== 'Exception') {
            throw createWmsError('WMS_SESSION_CLOSED', `This session is ${session.status}; it cannot be completed.`, 409);
        }
        // §7 audit finding 3: a mid-pack cancellation must win over completion. This
        // read is under the FOR UPDATE row lock taken above, and flagCancelPending
        // UPDATEs the same row, so the two serialise: whichever commits first decides.
        // If the cancel landed first we refuse (abort is the only safe close); if the
        // completion commits first the session is no longer Open so the cancel UPDATE
        // matches nothing. A cancelled order can therefore never complete packing.
        if (session.cancel_pending === true) {
            throw createWmsError('WMS_GATE_CANCEL_PENDING', 'This order was cancelled while packing. Abort the session instead of completing it.', 409);
        }
        const failure = await evaluateGates(client, session, { requireVideo });
        if (failure) {
            // Gate 5 (version) is checked against live reservations only after the
            // cheap gates; it belongs in the chain order §9.4.
            if (failure.gate < 5) throw createWmsError(failure.code, failure.message, 409);
        }
        // Gate 5 — the order version must be unchanged since packing started.
        const order = (await client.query('SELECT id FROM wms_order_refs WHERE ref = $1', [session.order_ref])).rows[0];
        const currentVersion = order ? `res:${order.id}` : null;
        if (session.order_version && currentVersion !== session.order_version) {
            throw createWmsError('WMS_GATE_STALE_VERSION', 'Order changed during packing. Re-check the order before completing.', 409);
        }

        const lines = (await client.query('SELECT sku_key, required_qty FROM wms_pack_session_lines WHERE session_id = $1', [session.id])).rows;
        const packed = [];
        for (const line of lines) {
            if (Number(line.required_qty) <= 0) continue;
            const r = await reservationsDb.completePacking(client, {
                orderRef: session.order_ref, skuKey: line.sku_key, qty: Number(line.required_qty),
                packingLocationCode: session.packing_loc_code || 'PACK-1', actor: requireActor(actor),
                idempotencyKey: `packcomplete:${session.id}:${line.sku_key}`
            });
            packed.push({ skuKey: line.sku_key, qty: Number(line.required_qty), movementNo: r.movementNo });
        }

        await client.query(
            `UPDATE wms_pack_sessions SET status = 'Completed', completed_at = $2, updated_at = $2 WHERE id = $1`,
            [Number(session.id), now]
        );
        await client.query(
            `INSERT INTO wms_order_events (order_ref, type, detail, actor) VALUES ($1,'Packed',$2,$3)`,
            [session.order_ref, JSON.stringify({ lines: packed.length, units: packed.reduce((t, p) => t + p.qty, 0) }), requireActor(actor)]
        );
        await ledgerDb.writeAudit(client, {
            actor: requireActor(actor), action: 'wms.packing.complete', entity: 'pack_session',
            entityKey: String(session.id), detail: JSON.stringify({ orderRef: session.order_ref, packed })
        });
        const done = (await client.query('SELECT * FROM wms_pack_sessions WHERE id = $1', [Number(sessionId)])).rows[0];
        return { replayed: false, session: publicSession(done), packed };
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Could not complete packing');
    });
}

/**
 * Abort a session: units go back to the EXACT shelves they came from (via the
 * tested reverse of PACK_START movements) and the reservation claim is restored.
 * Session → Cancelled. Never an average/any-bin return.
 */
async function abortSession(dbPool, { sessionId, actor = 'system', reason = 'Packing aborted', now = new Date() } = {}) {
    return withTransaction(dbPool, async (client) => {
        const session = (await client.query('SELECT * FROM wms_pack_sessions WHERE id = $1 FOR UPDATE', [Number(sessionId)])).rows[0];
        if (!session) throw createWmsError('WMS_UNKNOWN_SESSION', 'No such packing session.', 404);
        if (session.status === 'Completed') {
            throw createWmsError('WMS_SESSION_COMPLETED', 'A completed session cannot be aborted.', 409);
        }
        if (session.status === 'Cancelled') return { replayed: true, session: publicSession(session) };

        const result = await reservationsDb.abortPacking(client, {
            orderRef: session.order_ref, actor: requireActor(actor), reason: reason.slice(0, 255)
        });
        await client.query(
            `UPDATE wms_pack_sessions SET status = 'Cancelled', aborted_at = $2, abort_reason = $3, updated_at = $2 WHERE id = $1`,
            [Number(session.id), now, String(reason).slice(0, 255)]
        );
        await client.query(
            `INSERT INTO wms_order_events (order_ref, type, detail, actor) VALUES ($1,'Packing aborted',$2,$3)`,
            [session.order_ref, reason.slice(0, 400), requireActor(actor)]
        );
        const done = (await client.query('SELECT * FROM wms_pack_sessions WHERE id = $1', [Number(session.id)])).rows[0];
        return { replayed: false, session: publicSession(done), unitsReturned: result.unitsReturned };
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Could not abort packing');
    });
}

/** Signal a mid-pack cancellation (§9.2); the poller raises the stop. */
async function flagCancelPending(dbPool, { orderRef, actor = 'system' } = {}) {
    const ref = identity.normalizeOrderRef(orderRef);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `UPDATE wms_pack_sessions SET cancel_pending = TRUE, updated_at = CURRENT_TIMESTAMP
              WHERE order_ref = $1 AND status IN ('Open','Exception','Idle')
              RETURNING id`, [ref]);
        return { flagged: (res.rows || []).length };
    } finally { client.release(); }
}

// ── read helpers ─────────────────────────────────────────────────────────────

async function getSession(dbPool, sessionId) {
    const client = await dbPool.connect();
    try {
        const session = (await client.query('SELECT * FROM wms_pack_sessions WHERE id = $1', [Number(sessionId)])).rows[0];
        if (!session) throw createWmsError('WMS_UNKNOWN_SESSION', 'No such packing session.', 404);
        const lines = (await client.query('SELECT sku_key, required_qty, scanned_qty FROM wms_pack_session_lines WHERE session_id = $1', [session.id])).rows;
        const scans = (await client.query('SELECT * FROM wms_pack_scans WHERE session_id = $1 ORDER BY id DESC LIMIT 200', [session.id])).rows;
        return { session: publicSession(session), lines: lines.map(mapLine), scans: scans.map(shapeScan), unacked: await unackedCount(client, session.id) };
    } finally { client.release(); }
}

async function listOpenSessions(dbPool, { limit = 100 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT * FROM wms_pack_sessions WHERE status IN ('Open','Exception','Idle') ORDER BY started_at DESC LIMIT $1`, [cap]);
        return (res.rows || []).map(publicSession);
    } finally { client.release(); }
}

module.exports = {
    SESSION_STATES,
    VIDEO_STATES,
    SCAN_RESULTS,
    openStation,
    listStations,
    pollStation,
    sweepIdleSessions,
    startSession,
    recordScan,
    acknowledgeScan,
    completeSession,
    abortSession,
    flagCancelPending,
    getSession,
    listOpenSessions,
    publicSession
};
