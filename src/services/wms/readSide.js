'use strict';

/**
 * WMS Phase 4B — the read side behind Dashboard.
 *
 * Every figure is derived live from the four-bucket ledger and its satellites,
 * exactly as plan §14.1 demands ("every tile derived from stock() or a live query
 * — no stored aggregates"). Nothing here writes anything.
 *
 * §H is honoured to the letter: a tile whose data source is a Phase 5/6 feature
 * that has no table yet (cost valuation, purchase-order pipeline, packing
 * sessions, exception queue, order Short status, wrong-scan outcomes) is returned
 * as `{ unavailable: true, note }` — never a fabricated zero. A tile that the
 * ledger genuinely can answer is always a real number.
 *
 * One grouped catalogue pass supplies the position tiles and the Low/out panel,
 * so the whole snapshot is a handful of indexed queries — this is what the
 * under-400 ms target (acceptance §I.9) is measured against.
 */

const { STOCK_BUCKETS } = require('./constants');

function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

function tile(value, opts = {}) {
    return Object.assign({ value, unavailable: false }, opts);
}

function unavailable(note) {
    return { value: null, unavailable: true, note };
}

/**
 * The single grouped catalogue read: one row per canonical SKU with its buckets,
 * live reserved qty and the legacy reorder level it is judged against.
 */
async function catalogueBalances(client) {
    const res = await client.query(
        `SELECT i.sku_key, i.product_name, i.size, i.reorder_level,
                i.quantity AS legacy_quantity,
                COALESCE(SUM(CASE WHEN b.bucket = 'Sellable' THEN b.qty END), 0)::int AS sellable,
                COALESCE(SUM(CASE WHEN b.bucket = 'Packing'  THEN b.qty END), 0)::int AS packing,
                COALESCE(SUM(CASE WHEN b.bucket = 'QCHold'   THEN b.qty END), 0)::int AS qc_hold,
                COALESCE(SUM(CASE WHEN b.bucket = 'Damaged'  THEN b.qty END), 0)::int AS damaged,
                COALESCE(MAX(r.reserved), 0)::int AS reserved
           FROM manual_inventory i
           LEFT JOIN wms_stock_balances b ON b.sku_key = i.sku_key
           LEFT JOIN (
               SELECT sku_key, SUM(qty)::int AS reserved
                 FROM wms_reservations WHERE state = 'Active' GROUP BY sku_key
           ) r ON r.sku_key = i.sku_key
          GROUP BY i.sku_key, i.product_name, i.size, i.reorder_level, i.quantity`
    );
    return (res.rows || []).map((row) => {
        const sellable = num(row.sellable);
        const reserved = num(row.reserved);
        return {
            skuKey: row.sku_key,
            productName: row.product_name,
            size: row.size,
            reorderLevel: num(row.reorder_level),
            legacyQuantity: num(row.legacy_quantity),
            buckets: {
                [STOCK_BUCKETS.SELLABLE]: sellable,
                [STOCK_BUCKETS.PACKING]: num(row.packing),
                [STOCK_BUCKETS.QC_HOLD]: num(row.qc_hold),
                [STOCK_BUCKETS.DAMAGED]: num(row.damaged)
            },
            sellable,
            reserved,
            physical: sellable + num(row.packing) + num(row.qc_hold) + num(row.damaged),
            available: sellable - reserved
        };
    });
}

async function countOr(dbPool, sql, params, note) {
    const client = await dbPool.connect();
    try {
        const res = await client.query(sql, params);
        return tile(num(res.rows && res.rows[0] ? res.rows[0].n : 0));
    } catch (err) {
        // A satellite table that has not been created is an unavailable source,
        // never a zero: report it honestly (§H).
        if (err && (err.code === '42P01' || /does not exist/i.test(err.message || ''))) {
            return unavailable(note);
        }
        throw err;
    } finally {
        client.release();
    }
}

/**
 * @param {object} dbPool    pg pool (or fake) with .connect()
 * @param {object} deps      { reconcile } injected so the route can fake it
 */
