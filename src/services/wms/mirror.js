'use strict';

/**
 * WMS Phase 6 — the `manual_inventory` mirror (plan §22 row 2, decision 3, §23 step 7).
 *
 * WHAT IT IS FOR
 *   The hub, Shopify and Zoho all read ONE number: `manual_inventory.quantity`.
 *   The ledger keeps four buckets. Decision 3 says sellable is *derived*, never
 *   stored twice — so this module is the only place a derived number is pushed
 *   back into the legacy column, and it is the last step of the cutover.
 *
 *   derived = max(0, Sellable bucket − Active reservations − buffer)
 *   buffer  = wms_sku_planning.shopify_buffer ?? settings.default_buffer
 *
 *   That is the same formula the Stock screen shows under "Shopify" (§12), so the
 *   hub cannot end up holding a figure the WMS UI contradicts.
 *
 * WHY IT IS SAFE TO HAVE ON
 *   • Fail closed: nothing is written unless `wms_mirror_enabled` AND
 *     `wms_ledger_enabled` are both true (settings.isMirrorEnabled), and both
 *     default to false. A schema problem, a pool problem or a missing row all
 *     resolve to "do not write".
 *   • It only UPDATEs SKUs that already exist. It never INSERTs, never deletes
 *     and never touches category/reorder_level/product_name, so Shopify and Zoho
 *     keep reading stock exactly as they do today (§24).
 *   • One UPDATE statement computes and applies the derivation, so there is no
 *     window where a concurrent movement could be overwritten by a stale read.
 *   • BLAST RADIUS GUARD: a run that would move more than `maxSkus` rows (500 by
 *     default), or a run against a ledger with no movements at all, writes nothing
 *     and says why. That is §23's rollback trigger — "sellable derived lower than
 *     the shelves can physically show" — caught before it happens instead of after.
 *   • `dryRun: true` reports exactly what a run would write without writing it,
 *     so staging can inspect the cutover delta while the flag is still off.
 *
 * The §22 cadence is "after every write + nightly". It is wired as a five-minute
 * tick in jobs.js rather than a hook inside ledger-db.move(), for two reasons:
 *   • the derived number also moves when a RESERVATION changes, and reservations
 *     are not movements — a movement hook would be incomplete by construction;
 *   • a movement must never open a second connection or fail because a legacy
 *     write failed (phase 1 proves one connection, one COMMIT per movement).
 * afterWrite() below is the per-write hook, kept available and flag-gated for the
 * §23 step-7 cutover, where a live tick every five minutes is not tight enough.
 */

const { toWmsError } = require('./wmsDb');
const { STOCK_BUCKETS } = require('./constants');

const DEFAULT_MAX_SKUS = 500;

/**
 * The derived figure per SKU, plus what the legacy column says right now.
 * `onlyChanged` keeps rows whose quantity already agrees out of the result — the
 * mirror writes nothing for those, and the report is about actual work.
 */
