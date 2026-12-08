'use strict';

/**
 * WMS Phase 4D — the Reports read side (plan §12).
 *
 * §12 defines 21 reports, each "built live from the ledger and the derived
 * stock() figures", filterable by a from/to range, exportable and printable.
 * This module implements the reports whose row source exists in the Phase 1–3
 * schema (the ledger, the derived buckets and the adjustment log) and, for the
 * rest, returns an explicit `{ available: false, reason }` — never a fabricated
 * zero (§H). The §12 row-source column tells us which is which:
 *
 *   balances + stock()            → Current inventory, Stockouts, By location   (built)
 *   wms_movements                 → SKU ledger, Inward, Outward, Reconciliation (built)
 *   wms_adjustments               → Inventory adjustments                       (built)
 *   last INWARD/QC_PASS           → Stock ageing                                (built)
 *   cost / receiving / packing /
 *   scan outcomes / sales history /
 *   POs / wms_orders / videos     → the remaining 12 (Phase 5/6)                (unavailable)
 *
 * Everything here is a pure read. No movement is written, no balance touched.
 * Each builder resolves to { columns:[{key,label,align}], rows, totalRows } (the
 * shape §12's endpoint returns) OR { available:false, reason }.
 */

const { STOCK_BUCKETS } = require('./constants');
const { catalogueBalances } = require('./readSide');

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function iso(v) { return v ? new Date(v).toISOString() : null; }

// §12 date filter: bindable [from, to] timestamps or nulls. Position reports
// ignore them (they describe "now", not a window); movement reports apply them.
function windowOf(query = {}) {
    const from = query.from && !Number.isNaN(Date.parse(query.from)) ? new Date(query.from) : null;
    const to = query.to && !Number.isNaN(Date.parse(query.to)) ? new Date(query.to) : null;
    return { from, to };
}
function within(col, w, params) {
    // Appends AND-bound date conditions to the caller's WHERE TRUE base; pushes
    // each bound value and returns its fragment. No date → empty string.
    let sql = '';
    if (w.from) { params.push(w.from); sql += ` AND ${col} >= $${params.length}`; }
    if (w.to) { params.push(w.to); sql += ` AND ${col} <= $${params.length}`; }
    return sql;
}

function unavailable(reason) { return { available: false, reason }; }
function table(columns, rows) { return { available: true, columns, rows, totalRows: rows.length }; }

// ── balances + stock() family ───────────────────────────────────────────────

async function loadBalances(dbPool) {
    const client = await dbPool.connect();
    try { return await catalogueBalances(client); } finally { client.release(); }
}

const CURRENT_COLS = [
    { key: 'skuKey', label: 'SKU' }, { key: 'productName', label: 'Product' },
    { key: 'size', label: 'Size', align: 'center' },
    { key: 'sellable', label: 'Sellable', align: 'right' },
    { key: 'reserved', label: 'Reserved', align: 'right' },
    { key: 'available', label: 'Available', align: 'right' },
    { key: 'packing', label: 'In packing', align: 'right' },
    { key: 'qcHold', label: 'QC hold', align: 'right' },
    { key: 'damaged', label: 'Damaged', align: 'right' },
    { key: 'physical', label: 'Physical', align: 'right' }
];
function toCurrentRow(s) {
    return {
        skuKey: s.skuKey, productName: s.productName, size: s.size,
        sellable: s.sellable, reserved: s.reserved, available: s.available,
        packing: s.buckets[STOCK_BUCKETS.PACKING], qcHold: s.buckets[STOCK_BUCKETS.QC_HOLD],
        damaged: s.buckets[STOCK_BUCKETS.DAMAGED], physical: s.physical
    };
}

function currentInventory(rows) { return table(CURRENT_COLS, rows.map(toCurrentRow)); }
function stockouts(rows) {
    // §12: Stockouts is Current inventory filtered to available ≤ 0.
    return table(CURRENT_COLS, rows.filter((s) => s.available <= 0).map(toCurrentRow));
}