async function dashboardSnapshot(dbPool, deps = {}) {
    const reconcile = deps.reconcile || require('./reconcile');

    const client = await dbPool.connect();
    let skus;
    try {
        skus = await catalogueBalances(client);
    } finally {
        client.release();
    }

    const sum = (fn) => skus.reduce((t, s) => t + fn(s), 0);
    const physicalUnits = sum((s) => s.physical);
    const sellable = sum((s) => s.buckets[STOCK_BUCKETS.SELLABLE]);
    const packing = sum((s) => s.buckets[STOCK_BUCKETS.PACKING]);
    const qcHold = sum((s) => s.buckets[STOCK_BUCKETS.QC_HOLD]);
    const damaged = sum((s) => s.buckets[STOCK_BUCKETS.DAMAGED]);
    const reserved = sum((s) => s.reserved);
    const availableToSell = sum((s) => s.available);

    const stockedOutRows = skus.filter((s) => s.available <= 0 && (s.physical > 0 || s.reserved > 0));
    const stockedOut = skus.filter((s) => s.available <= 0).length;
    const lowStock = skus.filter((s) => s.available > 0 && s.reorderLevel > 0 && s.available <= s.reorderLevel).length;

    // Panel: worst 15 by available, cheapest cover first.
    const lowAndOut = skus
        .filter((s) => s.available <= Math.max(s.reorderLevel, 0))
        .sort((a, b) => a.available - b.available)
        .slice(0, 15)
        .map((s) => ({
            skuKey: s.skuKey, productName: s.productName, size: s.size,
            available: s.available, reorderLevel: s.reorderLevel,
            sellable: s.buckets[STOCK_BUCKETS.SELLABLE], reserved: s.reserved
        }));

    const position = {
        uniqueSkus: tile(skus.length),
        physicalUnits: tile(physicalUnits),
        sellable: tile(sellable),
        availableToSell: tile(availableToSell, { bad: availableToSell < 0 }),
        reserved: tile(reserved),
        inPacking: tile(packing),
        qcHold: tile(qcHold),
        damaged: tile(damaged, { bad: damaged !== 0 }),
        inventoryValueAtCost: unavailable('No per-unit cost is stored in the catalogue — value reporting is not yet supported.'),
        stockedOut: tile(stockedOut, { bad: stockedOut > 0 }),
        lowStock: tile(lowStock, { warn: lowStock > 0 }),
        pendingInward: unavailable('Purchase orders are a Phase 5 screen; there is no open-PO source yet.')
    };

    // Flow tiles — real where the ledger records the event, else unavailable.
    const packedToday = await countOr(dbPool,
        `SELECT COUNT(*)::int AS n FROM wms_movements
          WHERE type = 'PACK_COMPLETE' AND at::date = CURRENT_DATE`, [], 'No packing movement source yet.');
    const awaitingApproval = await countOr(dbPool,
        `SELECT COUNT(*)::int AS n FROM wms_adjustments WHERE state = 'Pending'`, [], 'No adjustment queue yet.');
    const adjustmentsToday = await countOr(dbPool,
        `SELECT COUNT(*)::int AS n FROM wms_adjustments WHERE created_at::date = CURRENT_DATE`, [], 'No adjustment queue yet.');
    const awaitingPacking = await countOr(dbPool,
        `SELECT COUNT(DISTINCT order_id)::int AS n FROM wms_reservations WHERE state = 'Active'`, [], 'No reservation source yet.');

    const flow = {
        ordersAwaitingPacking: awaitingPacking,
        packingNow: unavailable('Live packing sessions are tracked by the Phase 5 packing station.'),
        packedToday,
        wrongScansToday: unavailable('Scan outcomes are recorded by the Phase 5 packing station.'),
        adjustmentsToday,
        adjustmentsAwaitingApproval: awaitingApproval,
        openExceptions: unavailable('The exception queue is a Phase 5 feature; there is no exceptions table yet.'),
        shortOrders: unavailable('Order Short status is derived by the Phase 5 reservations workflow.')
    };

    // Ledger check panel — reconcile() is the whole point of the dashboard footer.
    let ledgerCheck;
    try {
        const rec = await reconcile.reconcile(dbPool, { limit: 50 });
        ledgerCheck = {
            available: true,
            clean: rec.ok === true,
            differences: (rec.differences || []).length,
            movements: rec.checked ? num(rec.checked.movements) : 0,
            lastMovementAt: rec.checked ? rec.checked.lastMovementAt : null
        };
    } catch (err) {
        if (err && (err.code === '42P01' || /does not exist/i.test(err.message || ''))) {
            ledgerCheck = { available: false, note: 'The ledger is not installed, so reconciliation is unavailable.' };
        } else {
            throw err;
        }
    }

    return {
        generatedAt: new Date().toISOString(),
        position,
        flow,
        panels: { lowAndOut, shortOrders: unavailable('Order Short status is a Phase 5 workflow.'), ledgerCheck }
    };
}

module.exports = { dashboardSnapshot, catalogueBalances };
