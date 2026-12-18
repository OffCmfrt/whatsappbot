
'use strict';

/**
 * WMS Phase 5 — planning: manufacturers, purchase orders, demand events, sales
 * history and the real forecast (§11).
 *
 * Two promises shape this file.
 *   • The defect rate is COMPUTED from the ledger, never typed (§11.4): damaged
 *     units are INWARD_DAMAGED + QC_FAIL, received units are every inward read,
 *     attributed to a manufacturer through the SKU's planning row.
 *   • Receiving and the forecast read the SAME purchase-order lines, so buying
 *     and counting can never disagree (§11.3). on-order comes from the open
 *     lines just as calculateOpenPurchaseQuantity defines it.
 *
 * The forecast is only real once wms_sales_history carries a series; before that
 * readSide leaves the planning cells null rather than fabricate zeros (§H).
 */

const { createWmsError } = require('./ledger');
const { withTransaction, toWmsError, isUniqueViolation } = require('./wmsDb');
const identity = require('./identity');
const { calculateForecast, OPEN_PO_EXCLUDED_STATES } = require('./reorder-forecast');
const { MOVEMENT_TYPES } = require('./constants');

const PO_STATES = Object.freeze(['Draft', 'Placed', 'Confirmed', 'InProduction', 'Dispatched', 'PartiallyReceived', 'Closed', 'Cancelled']);

async function nextNoSeq(client, seq, prefix, pad) {
    const res = await client.query('SELECT nextval($1::regclass) AS n', [seq]);
    return `${prefix}-${String(Number(res.rows[0].n)).padStart(pad, '0')}`;
}

// ── manufacturers ──────────────────────────────────────────────────────────

function toManufacturer(row) {
    return {
        id: Number(row.id), name: row.name,
        leadTimeDays: row.lead_time_days == null ? null : Number(row.lead_time_days),
        moq: row.moq == null ? null : Number(row.moq),
        status: row.status, notes: row.notes,
        defectRate: row.defect_rate == null ? null : Number(row.defect_rate),
        received: row.received == null ? null : Number(row.received),
        damaged: row.damaged == null ? null : Number(row.damaged),
        createdAt: row.created_at
    };
}

async function listManufacturers(dbPool) {
    const client = await dbPool.connect();
    try {
        // Defect rate derived from movements attributed through wms_sku_planning.
        const res = await client.query(`
            SELECT m.id, m.name, m.lead_time_days, m.moq, m.status, m.notes, m.created_at,
                   COALESCE(agg.received, 0)::int AS received,
                   COALESCE(agg.damaged, 0)::int AS damaged,
                   CASE WHEN COALESCE(agg.received, 0) > 0
                        THEN ROUND((agg.damaged::numeric / agg.received::numeric), 4)
                        ELSE NULL END AS defect_rate
              FROM wms_manufacturers m
              LEFT JOIN LATERAL (
                  SELECT
                    SUM(CASE WHEN mv.type IN ('INWARD','INWARD_DAMAGED','RETURN_IN') THEN mv.qty ELSE 0 END) AS received,
                    SUM(CASE WHEN mv.type IN ('INWARD_DAMAGED','QC_FAIL') THEN mv.qty ELSE 0 END) AS damaged
                    FROM wms_movements mv
                    JOIN wms_sku_planning sp ON sp.sku_key = mv.sku_key
                   WHERE sp.manufacturer_id = m.id
              ) agg ON TRUE
             ORDER BY m.name ASC`);
        return (res.rows || []).map(toManufacturer);
    } finally {
        client.release();
    }
}

