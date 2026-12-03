
'use strict';

/**
 * WMS Phase 1 — reconciliation (invariant 4).
 *
 * Recomputes every balance straight from wms_movements and compares it with
 * the cached wms_stock_balances rows. A non-empty difference means a code path
 * wrote a balance without writing a movement — the only way this system can
 * silently drift. The Dashboard surfaces this as "Ledger check".
 *
 * Also reports the shadow comparison against manual_inventory.quantity, which
 * is the number that decides whether a future cutover is safe.
 */

const { STOCK_BUCKETS } = require('./constants');
const { calculateStock } = require('./calculations');
const { withTransaction, toWmsError } = require('./wmsDb');

/**
 * Balances implied by the movement log, oldest rule first:
 *   +qty where the movement entered a bucket
 *   -qty where the movement left a bucket
 */
const LEDGER_CTE = `
    WITH ledger AS (
        SELECT sku_key, loc AS location_id, bucket, SUM(delta)::int AS qty
          FROM (
                SELECT sku_key, to_location AS loc, to_bucket AS bucket, qty AS delta
                  FROM wms_movements WHERE to_bucket IS NOT NULL
                UNION ALL
                SELECT sku_key, from_location AS loc, from_bucket AS bucket, -qty AS delta
                  FROM wms_movements WHERE from_bucket IS NOT NULL
          ) s
         GROUP BY 1, 2, 3
    )`;

/**
 * @returns {Promise<{ok:boolean, differences:object[], checked:object}>}
 */
async function reconcile(dbPool, { limit = 200 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 2000);
    const client = await dbPool.connect();
    try {
        const diffRes = await client.query(
            `${LEDGER_CTE}
             SELECT COALESCE(l.sku_key, b.sku_key)      AS sku_key,
                    COALESCE(l.location_id, b.location_id) AS location_id,
                    COALESCE(l.bucket, b.bucket)         AS bucket,
                    COALESCE(l.qty, 0)::int              AS ledger_qty,
                    COALESCE(b.qty, 0)::int              AS cached_qty,
                    COALESCE(b.qty, 0) - COALESCE(l.qty, 0) AS drift
               FROM ledger l
               FULL OUTER JOIN wms_stock_balances b
                    ON b.sku_key = l.sku_key
                   AND b.location_id = l.location_id
                   AND b.bucket = l.bucket
              WHERE COALESCE(l.qty, 0) IS DISTINCT FROM COALESCE(b.qty, 0)
              ORDER BY ABS(COALESCE(b.qty, 0) - COALESCE(l.qty, 0)) DESC, 1, 2, 3
              LIMIT ${cap}`
        );
        const counts = await client.query(
            `${LEDGER_CTE}
             SELECT (SELECT COUNT(*) FROM ledger)::int                  AS ledger_rows,
                    (SELECT COUNT(*) FROM wms_stock_balances)::int       AS cached_rows,
                    (SELECT COUNT(*)
                       FROM ledger l
                       FULL OUTER JOIN wms_stock_balances b
                            ON b.sku_key = l.sku_key
                           AND b.location_id = l.location_id
                           AND b.bucket = l.bucket
                      WHERE COALESCE(l.qty, 0) IS DISTINCT FROM COALESCE(b.qty, 0)
                    )::int                                               AS difference_count`
        );
        const movements = await client.query(
            'SELECT COUNT(*)::int AS total, MAX(at) AS last_at FROM wms_movements'
        );

        const c = counts.rows[0] || {};
        return {
            ok: Number(c.difference_count || 0) === 0,
            differences: (diffRes.rows || []).map((row) => ({
                skuKey: row.sku_key,
                locationId: Number(row.location_id),
                bucket: row.bucket,
                ledgerQty: Number(row.ledger_qty),
                cachedQty: Number(row.cached_qty),
                drift: Number(row.drift)
            })),
            checked: {
                ledgerCombinations: Number(c.ledger_rows || 0),
                cachedRows: Number(c.cached_rows || 0),
                differenceCount: Number(c.difference_count || 0),
                movements: Number(movements.rows?.[0]?.total || 0),
                lastMovementAt: movements.rows?.[0]?.last_at || null
            }
        };
    } catch (err) {
        throw toWmsError(err, 'Reconciliation failed');
    } finally {
        client.release();
    }
}

/**
 * Shadow comparison, written to wms_stock_snapshot.
 *
 * This is the whole point of shadow mode: it proves the ledger agrees with the
 * live number WITHOUT touching it. manual_inventory is read, never written —
 * there is no UPDATE against that table anywhere in this function.
 */
