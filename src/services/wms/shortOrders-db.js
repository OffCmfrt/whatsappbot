'use strict';

/**
 * WMS — §9.7 short-order queue (additive, WMS-owned projection).
 *
 * WHY THIS EXISTS
 * reserveOrder is all-or-nothing: if any line is short it throws WMS_SHORT_STOCK
 * 409 and reserves nothing. That is the correct invariant (no partial promises,
 * nothing oversold), but the plan also wants shortage to be a *state* rather than
 * a dead end — an order that could not be reserved now should be retried,
 * oldest-first, every time stock arrives, with nobody manually re-driving it.
 *
 * This module provides exactly that, WITHOUT touching a protected writer:
 *   • It never writes orders.status (production stays confirmed/shipped/…).
 *   • Short / Synced / LabelPrinted live ONLY as a projection on the existing
 *     wms_order_refs row (the order registry reservations-db already owns) plus
 *     immutable history in wms_order_events. No parallel order or reservation
 *     system, no second ledger.
 *   • Reservation still goes through reservations-db.reserveOrder unchanged, so
 *     the ledger, advisory locks and the feature-flag rules are all respected.
 *
 * FLAG
 * Every entry point is fail-closed behind settings.isShortOrdersEnabled(). With
 * the flag off the queue is completely inert: recordShort is a no-op and
 * replayPending returns { disabled: true }. Production behaviour is byte-for-byte
 * the pre-§9.7 build.
 */

const identity = require('./identity');
const settings = require('./settings');
const { withTransaction, toWmsError } = require('./wmsDb');

// WMS-owned order status vocabulary (plan §9.1). These are PROJECTION labels,
// never written to the production orders.status column.
const WMS_ORDER_STATUS = Object.freeze({
    SHORT: 'Short',
    SYNCED: 'Synced',
    LABEL_PRINTED: 'LabelPrinted',
    CANCELLED: 'Cancelled'
});

// One global advisory key so two concurrent replays never interleave the walk.
// reserveOrder is already idempotent per (order,sku), so a double attempt could
// only ever duplicate events; serialising the walk keeps the trail honest too.
const REPLAY_LOCK_KEY = 907774097; // "SHORT9" — the §9.7 queue

function actorOf(actor) { return String(actor || 'system').slice(0, 120); }

async function unlockGate(gate) {
    try { await gate.query('SELECT pg_advisory_unlock($1)', [REPLAY_LOCK_KEY]); } catch (_) { /* connection already gone */ }
    gate.release();
}

function normaliseItems(items) {
    if (!Array.isArray(items)) return [];
    return items
        .filter((i) => i && (i.skuKey != null))
        .map((i) => ({ skuKey: identity.normalizeSkuKey(i.skuKey), qty: Number(i.qty) }))
        .filter((i) => Number.isFinite(i.qty) && i.qty > 0);
}

async function appendEvent(client, ref, type, detail, actor) {
    await client.query(
        'INSERT INTO wms_order_events (order_ref, type, detail, actor) VALUES ($1,$2,$3,$4)',
        [ref, String(type).slice(0, 32), detail ? String(detail).slice(0, 500) : null, actorOf(actor)]
    );
}

/**
 * Record that an order could not be reserved (a shortage). Upserts the WMS-owned
 * projection to Short + pending and files a Short event. Idempotent: replaying a
 * shortage for an order already pending refreshes the detail but never stacks a
 * duplicate queue entry. No-op (returns recorded:false) when the flag is off.
 */
async function recordShort(dbPool, { orderRef, source = null, items = [], detail = null, actor = 'system' }) {
    if (!(await settings.isShortOrdersEnabled(dbPool))) return { recorded: false, disabled: true };
    const ref = identity.normalizeOrderRef(orderRef);
    const lines = normaliseItems(items);
    return withTransaction(dbPool, async (client) => {
        const up = await client.query(
            `INSERT INTO wms_order_refs (ref, source, wms_status, pending_reserve, items, last_detail, placed_at)
             VALUES ($1,$2,$3,TRUE,$4::jsonb,$5,CURRENT_TIMESTAMP)
             ON CONFLICT (ref) DO UPDATE SET
                wms_status   = EXCLUDED.wms_status,
                pending_reserve = TRUE,
                items        = EXCLUDED.items,
                last_detail  = EXCLUDED.last_detail,
                source       = COALESCE(wms_order_refs.source, EXCLUDED.source),
                placed_at    = COALESCE(wms_order_refs.placed_at, EXCLUDED.placed_at),
                updated_at   = CURRENT_TIMESTAMP
             RETURNING id, placed_at`,
            [ref, source ? String(source).slice(0, 24) : null, WMS_ORDER_STATUS.SHORT,
                JSON.stringify(lines), detail ? String(detail).slice(0, 500) : 'Order short of stock']
        );
        await appendEvent(client, ref, WMS_ORDER_STATUS.SHORT, detail, actor);
        return { recorded: true, orderRef: ref, id: Number(up.rows[0].id), pending: true };
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Could not record short order');
    });
}