async function createManufacturer(dbPool, { name, leadTimeDays = null, moq = null, notes = null, actor = 'system' } = {}) {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName) throw createWmsError('WMS_NAME_REQUIRED', 'A manufacturer needs a name.', 422);
    if (leadTimeDays != null && (!Number.isSafeInteger(Number(leadTimeDays)) || Number(leadTimeDays) < 0)) {
        throw createWmsError('WMS_INVALID_LEAD_TIME', 'Lead time must be a whole number of days.', 422);
    }
    return withTransaction(dbPool, async (client) => {
        const ins = await client.query(
            `INSERT INTO wms_manufacturers (name, lead_time_days, moq, notes)
             VALUES ($1,$2,$3,$4) RETURNING *`,
            [cleanName.slice(0, 160), leadTimeDays == null ? null : Number(leadTimeDays),
                moq == null ? null : Number(moq), notes ? String(notes).slice(0, 255) : null]);
        await client.query(
            `INSERT INTO wms_audit (actor, action, entity, entity_key, detail) VALUES ($1,'wms.manufacturer.create','manufacturer',$2,$3)`,
            [String(actor).slice(0, 120), ins.rows[0].name, `lead=${leadTimeDays} moq=${moq}`]);
        return toManufacturer(ins.rows[0]);
    }).catch((err) => {
        if (isUniqueViolation(err)) throw createWmsError('WMS_DUPLICATE', 'A manufacturer with that name already exists.', 409);
        throw toWmsError(err, 'Manufacturer could not be created');
    });
}

async function updateManufacturer(dbPool, id, { leadTimeDays, moq, status, notes, actor = 'system' } = {}) {
    const numId = Number(id);
    if (status && !['Active', 'Inactive'].includes(status)) throw createWmsError('WMS_INVALID_STATUS', 'Status must be Active or Inactive.', 422);
    return withTransaction(dbPool, async (client) => {
        const upd = await client.query(
            `UPDATE wms_manufacturers SET
                lead_time_days = COALESCE($2, lead_time_days),
                moq            = COALESCE($3, moq),
                status         = COALESCE($4, status),
                notes          = COALESCE($5, notes)
              WHERE id = $1 RETURNING *`,
            [numId, leadTimeDays == null ? null : Number(leadTimeDays), moq == null ? null : Number(moq),
                status || null, notes == null ? null : String(notes).slice(0, 255)]);
        if (!upd.rows || !upd.rows.length) throw createWmsError('WMS_NOT_FOUND', 'No such manufacturer.', 404);
        await client.query(`INSERT INTO wms_audit (actor, action, entity, entity_key) VALUES ($1,'wms.manufacturer.update','manufacturer',$2)`,
            [String(actor).slice(0, 120), upd.rows[0].name]);
        return toManufacturer(upd.rows[0]);
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Manufacturer update rejected');
    });
}

// ── SKU planning overrides ─────────────────────────────────────────────────

async function upsertSkuPlanning(dbPool, { skuKey, manufacturerId = null, leadTimeDays = null, safetyStock = null, reorderPoint = null, shopifyBuffer = null, cost = null, actor = 'system' } = {}) {
    const key = identity.normalizeSkuKey(skuKey);
    return withTransaction(dbPool, async (client) => {
        const upd = await client.query(
            `INSERT INTO wms_sku_planning (sku_key, manufacturer_id, lead_time_days, safety_stock, reorder_point, shopify_buffer, cost, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,CURRENT_TIMESTAMP)
             ON CONFLICT (sku_key) DO UPDATE SET
                manufacturer_id = COALESCE(EXCLUDED.manufacturer_id, wms_sku_planning.manufacturer_id),
                lead_time_days  = COALESCE(EXCLUDED.lead_time_days, wms_sku_planning.lead_time_days),
                safety_stock    = COALESCE(EXCLUDED.safety_stock, wms_sku_planning.safety_stock),
                reorder_point   = COALESCE(EXCLUDED.reorder_point, wms_sku_planning.reorder_point),
                shopify_buffer  = COALESCE(EXCLUDED.shopify_buffer, wms_sku_planning.shopify_buffer),
                cost            = COALESCE(EXCLUDED.cost, wms_sku_planning.cost),
                updated_at      = CURRENT_TIMESTAMP
             RETURNING *`,
            [key, manufacturerId == null ? null : Number(manufacturerId),
                leadTimeDays == null ? null : Number(leadTimeDays), safetyStock == null ? null : Number(safetyStock),
                reorderPoint == null ? null : Number(reorderPoint), shopifyBuffer == null ? null : Number(shopifyBuffer),
                cost == null ? null : Number(cost)]);
        return upd.rows[0];
    }).catch((err) => { throw toWmsError(err, 'SKU planning update rejected'); });
}

