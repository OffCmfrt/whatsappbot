
'use strict';

/**
 * WMS Phase 5 — inward receiving (plan §8.1).
 *
 * One session per inward event across six inward types. Returns (customer / RTO
 * / exchange) are FORCED into QCHold server-side — an un-inspected return is not
 * sellable stock, whatever shelf the operator pointed at. A purchase-order
 * receipt names the PO so a reopened or second session can only book what an
 * earlier one has not already received (expected = max(0, ordered − received)).
 *
 * Confirm is the only method that touches live stock. It writes one movement per
 * line INSIDE ITS OWN TRANSACTION via ledger.moveOnClient (never move(), which
 * would try to open a nested transaction), so a failure books nothing partial:
 * either every unit of every line lands, or the whole session stays Open.
 *
 * Scans carry a caller idempotency key; UNIQUE (session_id, idempotency_key)
 * stores a network retry of one physical read exactly once, so an offline replay
 * cannot double-book a unit — the same discipline the count scanner uses (§7.2).
 */

const { createWmsError } = require('./ledger');
const { withTransaction, isUniqueViolation, toWmsError } = require('./wmsDb');
const identity = require('./identity');
const ledgerDb = require('./ledger-db');
const { validateBarcode } = require('./barcodes');
const { MOVEMENT_TYPES, STOCK_BUCKETS } = require('./constants');

const INWARD_TYPES = Object.freeze(['Purchase', 'Manufacturer', 'CustomerReturn', 'RTO', 'ExchangeReturn', 'Other']);
const RETURN_TYPES = Object.freeze(['CustomerReturn', 'RTO', 'ExchangeReturn']);
const RCV_STATES = Object.freeze(['Open', 'Paused', 'Confirmed', 'Cancelled']);

const isReturn = (type) => RETURN_TYPES.includes(type);

function toSession(row) {
    if (!row) return null;
    return {
        id: Number(row.id), no: row.no, type: row.type,
        poId: row.po_id == null ? null : Number(row.po_id),
        locationId: row.location_id == null ? null : Number(row.location_id),
        state: row.state, notes: row.notes, operator: row.operator,
        excessApprovedBy: row.excess_approved_by,
        createdAt: row.created_at, confirmedAt: row.confirmed_at, confirmedBy: row.confirmed_by
    };
}
function toLine(row) {
    return {
        id: Number(row.id), skuKey: row.sku_key,
        ordered: Number(row.ordered), expected: Number(row.expected),
        received: Number(row.received), damaged: Number(row.damaged),
        status: row.status,
        productName: row.product_name, size: row.size
    };
}
function toScan(row) {
    return {
        id: Number(row.id), barcodeValue: row.barcode_value, skuKey: row.sku_key,
        result: row.result, damaged: row.damaged, actor: row.actor, at: row.at
    };
}

async function writeAudit(client, { actor, action, entityKey, detail }) {
    await client.query(
        `INSERT INTO wms_audit (actor, action, entity, entity_key, detail)
         VALUES ($1, $2, 'receiving', $3, $4)`,
        [String(actor || 'system').slice(0, 120), action, entityKey, detail ? JSON.stringify(detail) : null]
    );
}

async function lockSession(client, id) {
    const res = await client.query('SELECT * FROM wms_receiving_sessions WHERE id = $1 FOR UPDATE', [id]);
    const row = res.rows && res.rows[0];
    if (!row) throw createWmsError('WMS_NOT_FOUND', 'That receiving session does not exist.', 404);
    return row;
}

// Resolve a scanned barcode to its sku_key using the SAME table barcodes-db
// reads, but on this transaction's client (resolveBarcode uses the pool and would
// escape the lock). Returns null for unknown, 'retired' for a retired label.
async function resolveScan(client, rawValue) {
    const value = typeof rawValue === 'string' ? rawValue.trim().toUpperCase() : '';
    if (!value) return { kind: 'unknown', value: null };
    // §7 gap-1 consistency: apply the SAME canonical-format contract the packing,
    // labels and count resolvers use (barcodes-db.resolveBarcode validates before
    // it queries). Without this a malformed code that was hand-seeded into
    // wms_barcodes would book inward at Receiving yet read UnknownBarcode at the
    // packing bench — the one divergence between the resolvers. A value that is
    // not a valid OFC code is treated as unknown here (logged, not accepted).
    if (!validateBarcode(value)) return { kind: 'unknown', value };
    const res = await client.query('SELECT value, sku_key, status FROM wms_barcodes WHERE value = $1 LIMIT 1', [value]);
    const row = res.rows && res.rows[0];
    if (!row) return { kind: 'unknown', value };
    if (row.status === 'Retired') return { kind: 'retired', value };
    return { kind: 'ok', value: row.value, skuKey: row.sku_key };
}