async function inventoryByLocation(dbPool) {
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT l.code, l.name, l.kind, b.bucket, SUM(b.qty)::int AS units
               FROM wms_stock_balances b
               JOIN wms_locations l ON l.id = b.location_id
              GROUP BY l.code, l.name, l.kind, b.bucket
              ORDER BY l.code, b.bucket`);
        return table(
            [{ key: 'code', label: 'Location' }, { key: 'name', label: 'Name' },
             { key: 'kind', label: 'Kind' }, { key: 'bucket', label: 'Bucket' },
             { key: 'units', label: 'Units', align: 'right' }],
            (res.rows || []).map((r) => ({ code: r.code, name: r.name, kind: r.kind, bucket: r.bucket, units: num(r.units) })));
    } finally { client.release(); }
}

// ── wms_movements family ────────────────────────────────────────────────────

const MOVE_COLS = [
    { key: 'at', label: 'At' }, { key: 'type', label: 'Type' },
    { key: 'skuKey', label: 'SKU' }, { key: 'qty', label: 'Qty', align: 'right' },
    { key: 'direction', label: 'In/Out' },
    { key: 'from', label: 'From' }, { key: 'to', label: 'To' },
    { key: 'actor', label: 'By' }, { key: 'ref', label: 'Ref' }
];
function mapMovement(r) {
    const dir = !r.from_location ? 'In' : (!r.to_location ? 'Out' : 'Move');
    return {
        at: iso(r.at), type: r.type, skuKey: r.sku_key, qty: num(r.qty), direction: dir,
        from: r.from_location ? `${r.from_bucket || ''}${r.from_code ? ' ' + r.from_code : ''}`.trim() : '—',
        to: r.to_location ? `${r.to_bucket || ''}${r.to_code ? ' ' + r.to_code : ''}`.trim() : '—',
        actor: r.actor || '—', ref: r.ref || r.ref_type || '—'
    };
}
async function runMovements(dbPool, { extraWhere = '', params = [], limit = 2000, orderDesc = true } = {}) {
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT m.at, m.type, m.sku_key, m.qty, m.from_location, m.from_bucket,
                    m.to_location, m.to_bucket, m.actor, m.ref, m.ref_type,
                    lf.code AS from_code, lt.code AS to_code
               FROM wms_movements m
               LEFT JOIN wms_locations lf ON lf.id = m.from_location
               LEFT JOIN wms_locations lt ON lt.id = m.to_location
              WHERE TRUE ${extraWhere}
              ORDER BY m.at ${orderDesc ? 'DESC' : 'ASC'}, m.id ${orderDesc ? 'DESC' : 'ASC'}
              LIMIT ${Math.min(limit, 5000)}`, params);
        return (res.rows || []).map(mapMovement);
    } finally { client.release(); }
}

function skuMovementLedger(dbPool, query) {
    const w = windowOf(query);
    const params = [];
    let where = '';
    if (query.sku) { params.push(String(query.sku).slice(0, 120)); where += ` AND m.sku_key = $${params.length}`; }
    where += within('m.at', w, params);
    return runMovements(dbPool, { extraWhere: where, params }).then((rows) => table(MOVE_COLS, rows));
}
function inventoryInward(dbPool, query) {
    const w = windowOf(query);
    const params = [];
    let where = ' AND m.from_location IS NULL' + within('m.at', w, params); // §12: inward = no from_loc
    return runMovements(dbPool, { extraWhere: where, params }).then((rows) => table(MOVE_COLS, rows));
}
function inventoryOutward(dbPool, query) {
    const w = windowOf(query);
    const params = [];
    let where = ' AND m.to_location IS NULL' + within('m.at', w, params); // §12: outward = no to_loc
    return runMovements(dbPool, { extraWhere: where, params }).then((rows) => table(MOVE_COLS, rows));
}