// ── demand events ──────────────────────────────────────────────────────────

function toEvent(row) {
    return {
        id: Number(row.id), name: row.name, multiplier: Number(row.multiplier),
        startsOn: row.starts_on, endsOn: row.ends_on,
        affectedSkuKeys: row.affected_sku_keys ? String(row.affected_sku_keys).split(',').map((s) => s.trim()).filter(Boolean) : [],
        state: row.state, createdBy: row.created_by, createdAt: row.created_at
    };
}

async function createDemandEvent(dbPool, { name, multiplier, startsOn, endsOn, affectedSkuKeys = [], actor = 'system' } = {}) {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const mult = Number(multiplier);
    if (!cleanName) throw createWmsError('WMS_NAME_REQUIRED', 'A demand event needs a name.', 422);
    if (!Number.isFinite(mult) || mult <= 0) throw createWmsError('WMS_INVALID_MULTIPLIER', 'The uplift must be a factor greater than zero.', 422);
    if (!startsOn || !endsOn) throw createWmsError('WMS_WINDOW_REQUIRED', 'A demand event needs a start and end date.', 422);
    if (new Date(endsOn) < new Date(startsOn)) throw createWmsError('WMS_WINDOW_ORDER', 'The window must end on or after it starts.', 422);
    const keys = Array.isArray(affectedSkuKeys) ? affectedSkuKeys.map((k) => identity.normalizeSkuKey(k)).join(',') : '';
    return withTransaction(dbPool, async (client) => {
        const ins = await client.query(
            `INSERT INTO wms_demand_events (name, multiplier, starts_on, ends_on, affected_sku_keys, state, created_by)
             VALUES ($1,$2,$3,$4,$5,'Scheduled',$6) RETURNING *`,
            [cleanName.slice(0, 160), mult, startsOn, endsOn, keys || null, String(actor).slice(0, 120)]);
        await client.query(`INSERT INTO wms_audit (actor, action, entity, entity_key, detail) VALUES ($1,'wms.demand_event.create','demand_event',$2,$3)`,
            [String(actor).slice(0, 120), ins.rows[0].name, `x${mult} ${startsOn}..${endsOn}`]);
        return toEvent(ins.rows[0]);
    }).catch((err) => { throw toWmsError(err, 'Demand event could not be created'); });
}

async function listDemandEvents(dbPool) {
    const client = await dbPool.connect();
    try {
        const res = await client.query('SELECT * FROM wms_demand_events ORDER BY starts_on DESC');
        return (res.rows || []).map(toEvent);
    } finally { client.release(); }
}

async function cancelDemandEvent(dbPool, id, { actor = 'system' } = {}) {
    return withTransaction(dbPool, async (client) => {
        const upd = await client.query("UPDATE wms_demand_events SET state='Cancelled' WHERE id=$1 RETURNING *", [Number(id)]);
        if (!upd.rows || !upd.rows.length) throw createWmsError('WMS_NOT_FOUND', 'No such demand event.', 404);
        await client.query(`INSERT INTO wms_audit (actor, action, entity, entity_key) VALUES ($1,'wms.demand_event.cancel','demand_event',$2)`,
            [String(actor).slice(0, 120), upd.rows[0].name]);
        return toEvent(upd.rows[0]);
    }).catch((err) => { if (err && err.code && String(err.code).startsWith('WMS_')) throw err; throw toWmsError(err, 'Cancel rejected'); });
}

// ── sales history ──────────────────────────────────────────────────────────