async function computeShadowSnapshot(dbPool, { defaultBuffer = 2, actor = 'system' } = {}) {
    const buffer = Math.max(Number(defaultBuffer) || 0, 0);
    return withTransaction(dbPool, async (client) => {
        const totalsRes = await client.query(
            `SELECT i.sku_key,
                    i.quantity AS legacy_quantity,
                    COALESCE(SUM(CASE WHEN b.bucket = 'Sellable' THEN b.qty END), 0)::int AS sellable,
                    COALESCE(SUM(CASE WHEN b.bucket = 'Packing'  THEN b.qty END), 0)::int AS packing,
                    COALESCE(SUM(CASE WHEN b.bucket = 'QCHold'   THEN b.qty END), 0)::int AS qc_hold,
                    COALESCE(SUM(CASE WHEN b.bucket = 'Damaged'  THEN b.qty END), 0)::int AS damaged,
                    COALESCE((SELECT SUM(r.qty)
                                FROM wms_reservations r
                               WHERE r.sku_key = i.sku_key AND r.state = 'Active'), 0)::int AS reserved
               FROM manual_inventory i
               LEFT JOIN wms_stock_balances b ON b.sku_key = i.sku_key
              GROUP BY i.sku_key, i.quantity`
        );

        const rows = [];
        for (const row of totalsRes.rows || []) {
            const derived = calculateStock({
                sellable: Number(row.sellable),
                packing: Number(row.packing),
                qcHold: Number(row.qc_hold),
                damaged: Number(row.damaged),
                reserved: Number(row.reserved),
                buffer
            });
            const legacy = Number(row.legacy_quantity) || 0;
            rows.push({
                skuKey: row.sku_key,
                buckets: {
                    [STOCK_BUCKETS.SELLABLE]: Number(row.sellable),
                    [STOCK_BUCKETS.PACKING]: Number(row.packing),
                    [STOCK_BUCKETS.QC_HOLD]: Number(row.qc_hold),
                    [STOCK_BUCKETS.DAMAGED]: Number(row.damaged)
                },
                reserved: Number(row.reserved),
                buffer,
                ...derived,
                legacyQuantity: legacy,
                diffVsLegacy: derived.shopify - legacy
            });
        }

        for (const r of rows) {
            await client.query(
                `INSERT INTO wms_stock_snapshot
                    (sku_key, sellable, packing, qc_hold, damaged, reserved, buffer,
                     physical, available, shopify_computed, legacy_quantity, diff_vs_legacy, computed_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, CURRENT_TIMESTAMP)
                 ON CONFLICT (sku_key) DO UPDATE SET
                    sellable = EXCLUDED.sellable,
                    packing = EXCLUDED.packing,
                    qc_hold = EXCLUDED.qc_hold,
                    damaged = EXCLUDED.damaged,
                    reserved = EXCLUDED.reserved,
                    buffer = EXCLUDED.buffer,
                    physical = EXCLUDED.physical,
                    available = EXCLUDED.available,
                    shopify_computed = EXCLUDED.shopify_computed,
                    legacy_quantity = EXCLUDED.legacy_quantity,
                    diff_vs_legacy = EXCLUDED.diff_vs_legacy,
                    computed_at = CURRENT_TIMESTAMP`,
                [
                    r.skuKey,
                    r.buckets[STOCK_BUCKETS.SELLABLE],
                    r.buckets[STOCK_BUCKETS.PACKING],
                    r.buckets[STOCK_BUCKETS.QC_HOLD],
                    r.buckets[STOCK_BUCKETS.DAMAGED],
                    r.reserved, r.buffer, r.physical, r.available, r.shopify,
                    r.legacyQuantity, r.diffVsLegacy
                ]
            );
        }

        await client.query(
            `INSERT INTO wms_audit (actor, action, entity, entity_key, detail)
             VALUES ($1, 'wms.shadow.snapshot', 'shadow', 'wms_stock_snapshot', $2)`,
            [String(actor).slice(0, 120), JSON.stringify({ skus: rows.length })]
        );

        return {
            computedAt: new Date().toISOString(),
            skus: rows.length,
            agreeing: rows.filter((r) => r.diffVsLegacy === 0).length,
            diverging: rows.filter((r) => r.diffVsLegacy !== 0).length,
            rows
        };
    }).catch((err) => {
        throw toWmsError(err, 'Shadow snapshot failed');
    });
}

/** Divergences only, for the "can we cut over yet?" question. */
async function getShadowDivergences(dbPool, { limit = 200 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 5000);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT sku_key, shopify_computed, legacy_quantity, diff_vs_legacy,
                    sellable, packing, qc_hold, damaged, reserved, buffer, computed_at
               FROM wms_stock_snapshot
              WHERE diff_vs_legacy IS NOT NULL AND diff_vs_legacy <> 0
              ORDER BY ABS(diff_vs_legacy) DESC
              LIMIT ${cap}`
        );
        const totals = await client.query(
            `SELECT COUNT(*)::int AS skus,
                    COUNT(*) FILTER (WHERE diff_vs_legacy <> 0)::int AS diverging,
                    COALESCE(SUM(ABS(diff_vs_legacy)), 0)::bigint AS unit_drift,
                    MAX(computed_at) AS computed_at
               FROM wms_stock_snapshot`
        );
        return { rows: res.rows || [], totals: totals.rows[0] || {} };
    } finally {
        client.release();
    }
}

/**
 * Reservations must never outlive the order they belong to. A leaked Active
 * reservation silently reduces Available, so it is reported here even though
 * it is not a balance drift.
 */
async function reconcileReservations(dbPool, { staleHours = 48 } = {}) {
    const hours = Math.max(Number(staleHours) || 48, 1);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT r.sku_key, r.order_id, o.ref, r.qty, r.created_at, r.state
               FROM wms_reservations r
               JOIN wms_order_refs o ON o.id = r.order_id
              WHERE r.state = 'Active'
                AND r.created_at < (now() - ($1 || ' hours')::interval)
              ORDER BY r.created_at ASC
              LIMIT 200`,
            [String(hours)]
        );
        const totals = await client.query(
            `SELECT COUNT(*) FILTER (WHERE state = 'Active')::int AS active,
                    COUNT(*) FILTER (WHERE state = 'Closed')::int AS closed
               FROM wms_reservations`
        );
        return {
            stale: (res.rows || []).map((row) => ({
                skuKey: row.sku_key,
                orderRef: row.ref,
                qty: Number(row.qty),
                createdAt: row.created_at
            })),
            totals: totals.rows[0] || {}
        };
    } finally {
        client.release();
    }
}

module.exports = {
    LEDGER_CTE,
    reconcile,
    computeShadowSnapshot,
    getShadowDivergences,
    reconcileReservations
};
