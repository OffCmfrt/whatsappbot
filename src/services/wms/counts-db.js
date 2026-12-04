
'use strict';

/**
 * WMS Phase 3 — count persistence (plan §7).
 *
 * The junior modules own the rules and are REUSED, not recreated:
 *   - ./counts.js          → COUNT_KINDS / COUNT_STATES and the lifecycle guards
 *                            (empty count, self-approval, submitted-only recount).
 *   - ./count-scanning.js  → the scan classification contract
 *                            (WMS_LOCATION_REQUIRED / WMS_UNKNOWN_BARCODE /
 *                            WMS_RETIRED_BARCODE / WMS_DUPLICATE_SCAN) that this
 *                            file reproduces against the database.
 *   - ./barcodes-db.js     → resolves a scanned OFC code to its sku_key.
 *   - ./ledger-db.js       → moveOnClient writes the go-live INITIAL_STOCK and the
 *                            cycle deltas inside this file's transaction.
 *
 * Persistence speaks sku_key (the Phase 1 amendment); the in-memory pure modules
 * speak skuId. That conversion happens through ./identity, never inside the rules.
 *
 * Scans are SKU-level: identical units share one label, so re-reading the same
 * barcode is legitimately another unit and must increment. Only a repeated
 * *event* (a network retry of one physical read) must not. Every accepted scan
 * carries a caller-supplied idempotency_key (a UUID minted once per read and
 * reused on replay). The session row is locked FOR UPDATE for the whole scan, so
 * the pre-check on idempotency_key is authoritative and the UNIQUE
 * (session_id, idempotency_key) index is a backstop — two tabs replaying one read
 * cannot double-count it (§7.2).
 *
 * Approval is the only method that touches live stock, and it does so through the
 * governed ledger — never a bulk UPDATE. GoLive writes INITIAL_STOCK (§7.5);
 * Cycle raises Pending adjustments and leaves balances to §8.4 (§7.1).
 */

const { createWmsError } = require('./ledger');
const { withTransaction, advisoryLockSku, lockInventoryRow, isUniqueViolation, toWmsError } = require('./wmsDb');
const identity = require('./identity');
const barcodesDb = require('./barcodes-db');
const ledgerDb = require('./ledger-db');
const { COUNT_KINDS, COUNT_STATES } = require('./counts');
const { MOVEMENT_TYPES, STOCK_BUCKETS } = require('./constants');