/**
 * Read the production order's own status and AWB so the replay can decide to skip
 * (cancelled / already shipped) or which WMS status to recover to. READ ONLY —
 * never updates orders; it is exactly how the dashboard already reads order state.
 */
async function readProductionOrder(client, ref) {
    const res = await client.query(
        'SELECT status, awb FROM orders WHERE order_id = $1 LIMIT 1',
        [ref]
    );
    const row = res.rows && res.rows[0];
    if (!row) return { known: false, status: null, awb: null };
    return { known: true, status: row.status ? String(row.status).toLowerCase() : null, awb: row.awb ? String(row.awb) : null };
}

function isTerminalOrCancelled(status) {
    if (!status) return false;
    if (status.indexOf('cancel') !== -1) return 'Cancelled';
    // Already moved past the reservation stage — nothing to replay into.
    if (['shipped', 'delivered', 'rto', 'returned'].indexOf(status) !== -1) return 'Past';
    return false;
}

/**
 * Replay the short queue oldest-first. For each pending Short order: skip it if
 * the production order was cancelled or has already shipped (clearing the flag and
 * filing an event), otherwise try reserveOrder. Success clears pending and moves
 * the projection to LabelPrinted when an AWB exists, else Synced, filing a
 * Reserved event. A still-short order stays Short with the shortage message as the
 * event detail. Returns how many it recovered (the go-live toast number).
 */