async function ledgerReconciliation(dbPool) {
    const reconcile = require('./reconcile');
    const r = await reconcile.reconcile(dbPool, { limit: 5000 });
    const rows = [
        { check: 'Balances match the movement ledger', value: r.ok ? 'Clean' : `MISMATCH (${(r.differences || []).length})` },
        { check: 'Ledger combinations checked', value: num(r.checked && r.checked.ledgerCombinations) },
        { check: 'Cached rows checked', value: num(r.checked && r.checked.cachedRows) },
        { check: 'Movements summed', value: num(r.checked && r.checked.movements) },
        { check: 'Last movement at', value: iso(r.checked && r.checked.lastMovementAt) || '—' }
    ];
    return table([{ key: 'check', label: 'Check' }, { key: 'value', label: 'Result' }], rows);
}

// ── wms_adjustments family ──────────────────────────────────────────────────

async function inventoryAdjustments(dbPool, query) {
    const w = windowOf(query);
    const client = await dbPool.connect();
    try {
        const params = [];
        const where = within('a.created_at', w, params);
        const res = await client.query(
            `SELECT a.no, a.created_at, a.sku_key, a.bucket, a.system_qty, a.counted_qty,
                    a.delta, a.reason, a.state, a.requested_by, a.decided_by
               FROM wms_adjustments a WHERE TRUE ${where}
              ORDER BY a.created_at DESC LIMIT 2000`, params);
        return table(
            [{ key: 'no', label: 'Adj #' }, { key: 'createdAt', label: 'When' },
             { key: 'skuKey', label: 'SKU' }, { key: 'bucket', label: 'Bucket' },
             { key: 'systemQty', label: 'System', align: 'right' },
             { key: 'countedQty', label: 'Counted', align: 'right' },
             { key: 'delta', label: 'Delta', align: 'right' },
             { key: 'reason', label: 'Reason' }, { key: 'state', label: 'State' },
             { key: 'requestedBy', label: 'Requested' }, { key: 'decidedBy', label: 'Decided' }],
            (res.rows || []).map((a) => ({
                no: a.no, createdAt: iso(a.created_at), skuKey: a.sku_key, bucket: a.bucket,
                systemQty: a.system_qty, countedQty: a.counted_qty, delta: a.delta,
                reason: a.reason, state: a.state, requestedBy: a.requested_by, decidedBy: a.decided_by || '—'
            })));
    } finally { client.release(); }
}

// ── stock ageing (built from the last inward movement) ──────────────────────

const AGE_BRACKETS = [[30, '0–30'], [60, '31–60'], [90, '61–90'], [120, '91–120'], [180, '121–180'], [Infinity, '180+']];
function bracketFor(days) { if (days == null) return 'no inward recorded'; for (const [max, label] of AGE_BRACKETS) { if (days <= max) return label; } return '180+'; }