async function deriveSellable(dbPool, { skuKeys = null, onlyChanged = true, defaultBuffer = 2 } = {}) {
    const keys = Array.isArray(skuKeys) && skuKeys.length ? skuKeys.map((k) => String(k)) : null;
    const buffer = Math.max(Number(defaultBuffer) || 0, 0);
    const derivedCte = `
        WITH derived AS (
            SELECT i.sku_key,
                   i.quantity::int                                   AS current_qty,
                   COALESCE(b.sellable, 0)::int                       AS sellable,
                   COALESCE(r.reserved, 0)::int                       AS reserved,
                   COALESCE(p.shopify_buffer, $2)::int                AS buffer,
                   GREATEST(0, COALESCE(b.sellable, 0) - COALESCE(r.reserved, 0)
                                - COALESCE(p.shopify_buffer, $2))::int AS derived_qty
              FROM manual_inventory i
              LEFT JOIN (
                    SELECT sku_key, SUM(qty) AS sellable
                      FROM wms_stock_balances
                     WHERE bucket = $3
                     GROUP BY sku_key
              ) b ON b.sku_key = i.sku_key
              LEFT JOIN (
                    SELECT sku_key, SUM(qty) AS reserved
                      FROM wms_reservations
                     WHERE state = 'Active'
                     GROUP BY sku_key
              ) r ON r.sku_key = i.sku_key
              LEFT JOIN wms_sku_planning p ON p.sku_key = i.sku_key
             WHERE ($1::text[] IS NULL OR i.sku_key = ANY($1::text[]))
        )`;
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `${derivedCte}
             SELECT sku_key, current_qty, sellable, reserved, buffer, derived_qty,
                    (derived_qty - current_qty) AS delta
               FROM derived
              ${onlyChanged ? 'WHERE current_qty IS DISTINCT FROM derived_qty' : ''}
              ORDER BY ABS(derived_qty - current_qty) DESC, sku_key`,
            [keys, buffer, STOCK_BUCKETS.SELLABLE]
        );
        return (res.rows || []).map((row) => ({
            skuKey: row.sku_key,
            before: Number(row.current_qty),
            after: Number(row.derived_qty),
            delta: Number(row.delta),
            sellable: Number(row.sellable),
            reserved: Number(row.reserved),
            buffer: Number(row.buffer)
        }));
    } catch (err) {
        throw toWmsError(err, 'Mirror derivation failed');
    } finally {
        client.release();
    }
}

/**
 * Apply the derivation. Returns a report; writes nothing when the flag is off,
 * when the guard fires, or when `dryRun` is set.
 *
 * @param {object} options
 * @param {string[]} [options.skuKeys] limit the run to these SKUs (post-write hook)
 * @param {boolean}  [options.dryRun]  report only — never writes, even when enabled
 * @param {number}   [options.maxSkus] blast-radius cap (default 500)
 * @param {string}   [options.actor]
 * @param {string}   [options.reason] 'nightly' | 'manual' | 'post-write'
 * @param {boolean}  [options.audit]   write one wms_audit row (default true when work is done)
 */