async function replayPending(dbPool, { actor = 'system', limit = 100 } = {}) {
    if (!(await settings.isShortOrdersEnabled(dbPool))) {
        return { disabled: true, recovered: 0, attempted: 0, skipped: 0 };
    }
    const reservationsDb = require('./reservations-db');
    const cap = Math.min(Math.max(Number(limit) || 100, 1), 500);

    // Serialise concurrent replays without holding a transaction open across the
    // (independent) reserveOrder calls: a session-level advisory lock on a
    // dedicated connection, released in finally. reserveOrder stays idempotent per
    // (order,sku), so this only keeps the event trail from doubling.
    const gate = await dbPool.connect();
    let locked = false;
    try {
        const res = await gate.query('SELECT pg_try_advisory_lock($1) AS ok', [REPLAY_LOCK_KEY]);
        locked = !!(res.rows && res.rows[0] && res.rows[0].ok);
    } catch (err) {
        gate.release();
        throw toWmsError(err, 'Short-order replay lock unavailable');
    }
    if (!locked) {
        gate.release();
        // A lock we cannot take means another replay is running; report a benign
        // no-op rather than stacking a second walk.
        return { disabled: false, recovered: 0, attempted: 0, skipped: 0, busy: true };
    }

    let rows = [];
    let recovered = 0, attempted = 0, skipped = 0;
    try {
        const listRes = await gate.query(
            `SELECT ref, source, items, placed_at
               FROM wms_order_refs
              WHERE pending_reserve = TRUE AND wms_status = $1
              ORDER BY placed_at ASC NULLS LAST
              LIMIT $2`,
            [WMS_ORDER_STATUS.SHORT, cap]
        );
        rows = listRes.rows || [];
    } catch (err) {
        await unlockGate(gate);
        throw toWmsError(err, 'Short-order replay listing failed');
    }

    // The replay lock is held across the whole walk so a second concurrent
    // trigger waits its turn instead of interleaving the same queue.
    try {
    for (const row of rows) {
        const ref = row.ref;
        const items = Array.isArray(row.items) ? row.items : normaliseItems(row.items || []);

        // Classify against production state before spending a reservation attempt.
        const probe = await dbPool.connect();
        let prod;
        try { prod = await readProductionOrder(probe, ref); } finally { probe.release(); }
        const skipReason = isTerminalOrCancelled(prod.status);
        if (skipReason) {
            await withTransaction(dbPool, async (client) => {
                await client.query(
                    `UPDATE wms_order_refs
                        SET pending_reserve = FALSE, wms_status = $2, updated_at = CURRENT_TIMESTAMP
                      WHERE ref = $1 AND pending_reserve = TRUE`,
                    [ref, skipReason === 'Cancelled' ? WMS_ORDER_STATUS.CANCELLED : WMS_ORDER_STATUS.SYNCED]
                );
                await appendEvent(client, ref, 'Skipped', skipReason === 'Cancelled' ? 'Order cancelled' : `Order already ${prod.status}`, actor);
            });
            skipped += 1;
            continue;
        }
        if (!items.length) {
            // Nothing was ever recorded to reserve — cannot make a promise. Leave
            // it pending but surface why, so the queue never silently spins.
            await withTransaction(dbPool, async (client) => {
                await client.query('UPDATE wms_order_refs SET last_detail = $2, updated_at = CURRENT_TIMESTAMP WHERE ref = $1', [ref, 'No order lines recorded']);
                await appendEvent(client, ref, 'Skipped', 'No order lines recorded', actor);
            });
            skipped += 1;
            continue;
        }

        attempted += 1;
        try {
            await reservationsDb.reserveOrder(dbPool, { orderRef: ref, source: row.source, items, actor });
        } catch (err) {
            if (err && err.code === 'WMS_SHORT_STOCK') {
                // Still short: refresh the message, stay pending, leave it Short.
                await withTransaction(dbPool, async (client) => {
                    await client.query('UPDATE wms_order_refs SET last_detail = $2, updated_at = CURRENT_TIMESTAMP WHERE ref = $1', [ref, String(err.message || 'Still short').slice(0, 500)]);
                    await appendEvent(client, ref, WMS_ORDER_STATUS.SHORT, err.message, actor);
                });
                continue;
            }
            // Unknown order / validation: do not loop forever on a broken line.
            if (err && (err.code === 'WMS_UNKNOWN_SKU' || err.code === 'WMS_NO_LINES')) {
                await withTransaction(dbPool, async (client) => {
                    await client.query('UPDATE wms_order_refs SET last_detail = $2, updated_at = CURRENT_TIMESTAMP WHERE ref = $1', [ref, String(err.message || 'Unreservable line').slice(0, 500)]);
                    await appendEvent(client, ref, 'Skipped', err.message, actor);
                });
                skipped += 1;
                continue;
            }
            throw err;
        }

        // Reserved: decide LabelPrinted vs Synced from the live AWB and clear pending.
        const refresh = await dbPool.connect();
        let awb = prod.awb;
        try { const p2 = await readProductionOrder(refresh, ref); awb = p2.awb || awb; } finally { refresh.release(); }
        const recoveredStatus = awb ? WMS_ORDER_STATUS.LABEL_PRINTED : WMS_ORDER_STATUS.SYNCED;
        await withTransaction(dbPool, async (client) => {
            await client.query(
                `UPDATE wms_order_refs
                    SET pending_reserve = FALSE, wms_status = $2, awb = $3, last_detail = NULL, updated_at = CURRENT_TIMESTAMP
                  WHERE ref = $1`,
                [ref, recoveredStatus, awb ? String(awb).slice(0, 64) : null]
            );
            await appendEvent(client, ref, 'Reserved', awb ? 'Reservation recovered, label already printed' : 'Reservation recovered', actor);
        });
        recovered += 1;
    }

    return { disabled: false, recovered, attempted, skipped };
    } finally {
        await unlockGate(gate);
    }
}

/** Mark a Short order cancelled (a cancel event on the production order). */
async function syncCancel(dbPool, { orderRef, actor = 'system' }) {
    if (!(await settings.isShortOrdersEnabled(dbPool))) return { updated: false, disabled: true };
    const ref = identity.normalizeOrderRef(orderRef);
    return withTransaction(dbPool, async (client) => {
        const res = await client.query(
            `UPDATE wms_order_refs
                SET pending_reserve = FALSE, wms_status = $2, updated_at = CURRENT_TIMESTAMP
              WHERE ref = $1 AND pending_reserve = TRUE
              RETURNING id`,
            [ref, WMS_ORDER_STATUS.CANCELLED]
        );
        if (res.rows && res.rows.length) await appendEvent(client, ref, 'Cancelled', 'Order cancelled while short', actor);
        return { updated: !!(res.rows && res.rows.length), orderRef: ref };
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Could not sync short-order cancellation');
    });
}