/** Upsert a CSV-style [{sku, date, qty}] series; re-importing a day replaces it. */
async function importSalesHistory(dbPool, rows, { actor = 'system', source = 'csv' } = {}) {
    if (!Array.isArray(rows) || !rows.length) throw createWmsError('WMS_EMPTY_IMPORT', 'No sales rows were supplied.', 422);
    let upserted = 0; let skipped = 0;
    return withTransaction(dbPool, async (client) => {
        for (const r of rows) {
            const key = identity.normalizeSkuKey(r.sku || r.skuKey || r.sku_key);
            const day = r.date || r.day;
            const qty = Number(r.qty);
            if (!day || !Number.isSafeInteger(qty) || qty < 0) { skipped += 1; continue; }
            await client.query(
                `INSERT INTO wms_sales_history (sku_key, day, qty, source) VALUES ($1,$2,$3,$4)
                 ON CONFLICT (sku_key, day) DO UPDATE SET qty = EXCLUDED.qty, source = EXCLUDED.source`,
                [key, day, qty, String(source).slice(0, 24)]);
            upserted += 1;
        }
        await client.query(`INSERT INTO wms_audit (actor, action, entity, entity_key, detail) VALUES ($1,'wms.sales_history.import','sales_history','import',$2)`,
            [String(actor).slice(0, 120), JSON.stringify({ upserted, skipped })]);
        return { upserted, skipped };
    }).catch((err) => { throw toWmsError(err, 'Sales import rejected'); });
}

/** A full windowDays-length daily series ending today (missing days read 0). */
async function salesSeries(client, skuKey, windowDays) {
    const res = await client.query(
        `SELECT to_char(day, 'YYYY-MM-DD') AS day, qty FROM wms_sales_history
          WHERE sku_key = $1 AND day > (CURRENT_DATE - ($2 || ' days')::interval)
          ORDER BY day ASC`, [skuKey, String(windowDays)]);
    const byDay = new Map((res.rows || []).map((r) => [String(r.day).slice(0, 10), Number(r.qty)]));
    const series = [];
    for (let i = windowDays - 1; i >= 0; i--) {
        const d = new Date(); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - i);
        series.push(byDay.get(d.toISOString().slice(0, 10)) || 0);
    }
    return series;
}

/** The single active/overlapping event multiplier for a SKU in [today, today+L+R]. */
async function eventMultiplierFor(client, skuKey, horizonDays) {
    // $1 is the horizon; the per-SKU scoping is done in JS from affected_sku_keys.
    const res = await client.query(
        `SELECT multiplier, affected_sku_keys FROM wms_demand_events
          WHERE state IN ('Scheduled','Active')
            AND starts_on <= (CURRENT_DATE + ($1 || ' days')::interval)
            AND ends_on >= CURRENT_DATE`, [String(Math.max(1, horizonDays))]);
    let max = 1;
    for (const row of res.rows || []) {
        const keys = row.affected_sku_keys ? String(row.affected_sku_keys).split(',').map((s) => s.trim()) : [];
        if (!keys.length || keys.includes(skuKey)) max = Math.max(max, Number(row.multiplier));
    }
    return max;
}

async function openOnOrderFor(client, skuKey) {
    const res = await client.query(
        `SELECT l.ordered, l.received, p.state
           FROM wms_purchase_order_lines l
           JOIN wms_purchase_orders p ON p.id = l.po_id
          WHERE l.sku_key = $1`, [skuKey]);
    const lines = (res.rows || []).map((r) => ({ poState: r.state, orderedQty: Number(r.ordered), receivedQty: Number(r.received) }));
    return lines.reduce((sum, l) => (OPEN_PO_EXCLUDED_STATES.includes(l.poState) ? sum : sum + Math.max(0, l.orderedQty - l.receivedQty)), 0);
}

/**
 * One planner row for a SKU, computed on a caller-supplied client. available/
 * physical come from the ledger (caller passes them); the rest is derived here
 * from history, planning overrides, open POs, the manufacturer lead time and the
 * demand-event uplift. Extracted so a whole page can share one connection.
 */