async function stockAgeing(dbPool) {
    const balances = await loadBalances(dbPool);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT sku_key, MAX(at) AS last_inward FROM wms_movements
              WHERE type IN ('INWARD','INITIAL_STOCK','QC_PASS') GROUP BY sku_key`);
        const last = {};
        for (const r of res.rows || []) last[r.sku_key] = r.last_inward;
        const now = Date.now();
        const rows = balances.map((s) => {
            const li = last[s.skuKey];
            const days = li ? Math.floor((now - new Date(li).getTime()) / 86400000) : null;
            return {
                skuKey: s.skuKey, productName: s.productName, physical: s.physical,
                lastInward: iso(li) || '—', ageDays: days, bracket: bracketFor(days)
            };
        }).sort((a, b) => (b.ageDays == null ? -1 : a.ageDays == null ? 1 : b.ageDays - a.ageDays));
        return table(
            [{ key: 'skuKey', label: 'SKU' }, { key: 'productName', label: 'Product' },
             { key: 'physical', label: 'Physical', align: 'right' },
             { key: 'lastInward', label: 'Last inward' },
             { key: 'ageDays', label: 'Age (days)', align: 'right' },
             { key: 'bracket', label: 'Bracket' }], rows);
    } finally { client.release(); }
}

// ── registry ────────────────────────────────────────────────────────────────

// `pending` marks a report whose §12 row source is a Phase 5/6 subsystem that
// has no table yet; the endpoint returns { available:false, reason } (§H).
const REPORTS = [
    { slug: 'current-inventory', label: 'Current inventory', group: 'Position', run: async (db) => currentInventory(await loadBalances(db)) },
    { slug: 'inventory-valuation', label: 'Inventory valuation', group: 'Position', pending: 'Cost valuation lands with the purchase-order pipeline (Phase 5).' },
    { slug: 'inventory-by-location', label: 'Inventory by location', group: 'Position', run: (db) => inventoryByLocation(db) },
    { slug: 'stockouts', label: 'Stockouts', group: 'Position', run: async (db) => stockouts(await loadBalances(db)) },
    { slug: 'sku-movement-ledger', label: 'SKU movement ledger', group: 'Movement', run: (db, q) => skuMovementLedger(db, q) },
    { slug: 'inventory-inward', label: 'Inventory inward', group: 'Movement', run: (db, q) => inventoryInward(db, q) },
    { slug: 'inventory-outward', label: 'Inventory outward', group: 'Movement', run: (db, q) => inventoryOutward(db, q) },
    { slug: 'ledger-reconciliation', label: 'Ledger reconciliation', group: 'Movement', run: (db) => ledgerReconciliation(db) },
    { slug: 'stock-discrepancies', label: 'Stock discrepancies', group: 'Accuracy', pending: 'Requires receiving lines (received + damaged vs expected), a Phase 5 Receiving artifact.' },
    { slug: 'inventory-adjustments', label: 'Inventory adjustments', group: 'Accuracy', run: (db, q) => inventoryAdjustments(db, q) },
    { slug: 'cycle-count', label: 'Cycle count', group: 'Accuracy', pending: 'The count-variance report lands with the count-close integration (Phase 5).' },
    { slug: 'packing-accuracy', label: 'Packing accuracy', group: 'Accuracy', pending: 'Requires packing sessions, built in Phase 5.' },
    { slug: 'incorrect-scans', label: 'Incorrect scans', group: 'Accuracy', pending: 'Requires scan-outcome recording, built in Phase 5.' },
    { slug: 'stock-ageing', label: 'Stock ageing', group: 'Ageing & value', run: (db) => stockAgeing(db) },
    { slug: 'dead-stock', label: 'Dead stock', group: 'Ageing & value', pending: 'Requires days-since-last-sale from imported sales history (Phase 5).' },
    { slug: 'replenishment-recommendations', label: 'Replenishment recommendations', group: 'Planning', pending: 'Requires the forecast demand series and open POs (Phase 5).' },
    { slug: 'sales-velocity', label: 'Sales velocity', group: 'Planning', pending: 'Requires sales history, imported in Phase 5.' },
    { slug: 'purchase-order-status', label: 'Purchase order status', group: 'Planning', pending: 'Purchase orders are a Phase 5 subsystem.' },
    { slug: 'orders-packed', label: 'Orders packed', group: 'Orders & evidence', pending: 'Requires packing completion timestamps (Phase 5).' },
    { slug: 'orders-awaiting-packing', label: 'Orders awaiting packing', group: 'Orders & evidence', pending: '§12 sources this from the Phase 5 order/queue table.' },
    { slug: 'video-evidence-index', label: 'Video evidence index', group: 'Orders & evidence', pending: 'Packing videos are a Phase 6 subsystem.' }
];

const BY_SLUG = Object.fromEntries(REPORTS.map((r) => [r.slug, r]));

function listReports() {
    return REPORTS.map((r) => ({
        slug: r.slug, label: r.label, group: r.group,
        available: !r.pending, reason: r.pending || null
    }));
}

async function runReport(dbPool, slug, query = {}) {
    const def = BY_SLUG[slug];
    if (!def) return null; // route → 404
    if (def.pending) return unavailable(def.pending);
    const out = await def.run(dbPool, query);
    return Object.assign({ name: def.label, slug: def.slug, generatedAt: new Date().toISOString(), filter: windowOf(query) }, out);
}

module.exports = { REPORTS, BY_SLUG, listReports, runReport, bracketFor };