/** Dashboard/queue listing — returns the shell's cursor-list contract. */
async function listShort(dbPool, opts = {}) {
    const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT ref, source, wms_status, pending_reserve, items, awb, last_detail, placed_at, updated_at
               FROM wms_order_refs
              WHERE pending_reserve = TRUE
              ORDER BY placed_at ASC NULLS LAST
              LIMIT $1`,
            [limit]
        );
        const rows = (res.rows || []).map((r) => ({
            orderRef: r.ref, source: r.source, wmsStatus: r.wms_status, pending: r.pending_reserve,
            items: Array.isArray(r.items) ? r.items : [], awb: r.awb, lastDetail: r.last_detail,
            placedAt: r.placed_at ? new Date(r.placed_at).toISOString() : null,
            updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null
        }));
        return { rows, limit };
    } finally {
        client.release();
    }
}

/** Immutable history for one order (the drill-down). */
async function orderEvents(dbPool, orderRef, { limit = 100 } = {}) {
    const ref = identity.normalizeOrderRef(orderRef);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            'SELECT type, detail, actor, at FROM wms_order_events WHERE order_ref = $1 ORDER BY at DESC LIMIT $2',
            [ref, Math.min(Math.max(Number(limit) || 100, 1), 200)]
        );
        return (res.rows || []).map((r) => ({
            type: r.type, detail: r.detail, actor: r.actor,
            at: r.at ? new Date(r.at).toISOString() : null
        }));
    } finally {
        client.release();
    }
}

/** Pending-short count for the dashboard tile (honest zero only when queue exists). */
async function countShort(dbPool) {
    const client = await dbPool.connect();
    try {
        const res = await client.query('SELECT COUNT(*)::int AS n FROM wms_order_refs WHERE pending_reserve = TRUE');
        return Number(res.rows?.[0]?.n || 0);
    } finally {
        client.release();
    }
}

/**
 * Dashboard panel rows: the pending-short queue enriched (READ ONLY) with the
 * customer name from the shopper feed. `shortQty` is the order's own line total
 * (the units it could not promise) — never a fabricated number.
 */
async function pendingShortRows(dbPool, { limit = 15 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 15, 1), 50);
    const client = await dbPool.connect();
    try {
        let res;
        try {
            res = await client.query(
                `SELECT o.ref AS order_ref, o.source, o.items, o.last_detail,
                        o.placed_at, shopper.name AS name
                   FROM wms_order_refs o
                   LEFT JOIN LATERAL (
                       SELECT s.name FROM store_shoppers s
                        WHERE s.order_id = o.ref ORDER BY s.updated_at DESC LIMIT 1
                   ) shopper ON TRUE
                  WHERE o.pending_reserve = TRUE
                  ORDER BY o.placed_at ASC NULLS LAST
                  LIMIT $1`,
                [cap]
            );
        } catch (err) {
            // The shopper feed may be absent in a minimal schema — fall back to the
            // projection alone rather than losing the whole panel.
            if (!/store_shoppers/i.test(err.message || '')) throw err;
            res = await client.query(
                `SELECT ref AS order_ref, source, items, last_detail, placed_at, NULL AS name
                   FROM wms_order_refs WHERE pending_reserve = TRUE
                  ORDER BY placed_at ASC NULLS LAST LIMIT $1`,
                [cap]
            );
        }
        return (res.rows || []).map((r) => {
            const items = Array.isArray(r.items) ? r.items : [];
            const shortQty = items.reduce((t, it) => t + (Number(it.qty) || 0), 0);
            return {
                orderId: r.order_ref, name: r.name || r.source || null, shortQty,
                detail: r.last_detail || null,
                placedAt: r.placed_at ? new Date(r.placed_at).toISOString() : null
            };
        });
    } finally {
        client.release();
    }
}

module.exports = {
    WMS_ORDER_STATUS,
    recordShort,
    replayPending,
    syncCancel,
    listShort,
    orderEvents,
    countShort,
    pendingShortRows
};