async function syncSellable(dbPool, {
    skuKeys = null, dryRun = false, maxSkus = DEFAULT_MAX_SKUS,
    actor = 'scheduler', reason = 'nightly', audit = true
} = {}) {
    const settings = require('./settings');
    const enabled = await settings.isMirrorEnabled(dbPool);
    const report = { enabled, dryRun: Boolean(dryRun), reason, written: 0, skipped: 0, aborted: false, rows: [] };
    const cap = Math.min(Math.max(Number(maxSkus) || DEFAULT_MAX_SKUS, 1), 5000);

    if (!enabled && !dryRun) {
        report.note = 'wms_mirror_enabled is off — manual_inventory.quantity is left to the existing path.';
        return report;
    }

    let s;
    try {
        s = await settings.loadSettings(dbPool);
    } catch (_) {
        s = settings.DEFAULTS;
    }

    const rows = await deriveSellable(dbPool, { skuKeys, defaultBuffer: s.default_buffer });
    report.rows = rows.slice(0, 200);
    report.skipped = rows.length;

    if (!rows.length) return report;

    if (rows.length > cap) {
        // More SKUs disagree than one run is allowed to move. That is the shape of
        // a bad cutover (empty ledger, half-imported balances), so refuse and let a
        // person look at it rather than rewriting the live number for the catalogue.
        report.aborted = true;
        report.note = `Refused: ${rows.length} SKUs differ, above the ${cap}-SKU blast-radius limit.`;
        return report;
    }

    if (dryRun) return report;

    const client = await dbPool.connect();
    try {
        await client.query('BEGIN');
        // A ledger with no movements proves nothing; mirroring it would zero the
        // catalogue. isMirrorEnabled already requires the ledger flag, this catches
        // the "flag on the day before the count" case.
        const moves = await client.query('SELECT COUNT(*)::int AS total FROM wms_movements');
        if (!Number(moves.rows[0].total)) {
            await client.query('ROLLBACK');
            report.aborted = true;
            report.note = 'Refused: the ledger holds no movements, so the derived figure is not trustworthy yet.';
            return report;
        }
        const res = await client.query(
            `WITH derived AS (
                SELECT i.sku_key,
                       GREATEST(0, COALESCE(b.sellable, 0) - COALESCE(r.reserved, 0)
                                    - COALESCE(p.shopify_buffer, $2))::int AS derived_qty
                  FROM manual_inventory i
                  LEFT JOIN (
                        SELECT sku_key, SUM(qty) AS sellable
                          FROM wms_stock_balances WHERE bucket = $3 GROUP BY sku_key
                  ) b ON b.sku_key = i.sku_key
                  LEFT JOIN (
                        SELECT sku_key, SUM(qty) AS reserved
                          FROM wms_reservations WHERE state = 'Active' GROUP BY sku_key
                  ) r ON r.sku_key = i.sku_key
                  LEFT JOIN wms_sku_planning p ON p.sku_key = i.sku_key
                 WHERE ($1::text[] IS NULL OR i.sku_key = ANY($1::text[]))
             )
             UPDATE manual_inventory m
                SET quantity = d.derived_qty, updated_at = CURRENT_TIMESTAMP
               FROM derived d
              WHERE m.sku_key = d.sku_key
                AND m.quantity IS DISTINCT FROM d.derived_qty
              RETURNING m.sku_key, d.derived_qty`,
            [skuKeys && skuKeys.length ? skuKeys.map((k) => String(k)) : null,
                Math.max(Number(s.default_buffer) || 0, 0), STOCK_BUCKETS.SELLABLE]
        );
        if (audit && (res.rows || []).length) {
            const changed = (res.rows || []).map((r) => `${r.sku_key}→${r.derived_qty}`).slice(0, 50);
            await client.query(
                `INSERT INTO wms_audit (actor, action, entity, entity_key, detail)
                 VALUES ($1, 'wms.inventory.mirror', 'manual_inventory', $2, $3)`,
                [String(actor).slice(0, 120), reason, `${res.rowCount} SKUs: ${changed.join(', ')}`.slice(0, 1000)]
            );
        }
        await client.query('COMMIT');
        report.written = res.rowCount || 0;
        report.skipped = Math.max(rows.length - report.written, 0);
        return report;
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch (_) { /* connection already gone */ }
        throw toWmsError(err, 'Mirror sync failed');
    } finally {
        client.release();
    }
}

/**
 * §22 "after every write": a per-write hook that could be called once a movement
 * transaction has committed. It is deliberately NOT wired into ledger-db.move()
 * yet (see the header): a movement is not the only thing that changes the derived
 * number, and the movement path has a tested one-connection/one-COMMIT shape that
 * a legacy write does not belong inside. Wiring it is §23 step 7, and this is the
 * function to call when that step is taken.
 *
 * Whatever calls it, it must never break a stock write — the ledger is the source
 * of truth, and the scheduled run repairs anything this misses.
 */
async function afterWrite(dbPool, { skuKeys = [], actor = 'system' } = {}) {
    const keys = (Array.isArray(skuKeys) ? skuKeys : []).map((k) => String(k)).filter(Boolean);
    if (!keys.length) return { written: 0, skipped: 0, aborted: false, rows: [], enabled: false };
    try {
        const settings = require('./settings');
        if (!(await settings.isMirrorEnabled(dbPool))) {
            return { written: 0, skipped: 0, aborted: false, rows: [], enabled: false, note: 'mirror disabled' };
        }
        return await syncSellable(dbPool, { skuKeys: keys, actor, reason: 'post-write', audit: false });
    } catch (err) {
        console.warn('⚠️ WMS mirror after-write failed (ledger write already committed):', err.message);
        return { written: 0, skipped: 0, aborted: false, rows: [], enabled: true, error: err.message };
    }
}

module.exports = { deriveSellable, syncSellable, afterWrite, DEFAULT_MAX_SKUS };
