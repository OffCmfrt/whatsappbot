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
const planningDb = require('./planning-db');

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

/**
 * Orders read side (plan §14, screen "order list, detail, label/courier events").
 *
 * This is the LIVE Shoppers Hub data, read exactly the way the admin list already
 * reads it — one row per order_id (the latest shopper row wins, mirroring the
 * proven de-duplication in src/routes/adminRoutes.js). It writes nothing and
 * changes no order logic (§H). Keyset pagination on (created_at, order_id) DESC
 * is used instead of OFFSET (§E).
 */
async function ordersOverview(dbPool, opts = {}) {
    const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
    const status = typeof opts.status === 'string' && /^[a-z_]{2,20}$/i.test(opts.status) ? opts.status : null;
    const search = typeof opts.search === 'string' && opts.search.trim() ? opts.search.trim().slice(0, 80) : null;
    // cursor = "<epochMs>|<order_id>"; empty on the first page.
    let cursorTs = null, cursorId = null;
    if (typeof opts.cursor === 'string' && opts.cursor.indexOf('|') !== -1) {
        const parts = opts.cursor.split('|');
        const ms = Number(parts[0]);
        if (Number.isFinite(ms)) { cursorTs = new Date(ms); cursorId = parts[1] || null; }
    }
    const client = await dbPool.connect();
    try {
        const params = [status, search, cursorTs, cursorId, limit];
        const res = await client.query(
            `WITH latest AS (
                SELECT s.order_id, s.name, s.phone, s.status, s.payment_method, s.order_total,
                       s.delivery_type, s.source, s.created_at, s.updated_at
                  FROM store_shoppers s
                  INNER JOIN (SELECT order_id, MAX(updated_at) AS mu FROM store_shoppers GROUP BY order_id) lat
                    ON lat.order_id = s.order_id AND lat.mu = s.updated_at
                 WHERE ($1::text IS NULL OR s.status = $1)
                   AND ($2::text IS NULL OR s.order_id ILIKE '%'||$2||'%' OR COALESCE(s.name,'') ILIKE '%'||$2||'%')
             )
             SELECT * FROM latest
              WHERE ($3::timestamp IS NULL OR created_at < $3 OR (created_at = $3 AND order_id < $4))
              ORDER BY created_at DESC, order_id DESC
              LIMIT $5`, params);
        const rows = (res.rows || []).map((r) => ({
            orderId: r.order_id, name: r.name, phone: r.phone, status: r.status,
            paymentMethod: r.payment_method, orderTotal: r.order_total != null ? Number(r.order_total) : null,
            deliveryType: r.delivery_type, source: r.source,
            createdAt: r.created_at ? new Date(r.created_at).toISOString() : null
        }));
        const last = rows[rows.length - 1];
        const nextCursor = (rows.length === limit && last && last.createdAt)
            ? (new Date(last.createdAt).getTime() + '|' + last.orderId) : null;
        return { rows, limit, nextCursor };
    } finally {
        client.release();
    }
}

/**
 * Exchanges read side (plan §14, screen "exchange requests, replacement orders").
 *
 * Reads the existing exchange_dispatches table joined to its batch, unpacking the
 * carrier snapshot fields the dispatch service already relies on. Read-only, keyset
 * on the monotonic BIGSERIAL id (§E). No dispatch is created or mutated (§H).
 */
async function exchangesOverview(dbPool, opts = {}) {
    const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
    const status = typeof opts.status === 'string' && /^[a-z_]{2,20}$/i.test(opts.status) ? opts.status : null;
    const carrier = typeof opts.carrier === 'string' && /^[a-z_]{2,20}$/i.test(opts.carrier) ? opts.carrier : null;
    const label = typeof opts.label === 'string' && /^[a-z_]{2,20}$/i.test(opts.label) ? opts.label : null;
    const cursorId = opts.cursor && /^\d{1,15}$/.test(String(opts.cursor)) ? String(opts.cursor) : null;
    const client = await dbPool.connect();
    try {
        const params = [status, carrier, label, cursorId, limit];
        const res = await client.query(
            `SELECT d.id, d.request_id, d.active, d.label_state, d.seen_scan, d.created_at,
                    d.snapshot->>'order_number' AS order_number,
                    d.snapshot->>'carrier'      AS carrier,
                    d.snapshot->>'status'       AS status,
                    d.snapshot->>'awb'          AS awb,
                    d.snapshot->>'dispatched_at' AS dispatched_at,
                    b.batch_code, b.custom_name, b.kind
               FROM exchange_dispatches d
               LEFT JOIN exchange_dispatch_batches b ON b.id = d.batch_id
              WHERE ($1::text IS NULL OR d.snapshot->>'status' = $1)
                AND ($2::text IS NULL OR d.snapshot->>'carrier' = $2)
                AND ($3::text IS NULL OR d.label_state = $3)
                AND ($4::text IS NULL OR d.id::text < $4)
              ORDER BY d.id DESC
              LIMIT $5`, params);
        const rows = (res.rows || []).map((r) => ({
            id: String(r.id), requestId: r.request_id, orderId: r.order_number,
            carrier: r.carrier, status: r.status, awb: r.awb, active: r.active,
            labelState: r.label_state, seenScan: r.seen_scan,
            batch: r.custom_name || r.batch_code || null,
            dispatchedAt: r.dispatched_at || null,
            createdAt: r.created_at ? new Date(r.created_at).toISOString() : null
        }));
        const last = rows[rows.length - 1];
        const nextCursor = (rows.length === limit && last) ? last.id : null;
        return { rows, limit, nextCursor };
    } finally {
        client.release();
    }
}

