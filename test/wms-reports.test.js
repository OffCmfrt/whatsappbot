'use strict';

/**
 * WMS Phase 4D — the Reports read side (plan §12).
 *
 * The screen renders whatever columns the endpoint returns, so the contract that
 * matters is: the catalogue lists all 21 §12 reports with the right availability,
 * the ledger/stock-backed ones build real { columns, rows } tables, and the
 * Phase 5/6-dependent ones return { available:false, reason } — never a fabricated
 * empty table (§H). A live-Postgres run proves the report SQL executes on a real
 * schema.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const reports = require('../src/services/wms/reports');

function fakePool(handlers) {
    return {
        connect: async () => ({
            query: async (sql) => {
                for (const h of handlers) {
                    if (h.match.test(sql)) {
                        if (h.throws) throw h.throws;
                        return { rows: h.rows || [], rowCount: (h.rows || []).length };
                    }
                }
                return { rows: [], rowCount: 0 };
            },
            release() {}
        })
    };
}

const CATALOGUE_ROWS = [
    { sku_key: 'a-m', product_name: 'Alpha', size: 'M', reorder_level: 5, legacy_quantity: 10, sellable: 8, packing: 1, qc_hold: 0, damaged: 2, reserved: 3 },
    { sku_key: 'b-l', product_name: 'Beta', size: 'L', reorder_level: 4, legacy_quantity: 0, sellable: 0, packing: 0, qc_hold: 0, damaged: 0, reserved: 0 },
    { sku_key: 'c-s', product_name: 'Gamma', size: 'S', reorder_level: 6, legacy_quantity: 2, sellable: 4, packing: 0, qc_hold: 0, damaged: 0, reserved: 0 }
];

// ── the catalogue ───────────────────────────────────────────────────────────

test('listReports exposes all 21 §12 reports and flags which have a real source', () => {
    const list = reports.listReports();
    assert.equal(list.length, 21, '§12 defines 21 reports');
    assert.equal(new Set(list.map((r) => r.slug)).size, 21, 'unique slugs');
    for (const r of list) {
        assert.equal(typeof r.available, 'boolean');
        if (!r.available) assert.ok(r.reason, 'an unavailable report must carry a reason (§H)');
    }
    // The ledger/stock-backed ones are available; the PO/receiving/packing/video
    // and sales-history ones are gated to later phases.
    assert.equal(list.find((r) => r.slug === 'current-inventory').available, true);
    assert.equal(list.find((r) => r.slug === 'sales-velocity').available, false, 'needs Phase 5 sales history');
    assert.equal(list.find((r) => r.slug === 'video-evidence-index').available, false, 'needs Phase 6 videos');
});

test('runReport on an unknown slug returns null (route maps it to a 404)', async () => {
    assert.equal(await reports.runReport(fakePool([]), 'does-not-exist'), null);
});

test('a pending report returns { available:false, reason } without touching the DB (§H)', async () => {
    let queries = 0;
    const pool = { connect: async () => ({ query: async () => { queries += 1; return { rows: [] }; }, release() {} }) };
    const out = await reports.runReport(pool, 'sales-velocity', {});
    assert.equal(out.available, false);
    assert.match(out.reason, /sales history/i);
    assert.equal(queries, 0, 'an unavailable source never runs SQL');
});

// ── balances + stock() reports ──────────────────────────────────────────────

test('current-inventory builds the 10-column ledger table with real figures', async () => {
    const out = await reports.runReport(fakePool([{ match: /FROM manual_inventory i/, rows: CATALOGUE_ROWS }]), 'current-inventory', {});
    assert.equal(out.available, true);
    assert.equal(out.columns.length, 10);
    assert.equal(out.rows.length, 3);
    const a = out.rows.find((r) => r.skuKey === 'a-m');
    assert.equal(a.available, 5, '8 sellable − 3 reserved');
    assert.equal(a.physical, 11);
    assert.ok(out.generatedAt && out.name === 'Current inventory');
});

test('stockouts is current inventory filtered to available ≤ 0 (§12)', async () => {
    const out = await reports.runReport(fakePool([{ match: /FROM manual_inventory i/, rows: CATALOGUE_ROWS }]), 'stockouts', {});
    assert.equal(out.rows.length, 1, 'only b-l (available 0) is stocked out');
    assert.equal(out.rows[0].skuKey, 'b-l');
});

// ── movement reports ────────────────────────────────────────────────────────

test('inventory inward keeps only movements with no from-location and applies the date window (§12)', async () => {
    let seenSql = '';
    let seenParams = null;
    const pool = {
        connect: async () => ({
            query: async (sql, params) => {
                seenSql = sql; seenParams = params;
                return { rows: [{ at: new Date().toISOString(), type: 'INWARD', sku_key: 'a-m', qty: 5, from_location: null, from_bucket: null, to_location: 1, to_bucket: 'Sellable', actor: 'sam', ref: 'PO-1', ref_type: 'po', to_code: 'R01' }] };
            },
            release() {}
        })
    };
    const from = '2026-11-01T00:00:00Z';
    const out = await reports.runReport(pool, 'inventory-inward', { from });
    assert.equal(out.available, true);
    assert.match(seenSql, /m\.from_location IS NULL/, 'inward = no from-location');
    assert.ok(!/OFFSET/i.test(seenSql), 'reports never use OFFSET (§E)');
    assert.deepEqual(seenParams, [new Date(from)], 'the from-date filter is bound as a parameter, not interpolated');
    assert.equal(out.rows[0].direction, 'In', 'a movement with no origin reads In');
    assert.equal(out.rows[0].to, 'Sellable R01', 'destination bucket + location code render');
});

test('the SKU movement ledger forwards a sku filter and In/Out direction', async () => {
    let seenParams = null;
    const pool = {
        connect: async () => ({
            query: async (sql, params) => {
                seenParams = params;
                return { rows: [{ at: new Date().toISOString(), type: 'PACK_COMPLETE', sku_key: 'a-m', qty: 1, from_location: 1, from_bucket: 'Packing', to_location: null, to_bucket: null, actor: 'sam', ref: 'OFC-1', ref_type: 'order', from_code: 'R01' }] };
            },
            release() {}
        })
    };
    const out = await reports.runReport(pool, 'sku-movement-ledger', { sku: 'a-m' });
    assert.equal(out.available, true);
    assert.deepEqual(seenParams, ['a-m'], 'the sku filter is bound');
    assert.equal(out.rows[0].direction, 'Out', 'a movement with no destination reads Out');
});

// ── ageing helper ───────────────────────────────────────────────────────────

test('bracketFor maps age in days to the §12 brackets', () => {
    assert.equal(reports.bracketFor(null), 'no inward recorded', 'a SKU with no inward is not a fabricated age');
    assert.equal(reports.bracketFor(15), '0–30');
    assert.equal(reports.bracketFor(45), '31–60');
    assert.equal(reports.bracketFor(75), '61–90');
    assert.equal(reports.bracketFor(100), '91–120');
    assert.equal(reports.bracketFor(150), '121–180');
    assert.equal(reports.bracketFor(400), '180+');
});

// ── live Postgres: the report SQL must run against a real schema ─────────────

const TEST_URL = process.env.WMS_TEST_DB_URL || '';
function isLoopback(u) { try { const h = new URL(u).hostname; return h === 'localhost' || h === '127.0.0.1' || h === '::1'; } catch (_) { return false; } }
const LIVE_SKIP = !TEST_URL ? 'set WMS_TEST_DB_URL' : (!isLoopback(TEST_URL) && process.env.WMS_TEST_DB_CONFIRM_NON_PROD !== 'true' ? 'non-loopback and unconfirmed' : false);

let Pool; try { Pool = require('pg').Pool; } catch (_) { Pool = null; }
const livePool = (TEST_URL && Pool) ? new Pool({ connectionString: TEST_URL, ssl: isLoopback(TEST_URL) ? false : { rejectUnauthorized: false }, max: 2 }) : null;

test('live: the data-backed reports execute real SQL on an installed schema', { skip: LIVE_SKIP }, async () => {
    const wmsSchema = require('../src/database/wmsSchema');
    await livePool.query(`CREATE TABLE IF NOT EXISTS manual_inventory (
        id SERIAL PRIMARY KEY, product_name VARCHAR(255) NOT NULL, category VARCHAR(100),
        size VARCHAR(10) NOT NULL, sku_key VARCHAR(255) UNIQUE NOT NULL, quantity INTEGER DEFAULT 0,
        reorder_level INTEGER DEFAULT 0, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    const report = await wmsSchema.initializeWmsTables(livePool);
    assert.ok(report.ok, 'WMS schema applied for the live report check');
    await livePool.query(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity, reorder_level)
        VALUES ('Live Prod', 'M', 'live-rpt-m', 3, 5) ON CONFLICT (sku_key) DO NOTHING`);

    for (const slug of ['current-inventory', 'stockouts', 'inventory-by-location', 'inventory-inward', 'inventory-outward', 'sku-movement-ledger', 'inventory-adjustments', 'stock-ageing']) {
        const out = await reports.runReport(livePool, slug, {});
        assert.equal(out.available, true, slug + ' is data-backed in Phase 4');
        assert.ok(Array.isArray(out.columns) && Array.isArray(out.rows), slug + ' returns columns + rows');
    }
    // Reconciliation runs the real reconcile() over the ledger.
    const rec = await reports.runReport(livePool, 'ledger-reconciliation', {});
    assert.equal(rec.available, true);
    assert.ok(rec.rows.some((r) => r.check === 'Balances match the movement ledger'), 'the clean/mismatch verdict row is present');
    // A pending report still refuses to fabricate on the live DB too.
    assert.equal((await reports.runReport(livePool, 'purchase-order-status', {})).available, false);
    await livePool.query(`DELETE FROM manual_inventory WHERE sku_key = 'live-rpt-m'`);
});

test.after(async () => { if (livePool) await livePool.end(); });