async function forecastRowCore(client, key, available, physical, settings = {}) {
    const windowDays = Number(settings.sigmaWindow || settings.sigma_window_days || 60);
    {
        const [series, onOrder] = await Promise.all([salesSeries(client, key, windowDays), openOnOrderFor(client, key)]);
        const plan = await client.query(
            `SELECT sp.lead_time_days, sp.safety_stock, sp.reorder_point, m.lead_time_days AS mfg_lead
               FROM wms_sku_planning sp LEFT JOIN wms_manufacturers m ON m.id = sp.manufacturer_id
              WHERE sp.sku_key = $1`, [key]);
        const p = plan.rows && plan.rows[0] ? plan.rows[0] : {};
        const horizon = Number(settings.reviewDays || settings.review_days || 7) + Number(p.lead_time_days || p.mfg_lead || settings.leadTimeDays || settings.lead_time_days || 8);
        const eventMultiplier = await eventMultiplierFor(client, key, horizon);
        const lastSale = await client.query(
            `SELECT MAX(day) AS d FROM wms_sales_history WHERE sku_key = $1 AND qty > 0`, [key]);
        const lastDay = lastSale.rows && lastSale.rows[0] && lastSale.rows[0].d ? new Date(lastSale.rows[0].d) : null;
        const daysSinceLastSale = lastDay ? Math.floor((Date.now() - lastDay.getTime()) / 86400000) : null;

        const result = calculateForecast({
            series, available, physical, onOrder,
            skuLeadTime: p.lead_time_days == null ? null : Number(p.lead_time_days),
            manufacturerLeadTime: p.mfg_lead == null ? null : Number(p.mfg_lead),
            settings: {
                sigmaWindow: windowDays,
                leadTimeDays: settings.leadTimeDays || settings.lead_time_days || 8,
                reviewDays: settings.reviewDays || settings.review_days || 7,
                z: settings.safetyZ || settings.safety_z || 1.65,
                deadDays: settings.deadDays || 90, slowDays: settings.slowDays || 30, excessCoverDays: settings.excessCoverDays || 60
            },
            eventMultiplier,
            safetyStockOverride: p.safety_stock == null ? null : Number(p.safety_stock),
            reorderPointOverride: p.reorder_point == null ? null : Number(p.reorder_point),
            daysSinceLastSale
        });
        return {
            skuKey: key, seriesLoaded: series.reduce((a, b) => a + b, 0),
            dailyDemand: result.dailyDemand, sigma: result.sigma, leadTime: result.leadTime,
            eventMultiplier, onOrder, daysOfCover: Number.isFinite(result.daysOfCover) ? result.daysOfCover : null,
            safetyStock: result.safetyStock, reorderPoint: result.reorderPoint,
            demandLeadReview: result.demandLeadAndReview, suggested: result.suggested,
            flag: result.flag, severity: result.severity
        };
    }
}

async function forecastRow(dbPool, { skuKey, available, physical, settings = {} }) {
    const key = identity.normalizeSkuKey(skuKey);
    const client = await dbPool.connect();
    try {
        return await forecastRowCore(client, key, available, physical, settings);
    } finally {
        client.release();
    }
}

/**
 * A whole page of planner rows over ONE connection (avoids the N-connection
 * churn of calling forecastRow per SKU on the forecast screen). Returns a map
 * keyed by normalized sku_key so the read side can merge by key.
 */
async function forecastRows(dbPool, items, settings = {}) {
    const out = {};
    if (!Array.isArray(items) || !items.length) return out;
    const client = await dbPool.connect();
    try {
        for (const it of items) {
            const key = identity.normalizeSkuKey(it.skuKey);
            // Sequential on one client — deliberate, a pool per row would be worse.
            // eslint-disable-next-line no-await-in-loop
            out[key] = await forecastRowCore(client, key, Number(it.available) || 0, Number(it.physical) || 0, settings);
        }
    } finally {
        client.release();
    }
    return out;
}

// ── purchase orders ────────────────────────────────────────────────────────

function toPo(row) {
    return {
        id: Number(row.id), no: row.no,
        manufacturerId: row.manufacturer_id == null ? null : Number(row.manufacturer_id),
        state: row.state, expectedDate: row.expected_date, currency: row.currency, notes: row.notes,
        createdBy: row.created_by, createdAt: row.created_at, placedAt: row.placed_at,
        arrivedAt: row.arrived_at, closedAt: row.closed_at
    };
}

