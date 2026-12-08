
'use strict';

/**
 * WMS Phase 5 — adjustment persistence (plan §8.4).
 *
 * The queue a cycle count's discrepancies land in (counts-db.approve inserts the
 * Pending rows) and an operator raises by hand. The cardinal rule is four-eyes:
 * an adjustment is REQUESTED, never applied by the requester. Approval is the
 * ONLY method here that touches live stock, and it does so through the governed
 * ledger (ledger-db.moveOnClient) inside one transaction — never a bulk UPDATE.
 *
 * system_qty / counted_qty / delta are all kept on the row so the Stock
 * discrepancies report (§12) can show the gap, not just the correction. A delta
 * of zero approves without a movement: there is nothing to move.
 *
 * Persistence speaks sku_key; a location is accepted as a code or an id and
 * resolved to an id so the ledger and the balance key agree.
 */

const { createWmsError } = require('./ledger');
const { withTransaction, toWmsError } = require('./wmsDb');
const identity = require('./identity');
const ledgerDb = require('./ledger-db');
const { assertNotSelfApproval } = require('./permissions');
const { STOCK_BUCKETS, MOVEMENT_TYPES } = require('./constants');

// §8.4 ADJ_REASONS — the nine the warehouse is allowed to cite.
const ADJ_REASONS = Object.freeze([
    'Physical count discrepancy', 'Damaged goods', 'Lost inventory',
    'Theft/suspected loss', 'Incorrect receiving', 'Incorrect dispatch',
    'Returns not recorded', 'Data migration correction', 'Other'
]);

const ADJ_STATES = Object.freeze(['Pending', 'Approved', 'Rejected']);

function toAdj(row) {
    if (!row) return null;
    return {
        id: Number(row.id),
        no: row.no,
        state: row.state,
        skuKey: row.sku_key,
        locationId: Number(row.location_id),
        bucket: row.bucket,
        systemQty: row.system_qty == null ? null : Number(row.system_qty),
        countedQty: row.counted_qty == null ? null : Number(row.counted_qty),
        delta: row.delta == null ? null : Number(row.delta),
        reason: row.reason,
        remarks: row.remarks,
        evidence: row.evidence || null,
        requestedBy: row.requested_by,
        decidedBy: row.decided_by,
        decidedAt: row.decided_at,
        movementNo: row.movement_no == null ? null : Number(row.movement_no),
        createdAt: row.created_at
    };
}

async function writeAudit(client, { actor, action, entityKey, detail }) {
    await client.query(
        `INSERT INTO wms_audit (actor, action, entity, entity_key, detail)
         VALUES ($1, $2, 'adjustment', $3, $4)`,
        [String(actor || 'system').slice(0, 120), action, entityKey, detail ? JSON.stringify(detail) : null]
    );
}

/**
 * List the queue, newest first, keyset-paged on id (never OFFSET, §E.11).
 * `state` filters Pending/Approved/Rejected; `skuKey` narrows to one SKU.
 */
async function list(dbPool, { state = null, skuKey = null, limit = 50, cursor = null } = {}) {
    if (state && !ADJ_STATES.includes(state)) {
        throw createWmsError('WMS_INVALID_STATE', `State must be one of ${ADJ_STATES.join(', ')}.`, 422);
    }
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const params = [];
    const where = [];
    if (state) { params.push(state); where.push(`state = $${params.length}`); }
    if (skuKey) { params.push(identity.normalizeSkuKey(skuKey)); where.push(`sku_key = $${params.length}`); }
    if (cursor != null && cursor !== '') { params.push(Number(cursor)); where.push(`id < $${params.length}`); }
    params.push(cap);
    const sql = `SELECT * FROM wms_adjustments
                  ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                  ORDER BY id DESC LIMIT $${params.length}`;
    const client = await dbPool.connect();
    try {
        const res = await client.query(sql, params);
        const rows = (res.rows || []).map(toAdj);
        const last = rows[rows.length - 1];
        return { rows, limit: cap, nextCursor: (rows.length === cap && last) ? String(last.id) : null };
    } finally {
        client.release();
    }
}

async function get(dbPool, id) {
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) throw createWmsError('WMS_INVALID_ID', 'Adjustment id required.', 422);
    const client = await dbPool.connect();
    try {
        const res = await client.query('SELECT * FROM wms_adjustments WHERE id = $1', [numId]);
        return toAdj(res.rows && res.rows[0]) || null;
    } finally {
        client.release();
    }
}