/**
 * Open a session. A PO receipt pre-fills one line per open PO line with
 * expected = max(0, ordered − received) so earlier receipts are not re-counted.
 */
async function create(dbPool, { type, poId = null, location = null, notes = null, actor = 'system' } = {}) {
    if (!INWARD_TYPES.includes(type)) {
        throw createWmsError('WMS_INVALID_RECEIVING_TYPE', 'Choose a valid inward type.', 422);
    }
    if (type === 'Purchase' && !poId) {
        throw createWmsError('WMS_PO_REQUIRED', 'Choose the purchase order being received.', 422);
    }
    return withTransaction(dbPool, async (client) => {
        let locId = null;
        if (location) locId = (await identity.resolveLocationId(client, location)).id;
        let po = null;
        if (poId) {
            const pres = await client.query("SELECT id, no, state FROM wms_purchase_orders WHERE id = $1", [Number(poId)]);
            po = pres.rows && pres.rows[0];
            if (!po) throw createWmsError('WMS_UNKNOWN_PO', 'That purchase order does not exist.', 404);
        }
        const seqRes = await client.query("SELECT nextval('wms_rcv_no_seq') AS n");
        const ins = await client.query(
            `INSERT INTO wms_receiving_sessions (no, type, po_id, location_id, state, notes, operator)
             VALUES ($1, $2, $3, $4, 'Open', $5, $6) RETURNING *`,
            [`RCV-${String(Number(seqRes.rows[0].n)).padStart(5, '0')}`, type, po ? Number(po.id) : null, locId,
                notes ? String(notes).slice(0, 255) : null, String(actor).slice(0, 120)]
        );
        const session = ins.rows[0];

        if (po) {
            // Pre-fill expected from the live PO, ignoring anything already booked.
            const lines = await client.query(
                `SELECT sku_key, ordered, received, damaged FROM wms_purchase_order_lines WHERE po_id = $1`, [po.id]);
            for (const l of lines.rows || []) {
                const expected = Math.max(0, Number(l.ordered) - Number(l.received));
                await client.query(
                    `INSERT INTO wms_receiving_lines (session_id, sku_key, ordered, expected, received, damaged, status)
                     VALUES ($1,$2,$3,$4,0,0,'Ok') ON CONFLICT (session_id, sku_key) DO NOTHING`,
                    [session.id, l.sku_key, Number(l.ordered), expected]);
            }
        }
        await writeAudit(client, { actor, action: 'wms.receiving.create', entityKey: session.no, detail: { type, po: po ? po.no : null } });
        return toSession(session);
    }).catch((err) => { throw toWmsError(err, 'Receiving session could not be opened'); });
}

/**
 * Record one physical read. Idempotent on the caller key: a replay returns the
 * original line unchanged and books nothing further. A retired or unknown code is
 * LOGGED but not accepted, so a mis-stuck label is discoverable later (§8.1).
 */