function normalizeBarcode(value) {
    return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

async function writeAudit(client, { actor, action, entityKey, detail }) {
    await client.query(
        `INSERT INTO wms_audit (actor, action, entity, entity_key, detail)
         VALUES ($1, $2, 'count', $3, $4)`,
        [String(actor || 'system').slice(0, 120), action, entityKey, detail ? JSON.stringify(detail) : null]
    );
}

function toSession(row) {
    if (!row) return null;
    return {
        id: Number(row.id),
        no: row.no,
        kind: row.kind,
        state: row.state,
        blind: row.blind,
        scope: row.scope,
        createdBy: row.created_by,
        currentLocationId: row.current_location_id == null ? null : Number(row.current_location_id),
        submittedAt: row.submitted_at,
        decidedAt: row.decided_at,
        decidedBy: row.decided_by,
        rejectionReason: row.rejection_reason,
        createdAt: row.created_at
    };
}

function toLine(row) {
    const counted = Number(row.counted);
    const recount = row.recount == null ? null : Number(row.recount);
    return {
        id: Number(row.id),
        skuKey: row.sku_key,
        locationId: Number(row.location_id),
        counted,
        recount,
        recountedBy: row.recounted_by,
        expected: row.expected == null ? null : Number(row.expected),
        final: recount ?? counted
    };
}

async function lockSession(client, sessionId) {
    const res = await client.query('SELECT * FROM wms_count_sessions WHERE id = $1 FOR UPDATE', [sessionId]);
    const row = res.rows && res.rows[0];
    if (!row) throw createWmsError('WMS_UNKNOWN_COUNT', `Count ${sessionId} does not exist.`, 404);
    return row;
}

/**
 * Create a count. kind must be Cycle or GoLive. A GoLive count is the one that
 * sets opening stock, so it requires count mode and refuses to run when a GoLive
 * count has already been approved (§7.1) — both guards come from counts.js.
 */
async function createSession(dbPool, { kind, actor = 'system', blind = true, scope = '', countMode = false, goLiveAlreadyApproved = false } = {}) {
    if (!Object.values(COUNT_KINDS).includes(kind)) {
        throw createWmsError('WMS_INVALID_COUNT_KIND', 'Choose Cycle or GoLive count.', 422);
    }
    if (kind === COUNT_KINDS.GO_LIVE) {
        if (countMode !== true) {
            throw createWmsError('WMS_COUNT_MODE_REQUIRED', 'Count mode must be enabled before a GoLive count.', 422);
        }
        if (goLiveAlreadyApproved) {
            throw createWmsError('WMS_GOLIVE_ALREADY_APPROVED', 'A GoLive count has already been approved.', 409);
        }
    }
    return withTransaction(dbPool, async (client) => {
        const res = await client.query(
            `INSERT INTO wms_count_sessions (kind, blind, scope, created_by)
             VALUES ($1, $2, $3, $4)
             RETURNING id`,
            [kind, blind !== false, scope ? String(scope).slice(0, 255) : null, String(actor).slice(0, 120)]
        );
        const id = Number(res.rows[0].id);
        const no = `CNT-${String(id).padStart(5, '0')}`;
        await client.query('UPDATE wms_count_sessions SET no = $2 WHERE id = $1', [id, no]);
        await writeAudit(client, { actor, action: 'wms.count.create', entityKey: no, detail: { kind, blind: blind !== false } });
        const full = await client.query('SELECT * FROM wms_count_sessions WHERE id = $1', [id]);
        return toSession(full.rows[0]);
    });
}

/** §7.2 panel 1: scan the shelf. Accepts the LOC- barcode or the typed code. */
async function selectShelf(dbPool, { sessionId, code, actor = 'system' } = {}) {
    const raw = normalizeBarcode(code);
    if (!raw) throw createWmsError('WMS_LOCATION_REQUIRED', 'Scan or enter a shelf location.', 422);
    return withTransaction(dbPool, async (client) => {
        const session = await lockSession(client, sessionId);
        if (session.state !== COUNT_STATES.OPEN) {
            throw createWmsError('WMS_COUNT_NOT_OPEN', 'Only an open count can accept scans.', 409);
        }
        const loc = await client.query(
            'SELECT id, code, kind, status FROM wms_locations WHERE code = $1 OR barcode = $1',
            [identity.normalizeLocationCode(raw)]
        );
        const found = loc.rows && loc.rows[0];
        if (!found) {
            throw createWmsError('WMS_LOCATION_NOT_FOUND', `No location with barcode ${raw}.`, 404);
        }
        if (found.status !== 'Active') {
            throw createWmsError('WMS_LOCATION_INACTIVE', 'This location is inactive.', 409);
        }
        await client.query('UPDATE wms_count_sessions SET current_location_id = $2 WHERE id = $1', [sessionId, found.id]);
        await writeAudit(client, { actor, action: 'wms.count.select_shelf', entityKey: session.no, detail: { location: found.code } });
        return { id: Number(found.id), code: found.code, kind: found.kind };
    });
}

/**
 * §7.2 panel 2: scan a unit. The barcode is resolved to a sku_key and a line is
 * created or incremented for (sku_key × curLoc). Barcodes are SKU-level labels,
 * so the same label read again (with a fresh event id) is another unit and raises
 * counted. A replay of the SAME idempotency_key is stored once: the scan row and
 * the increment both exist from the first accept, so the line is returned
 * unchanged instead of summing again. Scan insert and count increment share this
 * one transaction.
 */
async function scan(dbPool, { sessionId, barcode, actor = 'system', idempotencyKey } = {}) {
    const value = normalizeBarcode(barcode);
    const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim().slice(0, 160) : '';
    if (!key) {
        throw createWmsError('WMS_SCAN_KEY_REQUIRED', 'Every scan needs a unique event id (for retry safety).', 422);
    }
    // Resolve identity before opening the write transaction so a bad label costs
    // no row lock. resolveBarcode throws WMS_UNKNOWN_BARCODE / WMS_RETIRED_BARCODE.
    const resolved = await barcodesDb.resolveBarcode(dbPool, value);
    const skuKey = identity.normalizeSkuKey(resolved.skuKey);

    return withTransaction(dbPool, async (client) => {
        const session = await lockSession(client, sessionId);
        if (session.state !== COUNT_STATES.OPEN) {
            throw createWmsError('WMS_COUNT_NOT_OPEN', 'Only an open count can accept scans.', 409);
        }
        if (!session.current_location_id) {
            throw createWmsError('WMS_LOCATION_REQUIRED', 'Scan a shelf before scanning products.', 409);
        }
        const locationId = Number(session.current_location_id);

        // The session is locked FOR UPDATE, so this pre-check is authoritative:
        // a replay of an event id already recorded returns the existing line
        // without summing (retry safety), never a duplicate error.
        const prior = await client.query(
            'SELECT sku_key, location_id FROM wms_count_scans WHERE session_id = $1 AND idempotency_key = $2',
            [sessionId, key]
        );
        if (prior.rows && prior.rows.length) {
            const line = await client.query(
                'SELECT * FROM wms_count_lines WHERE session_id = $1 AND sku_key = $2 AND location_id = $3',
                [sessionId, prior.rows[0].sku_key, Number(prior.rows[0].location_id)]
            );
            return { skuKey: prior.rows[0].sku_key, barcode: value, locationId: Number(prior.rows[0].location_id), line: toLine(line.rows[0]), duplicate: true };
        }

        // A new event: log the read, then create/increment the line — one txn.
        await client.query(
            `INSERT INTO wms_count_scans (session_id, barcode_value, sku_key, location_id, actor, idempotency_key)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [sessionId, resolved.value, skuKey, locationId, String(actor).slice(0, 120), key]
        );

        const line = await client.query(
            `INSERT INTO wms_count_lines (session_id, sku_key, location_id, counted)
             VALUES ($1, $2, $3, 1)
             ON CONFLICT (session_id, sku_key, location_id)
             DO UPDATE SET counted = wms_count_lines.counted + 1
             RETURNING *`,
            [sessionId, skuKey, locationId]
        );
        await writeAudit(client, { actor, action: 'wms.count.scan', entityKey: session.no, detail: { skuKey, barcode: resolved.value, locationId, idempotencyKey: key } });
        return { skuKey, barcode: resolved.value, locationId, line: toLine(line.rows[0]) };
    });
}

/** §7.2: a mistake — decrement the line and forget one matching scan so the unit
 *  can be re-scanned if it was actually there. Only while the count is Open. */
async function removeOne(dbPool, { sessionId, skuKey: rawSkuKey, locationId, actor = 'system' } = {}) {
    const skuKey = identity.normalizeSkuKey(rawSkuKey);
    const loc = Number(locationId);
    if (!Number.isSafeInteger(loc) || loc <= 0) {
        throw createWmsError('WMS_INVALID_LOCATION', 'A valid location id is required.', 422);
    }
    return withTransaction(dbPool, async (client) => {
        const session = await lockSession(client, sessionId);
        if (session.state !== COUNT_STATES.OPEN) {
            throw createWmsError('WMS_COUNT_NOT_OPEN', 'Only an open count can be changed.', 409);
        }
        const lineRes = await client.query(
            'SELECT * FROM wms_count_lines WHERE session_id = $1 AND sku_key = $2 AND location_id = $3',
            [sessionId, skuKey, loc]
        );
        const line = lineRes.rows && lineRes.rows[0];
        if (!line) throw createWmsError('WMS_COUNT_LINE_NOT_FOUND', 'Count line was not found.', 404);
        if (Number(line.counted) <= 0) throw createWmsError('WMS_INVALID_QTY', 'Counted quantity is already zero.', 422);

        const upd = await client.query(
            'UPDATE wms_count_lines SET counted = counted - 1 WHERE id = $1 RETURNING *',
            [line.id]
        );
        // Remove the most recent scan for this line to keep counted and scans in
        // step; a delete of a scan row is allowed (unlike the movements ledger).
        await client.query(
            `DELETE FROM wms_count_scans WHERE id = (
                SELECT id FROM wms_count_scans
                 WHERE session_id = $1 AND sku_key = $2 AND location_id = $3
                 ORDER BY id DESC LIMIT 1)`,
            [sessionId, skuKey, loc]
        );
        await writeAudit(client, { actor, action: 'wms.count.remove_one', entityKey: session.no, detail: { skuKey, locationId: loc } });
        return toLine(upd.rows[0]);
    });
}

/**
 * §7.3 blind mode: submit freezes the counter's work and snapshots the System
 * number (Sellable balance per line) so the Difference columns can appear only
 * now. An empty count is refused outright.
 */
async function submit(dbPool, { sessionId, actor = 'system' } = {}) {
    return withTransaction(dbPool, async (client) => {
        const session = await lockSession(client, sessionId);
        if (session.state !== COUNT_STATES.OPEN) {
            throw createWmsError('WMS_COUNT_NOT_OPEN', 'Only an open count can be submitted.', 409);
        }
        const linesRes = await client.query('SELECT * FROM wms_count_lines WHERE session_id = $1 ORDER BY id', [sessionId]);
        const lines = linesRes.rows || [];
        const nonEmpty = lines.some((l) => Number(l.counted) > 0);
        if (!nonEmpty) {
            throw createWmsError('WMS_EMPTY_COUNT', 'Nothing has been counted.', 422);
        }
        // Snapshot the System figure from live Sellable balances at each shelf.
        for (const line of lines) {
            const bal = await client.query(
                `SELECT COALESCE(SUM(qty), 0)::int AS qty FROM wms_stock_balances
                  WHERE sku_key = $1 AND location_id = $2 AND bucket = $3`,
                [line.sku_key, line.location_id, STOCK_BUCKETS.SELLABLE]
            );
            await client.query('UPDATE wms_count_lines SET expected = $2 WHERE id = $1', [line.id, Number(bal.rows[0].qty)]);
        }
        const upd = await client.query(
            `UPDATE wms_count_sessions
                SET state = 'Submitted', submitted_at = CURRENT_TIMESTAMP, submitted_by = $2
              WHERE id = $1
              RETURNING *`,
            [sessionId, String(actor).slice(0, 120)]
        );
        await writeAudit(client, { actor, action: 'wms.count.submit', entityKey: session.no, detail: { lines: lines.length } });
        return toSession(upd.rows[0]);
    });
}

/** §7.3 recount: an approver's correction after submit. Never overwrites counted. */
async function recount(dbPool, { sessionId, skuKey: rawSkuKey, locationId, recount: trueQty, actor = 'system' } = {}) {
    const skuKey = identity.normalizeSkuKey(rawSkuKey);
    const loc = Number(locationId);
    if (!Number.isSafeInteger(trueQty) || trueQty < 0) {
        throw createWmsError('WMS_INVALID_QTY', 'Recount must be a whole number zero or above.', 422);
    }
    return withTransaction(dbPool, async (client) => {
        const session = await lockSession(client, sessionId);
        if (session.state !== COUNT_STATES.SUBMITTED) {
            throw createWmsError('WMS_COUNT_NOT_SUBMITTED', 'Recounts are available only after submission.', 409);
        }
        const lineRes = await client.query(
            'SELECT * FROM wms_count_lines WHERE session_id = $1 AND sku_key = $2 AND location_id = $3',
            [sessionId, skuKey, loc]
        );
        const line = lineRes.rows && lineRes.rows[0];
        if (!line) throw createWmsError('WMS_COUNT_LINE_NOT_FOUND', 'Count line was not found.', 404);

        const upd = await client.query(
            'UPDATE wms_count_lines SET recount = $2, recounted_by = $3 WHERE id = $1 RETURNING *',
            [line.id, trueQty, String(actor).slice(0, 120)]
        );
        await writeAudit(client, { actor, action: 'wms.count.recount', entityKey: session.no, detail: { skuKey, locationId: loc, counted: Number(line.counted), recount: trueQty } });
        return toLine(upd.rows[0]);
    });
}

/**
 * Approve a submitted count (§7.1 / §7.5).
 *   GoLive  → INITIAL_STOCK per line with final > 0, written through the ledger
 *             inside this transaction, so opening stock equals the count.
 *   Cycle   → every final ≠ expected is raised as a Pending adjustment; no live
 *             balance is touched here (§8.4 approves it separately).
 * A GoLive count cannot be approved by the person who ran it.
 */
async function approve(dbPool, { sessionId, actor = 'system' } = {}) {
    return withTransaction(dbPool, async (client) => {
        const session = await lockSession(client, sessionId);
        if (session.state !== COUNT_STATES.SUBMITTED) {
            throw createWmsError('WMS_COUNT_NOT_SUBMITTED', 'Only a submitted count can be approved.', 409);
        }
        if (session.kind === COUNT_KINDS.GO_LIVE && String(actor) === String(session.created_by)) {
            throw createWmsError('WMS_GOLIVE_SELF_APPROVAL', 'Someone other than the auditor approves the go-live count.', 403);
        }
        const linesRes = await client.query('SELECT * FROM wms_count_lines WHERE session_id = $1 ORDER BY id', [sessionId]);
        const lines = (linesRes.rows || []).map(toLine);

        let movements = 0;
        let adjustmentsQueued = 0;

        if (session.kind === COUNT_KINDS.GO_LIVE) {
            // Lock every distinct SKU in sorted order before writing (moveMany's
            // discipline) so concurrent approvals cannot deadlock.
            const keys = [...new Set(lines.filter((l) => l.final > 0).map((l) => l.skuKey))].sort();
            for (const key of keys) {
                await advisoryLockSku(client, key);
                await lockInventoryRow(client, key);
            }
            for (const line of lines) {
                if (line.final <= 0) continue;
                await ledgerDb.moveOnClient(client, {
                    skuKey: line.skuKey,
                    type: MOVEMENT_TYPES.INITIAL_STOCK,
                    qty: line.final,
                    to: { location: line.locationId, bucket: STOCK_BUCKETS.SELLABLE },
                    refType: 'Count',
                    ref: session.no,
                    reason: 'Go-live physical count',
                    actor,
                    sessionId: Number(sessionId),
                    idempotencyKey: `count:${sessionId}:line:${line.id}`
                });
                movements += 1;
            }
        } else {
            // Cycle: queue discrepancies as Pending adjustments, one per differing
            // line, carrying system_qty/counted_qty/delta and a back-reference.
            for (const line of lines) {
                const expected = line.expected == null ? 0 : line.expected;
                if (line.final === expected) continue;
                const ins = await client.query(
                    `INSERT INTO wms_adjustments
                        (state, sku_key, location_id, bucket, system_qty, counted_qty, delta, reason, remarks, requested_by)
                     VALUES ('Pending',$1,$2,$3,$4,$5,$6,$7,$8,$9)
                     RETURNING id`,
                    [line.skuKey, line.locationId, STOCK_BUCKETS.SELLABLE,
                        expected, line.final, line.final - expected,
                        'Physical count discrepancy', `From count ${session.no}`, String(session.created_by).slice(0, 120)]
                );
                const adjNo = `ADJ-${String(Number(ins.rows[0].id)).padStart(5, '0')}`;
                await client.query('UPDATE wms_adjustments SET no = $2 WHERE id = $1', [ins.rows[0].id, adjNo]);
                adjustmentsQueued += 1;
            }
        }

        const upd = await client.query(
            `UPDATE wms_count_sessions
                SET state = 'Approved', decided_at = CURRENT_TIMESTAMP, decided_by = $2
              WHERE id = $1
              RETURNING *`,
            [sessionId, String(actor).slice(0, 120)]
        );
        await writeAudit(client, { actor, action: 'wms.count.approve', entityKey: session.no, detail: { kind: session.kind, movements, adjustmentsQueued } });
        return { session: toSession(upd.rows[0]), movements, adjustmentsQueued };
    });
}

/** §7.1 the third decision — reject a submitted count with a reason. */
async function reject(dbPool, { sessionId, actor = 'system', reason } = {}) {
    const clean = typeof reason === 'string' ? reason.trim() : '';
    if (!clean) throw createWmsError('WMS_REASON_REQUIRED', 'A rejection reason is required.', 422);
    return withTransaction(dbPool, async (client) => {
        const session = await lockSession(client, sessionId);
        if (session.state !== COUNT_STATES.SUBMITTED) {
            throw createWmsError('WMS_COUNT_NOT_SUBMITTED', 'Only a submitted count can be rejected.', 409);
        }
        const upd = await client.query(
            `UPDATE wms_count_sessions
                SET state = 'Rejected', decided_at = CURRENT_TIMESTAMP, decided_by = $2, rejection_reason = $3
              WHERE id = $1
              RETURNING *`,
            [sessionId, String(actor).slice(0, 120), clean.slice(0, 255)]
        );
        await writeAudit(client, { actor, action: 'wms.count.reject', entityKey: session.no, detail: { reason: clean } });
        return toSession(upd.rows[0]);
    });
}

/**
 * Read a count for the screen. Blind mode is applied here: while the count is
 * Open and blind, the System/Difference columns are suppressed (§7.3). Ghost
 * rows — Cycle only — surface a SKU with a positive Sellable balance at a
 * counted shelf that never appeared in the lines, so an omission is visible
 * instead of silent.
 */
async function getCount(dbPool, sessionId) {
    const client = await dbPool.connect();
    try {
        const sRes = await client.query('SELECT * FROM wms_count_sessions WHERE id = $1', [sessionId]);
        const session = toSession(sRes.rows && sRes.rows[0]);
        if (!session) throw createWmsError('WMS_UNKNOWN_COUNT', `Count ${sessionId} does not exist.`, 404);

        const lRes = await client.query('SELECT * FROM wms_count_lines WHERE session_id = $1 ORDER BY id', [sessionId]);
        const reveal = session.state !== COUNT_STATES.OPEN || session.blind === false;
        const lines = lRes.rows.map((row) => {
            const line = toLine(row);
            if (reveal) {
                line.difference = line.final - (line.expected == null ? 0 : line.expected);
            } else {
                delete line.expected;
            }
            return line;
        });

        const ghosts = [];
        if (session.kind === COUNT_KINDS.CYCLE && session.state !== COUNT_STATES.OPEN) {
            const gRes = await client.query(
                `SELECT b.sku_key, b.location_id, b.qty
                   FROM wms_stock_balances b
                  WHERE b.bucket = $2 AND b.qty > 0
                    AND b.location_id IN (SELECT DISTINCT location_id FROM wms_count_lines WHERE session_id = $1)
                    AND NOT EXISTS (
                        SELECT 1 FROM wms_count_lines l
                         WHERE l.session_id = $1 AND l.sku_key = b.sku_key AND l.location_id = b.location_id)`,
                [sessionId, STOCK_BUCKETS.SELLABLE]
            );
            for (const row of gRes.rows || []) {
                const expected = Number(row.qty);
                ghosts.push({
                    skuKey: row.sku_key,
                    locationId: Number(row.location_id),
                    counted: 0, final: 0, expected,
                    difference: -expected, missing: true
                });
            }
        }
        return { session, lines, ghosts };
    } finally {
        client.release();
    }
}

async function listSessions(dbPool, { state = null, limit = 100 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const params = [];
    let where = '';
    if (state) { params.push(state); where = `WHERE state = $${params.length}`; }
    params.push(cap);
    const res = await dbPool.query(
        `SELECT * FROM wms_count_sessions ${where} ORDER BY id DESC LIMIT $${params.length}`,
        params
    );
    return (res.rows || []).map(toSession);
}

module.exports = {
    normalizeBarcode,
    createSession,
    selectShelf,
    scan,
    removeOne,
    submit,
    recount,
    approve,
    reject,
    getCount,
    listSessions
};