/** Raise a Pending request. Applies nothing — approval does (§8.4). */
async function request(dbPool, { skuKey, location, bucket, systemQty, countedQty, reason, remarks = null, evidence = null, actor = 'system' } = {}) {
    const key = identity.normalizeSkuKey(skuKey);
    if (!STOCK_BUCKETS[bucket] && !Object.values(STOCK_BUCKETS).includes(bucket)) {
        throw createWmsError('WMS_INVALID_ADJUSTMENT_BUCKET', 'Choose a valid stock bucket.', 422);
    }
    const sys = Number(systemQty); const cnt = Number(countedQty);
    if (!Number.isSafeInteger(sys) || sys < 0 || !Number.isSafeInteger(cnt) || cnt < 0) {
        throw createWmsError('WMS_INVALID_QTY', 'System and counted quantities must be whole numbers of zero or more.', 422);
    }
    const cleanReason = typeof reason === 'string' ? reason.trim() : '';
    if (!cleanReason) throw createWmsError('WMS_ADJUSTMENT_REASON_REQUIRED', 'A reason is required for every stock adjustment.', 422);
    if (!ADJ_REASONS.includes(cleanReason)) {
        throw createWmsError('WMS_INVALID_ADJUSTMENT_REASON', `Reason must be one of: ${ADJ_REASONS.join(', ')}.`, 422);
    }
    const delta = cnt - sys;

    return withTransaction(dbPool, async (client) => {
        const loc = await identity.resolveLocationId(client, location);
        const ins = await client.query(
            `INSERT INTO wms_adjustments
                (state, sku_key, location_id, bucket, system_qty, counted_qty, delta, reason, remarks, evidence, requested_by)
             VALUES ('Pending', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING *`,
            [key, loc.id, bucket, sys, cnt, delta, cleanReason.slice(0, 255),
                remarks ? String(remarks).slice(0, 255) : null,
                evidence ? String(evidence).slice(0, 255) : null,
                String(actor).slice(0, 120)]
        );
        const row = ins.rows[0];
        const no = `ADJ-${String(Number(row.id)).padStart(5, '0')}`;
        const upd = await client.query('UPDATE wms_adjustments SET no = $2 WHERE id = $1 RETURNING *', [row.id, no]);
        await writeAudit(client, { actor, action: 'wms.adjustment.request', entityKey: no, detail: { sku_key: key, location: loc.code, bucket, system: sys, counted: cnt, delta } });
        return toAdj(upd.rows[0]);
    }).catch((err) => { throw toWmsError(err, 'Adjustment request rejected'); });
}

/**
 * Decide a Pending request. Approve writes the ADJUSTMENT movement; reject does
 * not. The decider must not be the requester and the idempotency key makes a
 * replay (double-tap, offline retry) return the original rather than move twice.
 */
async function decide(dbPool, { id, actor = 'system', actorRole = null, decision, reason = null, ip = null } = {}) {
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) throw createWmsError('WMS_INVALID_ID', 'Adjustment id required.', 422);
    if (decision !== 'Approved' && decision !== 'Rejected') {
        throw createWmsError('WMS_INVALID_DECISION', 'Decision must be Approved or Rejected.', 422);
    }
    if (decision === 'Rejected') {
        const rr = typeof reason === 'string' ? reason.trim() : '';
        if (!rr) throw createWmsError('WMS_REJECT_REASON_REQUIRED', 'Give a reason for rejecting an adjustment.', 422);
    }

    return withTransaction(dbPool, async (client) => {
        const lock = await client.query('SELECT * FROM wms_adjustments WHERE id = $1 FOR UPDATE', [numId]);
        const adj = lock.rows && lock.rows[0];
        if (!adj) throw createWmsError('WMS_NOT_FOUND', 'That adjustment no longer exists.', 404);
        if (adj.state !== 'Pending') {
            throw createWmsError('WMS_ALREADY_DECIDED', `This adjustment was already ${String(adj.state).toLowerCase()}.`, 409);
        }
        assertNotSelfApproval({ requester: adj.requested_by, approver: actor, what: 'adjustment' });

        let movementNo = null;
        if (decision === 'Approved') {
            const delta = adj.delta == null ? 0 : Number(adj.delta);
            if (delta !== 0) {
                const side = { location: Number(adj.location_id), bucket: adj.bucket };
                const move = delta > 0
                    ? { type: MOVEMENT_TYPES.ADJUSTMENT, qty: delta, to: side }
                    : { type: MOVEMENT_TYPES.ADJUSTMENT, qty: -delta, from: side };
                const result = await ledgerDb.moveOnClient(client, Object.assign({
                    skuKey: adj.sku_key,
                    refType: 'Adjustment',
                    ref: adj.no,
                    reason: (reason ? `${adj.reason} — ${String(reason).slice(0, 400)}` : adj.reason),
                    actor, actorRole, ip,
                    idempotencyKey: `adjustment:${adj.id}:approve`
                }, move));
                movementNo = result && result.movement ? Number(result.movement.no) : null;
            }
        }

        const upd = await client.query(
            `UPDATE wms_adjustments
                SET state = $2, decided_by = $3, decided_at = CURRENT_TIMESTAMP,
                    movement_no = COALESCE($4, movement_no),
                    remarks = CASE WHEN $5::text IS NULL THEN remarks
                                   ELSE LEFT( COALESCE(remarks || ' · ', '') || $5, 255) END
              WHERE id = $1
              RETURNING *`,
            [numId, decision, String(actor).slice(0, 120), movementNo,
                decision === 'Rejected' ? String(reason).slice(0, 255) : (reason ? String(reason).slice(0, 255) : null)]
        );
        await writeAudit(client, { actor, action: decision === 'Approved' ? 'wms.adjustment.approve' : 'wms.adjustment.reject', entityKey: adj.no, detail: { delta: adj.delta, movementNo, reason: reason || null } });
        return toAdj(upd.rows[0]);
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Adjustment decision rejected');
    });
}

/** Count of Pending requests — the sidebar badge for an approver (§14). */
async function pendingCount(dbPool) {
    const client = await dbPool.connect();
    try {
        const res = await client.query("SELECT COUNT(*)::int AS n FROM wms_adjustments WHERE state = 'Pending'");
        return Number(res.rows[0].n) || 0;
    } finally {
        client.release();
    }
}

module.exports = {
    ADJ_REASONS,
    ADJ_STATES,
    list,
    get,
    request,
    decide,
    pendingCount
};