async function scan(dbPool, { sessionId, barcode, damaged = false, actor = 'system', idempotencyKey = null } = {}) {
    const numSession = Number(sessionId);
    if (!idempotencyKey) throw createWmsError('WMS_SCAN_KEY_REQUIRED', 'A scan must carry an idempotency key.', 422);
    return withTransaction(dbPool, async (client) => {
        const session = await lockSession(client, numSession);
        if (session.state !== 'Open') {
            throw createWmsError('WMS_RECEIVING_NOT_OPEN', 'Scanning is only allowed while the session is Open.', 409);
        }
        // Replay fast path — the session lock makes this pre-check authoritative.
        const prior = await client.query(
            'SELECT * FROM wms_receiving_scans WHERE session_id = $1 AND idempotency_key = $2', [numSession, String(idempotencyKey)]);
        if (prior.rows && prior.rows.length) {
            const line = prior.rows[0].sku_key ? await lineFor(client, numSession, prior.rows[0].sku_key) : null;
            return { duplicate: true, scan: toScan(prior.rows[0]), line };
        }

        const resolved = await resolveScan(client, barcode);
        if (resolved.kind !== 'ok') {
            const result = resolved.kind === 'retired' ? 'Retired barcode' : 'Unknown barcode';
            await client.query(
                `INSERT INTO wms_receiving_scans (session_id, barcode_value, sku_key, result, damaged, actor, idempotency_key)
                 VALUES ($1,$2,NULL,$3,$4,$5,$6)`,
                [numSession, resolved.value || null, result, Boolean(damaged), String(actor).slice(0, 120), String(idempotencyKey)]);
            return { accepted: false, result };
        }

        const key = resolved.skuKey;
        let line = await lineFor(client, numSession, key);
        if (!line) {
            // Off-PO read: expected 0, status 'Not on PO'.
            const ins = await client.query(
                `INSERT INTO wms_receiving_lines (session_id, sku_key, ordered, expected, received, damaged, status)
                 VALUES ($1,$2,0,0,0,0,'Not on PO') RETURNING *`, [numSession, key]);
            line = toLine(ins.rows[0]);
        }
        const addGood = !damaged;
        const newReceived = line.received + (addGood ? 1 : 0);
        const newDamaged = line.damaged + (addGood ? 0 : 1);
        let status = line.status;
        let result;
        if (status === 'Not on PO') {
            result = 'Not on PO';
        } else if (newReceived + newDamaged > line.expected) {
            status = 'Excess'; result = 'Excess';
        } else {
            status = 'Ok'; result = 'Ok';
        }
        await client.query(
            `UPDATE wms_receiving_lines SET received = $2, damaged = $3, status = $4 WHERE id = $1`,
            [line.id, newReceived, newDamaged, status]);
        await client.query(
            `INSERT INTO wms_receiving_scans (session_id, barcode_value, sku_key, result, damaged, actor, idempotency_key)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [numSession, resolved.value, key, result, Boolean(damaged), String(actor).slice(0, 120), String(idempotencyKey)]);
        const updated = await lineFor(client, numSession, key);
        return { accepted: true, result, line: updated, damaged: Boolean(damaged) };
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        if (isUniqueViolation(err)) {
            // Lost a race on the same key: read back the original read.
            return { duplicate: true };
        }
        throw toWmsError(err, 'Scan could not be recorded');
    });
}

async function lineFor(client, sessionId, skuKey) {
    const res = await client.query(
        `SELECT l.*, i.product_name, i.size FROM wms_receiving_lines l
           JOIN manual_inventory i ON i.sku_key = l.sku_key
          WHERE l.session_id = $1 AND l.sku_key = $2`, [sessionId, skuKey]);
    return res.rows && res.rows[0] ? toLine(res.rows[0]) : null;
}

/** Undo the last unit on a line while the session is live (§8.1 "Remove one"). */
async function removeOne(dbPool, { sessionId, lineId, actor = 'system', idempotencyKey = null } = {}) {
    const numSession = Number(sessionId);
    return withTransaction(dbPool, async (client) => {
        const session = await lockSession(client, numSession);
        if (session.state !== 'Open') throw createWmsError('WMS_RECEIVING_NOT_OPEN', 'Only a live session can be corrected.', 409);
        const lres = await client.query('SELECT * FROM wms_receiving_lines WHERE id = $1 AND session_id = $2', [Number(lineId), numSession]);
        const line = lres.rows && lres.rows[0];
        if (!line) throw createWmsError('WMS_NOT_FOUND', 'That receiving line is not in this session.', 404);
        let received = Number(line.received); let damaged = Number(line.damaged);
        if (received > 0) received -= 1; else if (damaged > 0) damaged -= 1;
        else throw createWmsError('WMS_EMPTY_LINE', 'That line has nothing left to remove.', 409);
        let status = line.status;
        if (status !== 'Not on PO') status = (received + damaged > Number(line.expected)) ? 'Excess' : 'Ok';
        await client.query('UPDATE wms_receiving_lines SET received=$2, damaged=$3, status=$4 WHERE id=$1', [line.id, received, damaged, status]);
        await client.query(
            `INSERT INTO wms_receiving_scans (session_id, barcode_value, sku_key, result, damaged, actor, idempotency_key)
             VALUES ($1,NULL,$2,'Removed',FALSE,$3,$4)`, [numSession, line.sku_key, String(actor).slice(0, 120),
            idempotencyKey ? String(idempotencyKey) : `remove:${line.id}:${received}:${damaged}`]);
        return { line: await lineFor(client, numSession, line.sku_key) };
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Removal rejected');
    });
}

/** A second person signs off an over-receipt before it can be confirmed (§8.1). */
async function approveExcess(dbPool, { sessionId, actor = 'system' } = {}) {
    return withTransaction(dbPool, async (client) => {
        const session = await lockSession(client, Number(sessionId));
        if (session.state !== 'Open') throw createWmsError('WMS_RECEIVING_NOT_OPEN', 'Only a live session can approve excess.', 409);
        if (String(session.operator).toLowerCase() === String(actor).toLowerCase()) {
            throw createWmsError('WMS_SELF_APPROVAL_FORBIDDEN', 'Excess must be approved by someone other than the receiver.', 403);
        }
        const upd = await client.query(
            "UPDATE wms_receiving_sessions SET excess_approved_by = $2 WHERE id = $1 RETURNING *", [session.id, String(actor).slice(0, 120)]);
        await writeAudit(client, { actor, action: 'wms.receiving.approve_excess', entityKey: session.no });
        return toSession(upd.rows[0]);
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Excess approval rejected');
    });
}

function setState(dbPool, id, state, actor) {
    if (!RCV_STATES.includes(state)) return Promise.reject(createWmsError('WMS_INVALID_STATE', 'Unknown session state.', 422));
    // §7 audit finding 1: the generic state endpoint must never stamp a session
    // 'Confirmed'. Confirmation is the ONLY thing that books stock, and it lives in
    // confirm() (one ledger movement per line inside one transaction). Letting
    // setState write 'Confirmed' would mark a session done while the ledger never
    // moved — stock silently never arrives. Direct every confirmation through the
    // dedicated endpoint; the generic path may only pause / cancel (or reopen a
    // still-Open session).
    if (state === 'Confirmed') {
        return Promise.reject(createWmsError('WMS_CONFIRM_VIA_BOOKING_ONLY',
            'A receiving session is only marked Confirmed by the confirm step, which books the stock into the ledger.', 409));
    }
    return withTransaction(dbPool, async (client) => {
        const session = await lockSession(client, Number(id));
        if (state === 'Cancelled' && session.state === 'Confirmed') throw createWmsError('WMS_ALREADY_CONFIRMED', 'A confirmed session cannot be cancelled.', 409);
        if (state === 'Open' && session.state === 'Confirmed') throw createWmsError('WMS_ALREADY_CONFIRMED', 'A confirmed session has already booked its stock and cannot be reopened here.', 409);
        const upd = await client.query('UPDATE wms_receiving_sessions SET state = $2 WHERE id = $1 RETURNING *', [session.id, state]);
        await writeAudit(client, { actor, action: `wms.receiving.${state.toLowerCase()}`, entityKey: session.no });
        return toSession(upd.rows[0]);
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'State change rejected');
    });
}

/**
 * Confirm: book every line as one atomic ledger write, then reconcile the PO and
 * lock the session. Blocked while an unapproved Excess line exists.
 */
async function confirm(dbPool, { sessionId, actor = 'system', actorRole = null, ip = null } = {}) {
    const numSession = Number(sessionId);
    return withTransaction(dbPool, async (client) => {
        const session = await lockSession(client, numSession);
        if (session.state !== 'Open') throw createWmsError('WMS_RECEIVING_NOT_OPEN', 'Only an Open session can be confirmed.', 409);
        if (session.location_id == null) throw createWmsError('WMS_LOCATION_REQUIRED', 'Choose where the stock is going before confirming.', 422);

        // §7 audit finding 2: lock and validate the PO INSIDE this transaction,
        // before a single movement is booked. The session row lock does not cover
        // the PO, so a concurrent close/cancel could otherwise slip in and let a
        // receipt land against a dead order (booking stock the PO no longer wants
        // and re-writing a Closed/Cancelled state back to PartiallyReceived). FOR
        // UPDATE serialises this confirmation against setPurchaseOrderState; a
        // Cancelled/Closed PO then refuses, and any movement we were about to write
        // rolls back with the throw.
        if (session.po_id != null) {
            const poLock = await client.query(
                'SELECT id, no, state FROM wms_purchase_orders WHERE id = $1 FOR UPDATE', [Number(session.po_id)]);
            const po = poLock.rows && poLock.rows[0];
            if (!po) throw createWmsError('WMS_UNKNOWN_PO', 'The purchase order for this receipt no longer exists.', 404);
            if (po.state === 'Cancelled' || po.state === 'Closed') {
                throw createWmsError('WMS_PO_NOT_RECEIVABLE',
                    `A ${po.state} purchase order cannot receive stock. Reopen it or raise a new order.`, 409);
            }
        }

        const linesRes = await client.query(
            `SELECT l.*, i.product_name, i.size FROM wms_receiving_lines l
               JOIN manual_inventory i ON i.sku_key = l.sku_key
              WHERE l.session_id = $1 ORDER BY l.id`, [numSession]);
        const lines = (linesRes.rows || []).map(toLine);
        if (!lines.length) throw createWmsError('WMS_EMPTY_SESSION', 'Nothing has been received — there is nothing to confirm.', 422);

        const hasUnapprovedExcess = lines.some((l) => l.status === 'Excess') && !session.excess_approved_by;
        if (hasUnapprovedExcess) {
            throw createWmsError('WMS_EXCESS_APPROVAL_REQUIRED', 'An over-receipt needs a second person to approve it before you can confirm.', 409);
        }

        const locId = Number(session.location_id);
        const returns = isReturn(session.type);
        let movements = 0;
        for (const line of lines) {
            const total = line.received + line.damaged;
            if (total <= 0) continue;
            if (returns) {
                await ledgerDb.moveOnClient(client, {
                    skuKey: line.skuKey, type: MOVEMENT_TYPES.RETURN_IN, qty: total,
                    to: { location: locId, bucket: STOCK_BUCKETS.QC_HOLD },
                    refType: 'Receiving', ref: session.no,
                    reason: line.damaged > 0 ? `Return inward — ${line.damaged} damaged` : 'Return inward',
                    actor, actorRole, sessionId: numSession, ip,
                    idempotencyKey: `rcv:${numSession}:line:${line.id}:ret`
                });
                movements += 1;
            } else {
                if (line.received > 0) {
                    await ledgerDb.moveOnClient(client, {
                        skuKey: line.skuKey, type: MOVEMENT_TYPES.INWARD, qty: line.received,
                        to: { location: locId, bucket: STOCK_BUCKETS.SELLABLE },
                        refType: 'Receiving', ref: session.no, reason: 'Purchase inward',
                        actor, actorRole, sessionId: numSession, ip,
                        idempotencyKey: `rcv:${numSession}:line:${line.id}:in`
                    });
                    movements += 1;
                }
                if (line.damaged > 0) {
                    await ledgerDb.moveOnClient(client, {
                        skuKey: line.skuKey, type: MOVEMENT_TYPES.INWARD_DAMAGED, qty: line.damaged,
                        to: { location: locId, bucket: STOCK_BUCKETS.DAMAGED },
                        refType: 'Receiving', ref: session.no, reason: 'Damaged on arrival',
                        actor, actorRole, sessionId: numSession, ip,
                        idempotencyKey: `rcv:${numSession}:line:${line.id}:dam`
                    });
                    movements += 1;
                }
            }
        }

        let poResult = null;
        if (session.po_id != null) {
            poResult = await reconcilePurchaseOrder(client, Number(session.po_id), lines, actor);
        }

        const upd = await client.query(
            `UPDATE wms_receiving_sessions
                SET state = 'Confirmed', confirmed_at = CURRENT_TIMESTAMP, confirmed_by = $2
              WHERE id = $1 RETURNING *`, [numSession, String(actor).slice(0, 120)]);
        await writeAudit(client, { actor, action: 'wms.receiving.confirm', entityKey: session.no, detail: { movements, po: poResult && poResult.no, poState: poResult && poResult.state } });
        return { session: toSession(upd.rows[0]), movements, purchaseOrder: poResult };
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Receiving confirmation rejected');
    });
}

/** Update the PO the receipt belongs to: book lines, append off-PO SKUs, move state. */
async function reconcilePurchaseOrder(client, poId, lines, actor) {
    for (const line of lines) {
        const total = line.received + line.damaged;
        const existing = await client.query('SELECT id, ordered FROM wms_purchase_order_lines WHERE po_id = $1 AND sku_key = $2', [poId, line.skuKey]);
        if (existing.rows && existing.rows.length) {
            await client.query(
                'UPDATE wms_purchase_order_lines SET received = received + $2, damaged = damaged + $3 WHERE id = $1',
                [Number(existing.rows[0].id), line.received, line.damaged]);
        } else if (total > 0) {
            await client.query(
                `INSERT INTO wms_purchase_order_lines (po_id, sku_key, ordered, received, damaged) VALUES ($1,$2,0,$3,$4)`,
                [poId, line.skuKey, line.received, line.damaged]);
        }
    }
    const all = await client.query('SELECT ordered, received, damaged FROM wms_purchase_order_lines WHERE po_id = $1', [poId]);
    const covered = (all.rows || []).every((l) => (Number(l.received) + Number(l.damaged)) >= Number(l.ordered));
    const newState = covered ? 'Closed' : 'PartiallyReceived';
    const upd = await client.query(
        `UPDATE wms_purchase_orders
            SET state = $2::text, arrived_at = CURRENT_TIMESTAMP,
                closed_at = CASE WHEN $2::text = 'Closed' THEN CURRENT_TIMESTAMP ELSE closed_at END
          WHERE id = $1 RETURNING id, no, state`, [poId, newState]);
    const po = upd.rows[0];
    await client.query('INSERT INTO wms_purchase_order_status (po_id, state, by) VALUES ($1,$2,$3)', [poId, newState, String(actor).slice(0, 120)]);
    return { id: Number(po.id), no: po.no, state: po.state };
}

async function get(dbPool, id) {
    const numId = Number(id);
    const client = await dbPool.connect();
    try {
        const sres = await client.query('SELECT * FROM wms_receiving_sessions WHERE id = $1', [numId]);
        const session = sres.rows && sres.rows[0] ? toSession(sres.rows[0]) : null;
        if (!session) return null;
        const linesRes = await client.query(
            `SELECT l.*, i.product_name, i.size FROM wms_receiving_lines l
               JOIN manual_inventory i ON i.sku_key = l.sku_key WHERE l.session_id = $1 ORDER BY l.id`, [numId]);
        const scansRes = await client.query('SELECT * FROM wms_receiving_scans WHERE session_id = $1 ORDER BY id', [numId]);
        return { session, lines: (linesRes.rows || []).map(toLine), scans: (scansRes.rows || []).map(toScan) };
    } finally {
        client.release();
    }
}

async function list(dbPool, { state = null, limit = 50, cursor = null } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const params = []; const where = [];
    if (state) { params.push(state); where.push(`state = $${params.length}`); }
    if (cursor != null && cursor !== '') { params.push(Number(cursor)); where.push(`id < $${params.length}`); }
    params.push(cap);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT * FROM wms_receiving_sessions ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
              ORDER BY id DESC LIMIT $${params.length}`, params);
        const rows = (res.rows || []).map(toSession);
        const last = rows[rows.length - 1];
        return { rows, limit: cap, nextCursor: (rows.length === cap && last) ? String(last.id) : null };
    } finally {
        client.release();
    }
}

module.exports = {
    INWARD_TYPES, RETURN_TYPES, RCV_STATES, isReturn,
    create, scan, removeOne, approveExcess, confirm, setState, get, list
};