/**
 * Forecast & reorder read side (plan §11.1 / §14).
 *
 * The Available/Physical columns come from the live four-bucket ledger and are
 * always real. The planning columns (daily demand, sigma, on-order, uplift,
 * safety stock, reorder point, suggested, flag) are produced by the already-built
 * calculateForecast() ENGINE, but that engine needs a demand series sourced from
 * wms_sales_history, open quantities from wms_purchase_order_lines and uplift
 * from wms_demand_events — none of which are provisioned until Phase 5. Rather
 * than fabricate zeros for those (§H), the read side reports planningAvailable:
 * false and leaves the planning cells null until the planning tables land.
 *
 * §E keyset: rows are ordered by sku_key ASC and paged with a sku_key cursor
 * (never OFFSET). Nothing is written; the reorder suggestion is read-only here —
 * creating a PO from a selection is a Phase 5 write.
 */
async function forecastOverview(dbPool, opts = {}) {
    const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
    const cursor = typeof opts.cursor === 'string' && opts.cursor ? opts.cursor : null;
    const settings = opts.settings || {};

    const client = await dbPool.connect();
    let skus;
    try {
        skus = await catalogueBalances(client);
    } finally {
        client.release();
    }

    // Does a demand series exist yet? Only if the Phase 5 planning table is there.
    let planningAvailable = false;
    let reason = 'The demand series, purchase-order pipeline and demand events are Phase 5 planning data — reorder suggestions appear once they are built.';
    try {
        const probe = await dbPool.connect();
        try {
            const t = await probe.query("SELECT to_regclass('public.wms_sales_history') AS reg");
            planningAvailable = !!(t.rows && t.rows[0] && t.rows[0].reg);
        } finally { probe.release(); }
    } catch (_) { planningAvailable = false; }
    if (planningAvailable) reason = null;

    const sorted = skus.slice().sort((a, b) => (a.skuKey < b.skuKey ? -1 : a.skuKey > b.skuKey ? 1 : 0));
    const window = cursor ? sorted.filter((s) => s.skuKey > cursor) : sorted;
    const page = window.slice(0, limit);

    // Phase 5: with the planning tables present, run the real forecast engine over
    // the page (one shared connection). A failure degrades to gated, never faked.
    let planning = {};
    if (planningAvailable) {
        try {
            planning = await planningDb.forecastRows(dbPool, page.map((s) => ({
                skuKey: s.skuKey, available: s.available, physical: s.physical
            })), settings);
        } catch (_) { planningAvailable = false; reason = 'The reorder planner could not run against the demand series right now.'; }
    }

    const rows = page.map((s) => {
        const p = planning[s.skuKey] || null;
        return Object.assign({
            skuKey: s.skuKey, productName: s.productName, size: s.size,
            available: s.available, physical: s.physical
        }, p ? {
            dailyDemand: p.dailyDemand, sigma: p.sigma, onOrder: p.onOrder,
            eventMultiplier: p.eventMultiplier, leadTime: p.leadTime, daysOfCover: p.daysOfCover,
            safetyStock: p.safetyStock, reorderPoint: p.reorderPoint,
            demandLeadReview: p.demandLeadReview, suggested: p.suggested, flag: p.flag
        } : {
            // Planning figures stay null (never a fabricated zero) until the engine runs.
            dailyDemand: null, sigma: null, onOrder: null, eventMultiplier: null,
            leadTime: null, daysOfCover: null, safetyStock: null, reorderPoint: null,
            demandLeadReview: null, suggested: null, flag: null
        });
    });
    const last = page[page.length - 1];
    const nextCursor = (page.length === limit && last) ? last.skuKey : null;

    return { planningAvailable, reason, rows, limit, nextCursor };
}

module.exports = { dashboardSnapshot, catalogueBalances, ordersOverview, exchangesOverview, forecastOverview };