async function createPurchaseOrder(dbPool, { manufacturerId = null, expectedDate = null, notes = null, lines = [], actor = 'system', state = 'Draft' } = {}) {
    if (!Array.isArray(lines) || !lines.length) throw createWmsError('WMS_EMPTY_PO', 'A purchase order needs at least one line.', 422);
    if (!PO_STATES.includes(state)) state = 'Draft';
    return withTransaction(dbPool, async (client) => {
        let mfg = null;
        if (manufacturerId != null) {
            const mres = await client.query('SELECT id FROM wms_manufacturers WHERE id = $1', [Number(manufacturerId)]);
            if (!mres.rows || !mres.rows.length) throw createWmsError('WMS_UNKNOWN_REFERENCE', 'That manufacturer does not exist.', 422);
            mfg = Number(manufacturerId);
        }
        const ins = await client.query(
            `INSERT INTO wms_purchase_orders (no, manufacturer_id, state, expected_date, notes, created_by, placed_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
            [await nextNoSeq(client, 'wms_po_no_seq', 'PO', 4), mfg, state, expectedDate || null,
                notes ? String(notes).slice(0, 255) : null, String(actor).slice(0, 120),
                state === 'Draft' ? null : new Date().toISOString()]);
        const po = ins.rows[0];
        for (const line of lines) {
            const key = identity.normalizeSkuKey(line.skuKey);
            const ordered = Number(line.ordered);
            if (!Number.isSafeInteger(ordered) || ordered < 0) throw createWmsError('WMS_INVALID_QTY', 'Ordered quantity must be a whole number.', 422);
            await client.query(
                `INSERT INTO wms_purchase_order_lines (po_id, sku_key, ordered, unit_cost) VALUES ($1,$2,$3,$4)
                 ON CONFLICT (po_id, sku_key) DO UPDATE SET ordered = EXCLUDED.ordered, unit_cost = EXCLUDED.unit_cost`,
                [po.id, key, ordered, line.unitCost == null ? null : Number(line.unitCost)]);
        }
        await client.query('INSERT INTO wms_purchase_order_status (po_id, state, by) VALUES ($1,$2,$3)', [po.id, state, String(actor).slice(0, 120)]);
        await client.query(`INSERT INTO wms_audit (actor, action, entity, entity_key, detail) VALUES ($1,'wms.po.create','purchase_order',$2,$3)`,
            [String(actor).slice(0, 120), po.no, JSON.stringify({ lines: lines.length, state })]);
        return { po: toPo(po), lines: await poLines(client, po.id) };
    }).catch((err) => { throw toWmsError(err, 'Purchase order could not be created'); });
}

async function poLines(client, poId) {
    const res = await client.query(
        `SELECT l.*, i.product_name, i.size FROM wms_purchase_order_lines l
           JOIN manual_inventory i ON i.sku_key = l.sku_key WHERE l.po_id = $1 ORDER BY l.id`, [poId]);
    return (res.rows || []).map((r) => ({
        id: Number(r.id), skuKey: r.sku_key, productName: r.product_name, size: r.size,
        ordered: Number(r.ordered), received: Number(r.received), damaged: Number(r.damaged),
        unitCost: r.unit_cost == null ? null : Number(r.unit_cost)
    }));
}

async function getPurchaseOrder(dbPool, id) {
    const client = await dbPool.connect();
    try {
        // The previous `WHERE id = $1 OR no = $1` bound ONE parameter to an
        // integer column and a varchar column at once, which Postgres rejects
        // with 42883 "operator does not exist: character varying = integer" on
        // every lookup. Split it into two typed comparisons so either an id or a
        // PO number resolves without a type clash (§6 live acceptance finding).
        const n = Number(id);
        const asId = Number.isInteger(n) ? n : null;
        const asNo = (typeof id === 'string' && /^PO-/.test(id)) ? id : null;
        const res = await client.query(
            'SELECT * FROM wms_purchase_orders WHERE ($1::int IS NOT NULL AND id = $1) OR ($2::text IS NOT NULL AND no = $2)',
            [asId, asNo]
        );
        const po = res.rows && res.rows[0];
        if (!po) return null;
        const lines = await poLines(client, po.id);
        const status = await client.query('SELECT state, at, by FROM wms_purchase_order_status WHERE po_id = $1 ORDER BY id', [po.id]);
        return { po: toPo(po), lines, status: status.rows || [] };
    } finally { client.release(); }
}

async function setPurchaseOrderState(dbPool, id, { state, actor = 'system' } = {}) {
    if (!PO_STATES.includes(state)) throw createWmsError('WMS_INVALID_STATE', `State must be one of ${PO_STATES.join(', ')}.`, 422);
    return withTransaction(dbPool, async (client) => {
        const res = await client.query('SELECT * FROM wms_purchase_orders WHERE id = $1 FOR UPDATE', [Number(id)]);
        const po = res.rows && res.rows[0];
        if (!po) throw createWmsError('WMS_NOT_FOUND', 'No such purchase order.', 404);
        const upd = await client.query(
            `UPDATE wms_purchase_orders SET state = $2::text,
                placed_at = CASE WHEN $2::text <> 'Draft' AND placed_at IS NULL THEN CURRENT_TIMESTAMP ELSE placed_at END,
                closed_at = CASE WHEN $2::text = 'Closed' THEN CURRENT_TIMESTAMP ELSE closed_at END
              WHERE id = $1 RETURNING *`, [po.id, state]);
        await client.query('INSERT INTO wms_purchase_order_status (po_id, state, by) VALUES ($1,$2,$3)', [po.id, state, String(actor).slice(0, 120)]);
        await client.query(`INSERT INTO wms_audit (actor, action, entity, entity_key, detail) VALUES ($1,'wms.po.state','purchase_order',$2,$3)`,
            [String(actor).slice(0, 120), po.no, `${po.state} → ${state}`]);
        return toPo(upd.rows[0]);
    }).catch((err) => { if (err && err.code && String(err.code).startsWith('WMS_')) throw err; throw toWmsError(err, 'PO state change rejected'); });
}

async function listPurchaseOrders(dbPool, { state = null, limit = 50, cursor = null } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const params = []; const where = [];
    if (state) { params.push(state); where.push(`state = $${params.length}`); }
    if (cursor != null && cursor !== '') { params.push(Number(cursor)); where.push(`id < $${params.length}`); }
    params.push(cap);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT * FROM wms_purchase_orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT $${params.length}`, params);
        const rows = (res.rows || []).map(toPo);
        const last = rows[rows.length - 1];
        return { rows, limit: cap, nextCursor: (rows.length === cap && last) ? String(last.id) : null };
    } finally { client.release(); }
}

/**
 * §22 "PO expected-date check | daily | flag overdue, feed the PO status report".
 *
 * Overdue is DERIVED, never stamped: a PO that arrives late is still the same row,
 * and a stored flag would go stale the moment stock is received. The exclusion set
 * is OPEN_PO_EXCLUDED_STATES — the very list the forecast uses to decide what
 * counts as on order — so the report and the reorder maths can never disagree.
 */
async function overduePurchaseOrders(dbPool, { now = new Date(), limit = 100 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT p.id, p.no, p.state, p.expected_date, m.name AS manufacturer,
                    COALESCE(SUM(GREATEST(l.ordered - l.received, 0)), 0)::int AS outstanding_units,
                    (p.expected_date::date - $2::date)::int AS days_late
               FROM wms_purchase_orders p
               LEFT JOIN wms_manufacturers m ON m.id = p.manufacturer_id
               LEFT JOIN wms_purchase_order_lines l ON l.po_id = p.id
              WHERE p.expected_date IS NOT NULL
                AND p.expected_date < $2::date
                AND NOT (p.state = ANY($1::text[]))
              GROUP BY p.id, p.no, p.state, p.expected_date, m.name
              ORDER BY days_late DESC, p.no ASC
              LIMIT $3`,
            [OPEN_PO_EXCLUDED_STATES, now, cap]
        );
        const rows = (res.rows || []).map((r) => ({
            id: Number(r.id), no: r.no, state: r.state,
            manufacturer: r.manufacturer || null,
            expectedDate: r.expected_date, daysLate: Number(r.days_late),
            outstandingUnits: Number(r.outstanding_units)
        }));
        return { overdue: rows.length, rows };
    } finally { client.release(); }
}

module.exports = {
    PO_STATES,
    listManufacturers, createManufacturer, updateManufacturer,
    upsertSkuPlanning,
    createDemandEvent, listDemandEvents, cancelDemandEvent,
    importSalesHistory, salesSeries, forecastRow, forecastRows, forecastRowCore,
    createPurchaseOrder, getPurchaseOrder, setPurchaseOrderState, listPurchaseOrders,
    overduePurchaseOrders
};
