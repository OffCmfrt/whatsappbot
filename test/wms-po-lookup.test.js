'use strict';

/**
 * §6 live-acceptance regression: GET /purchase-orders/:id (planning-db.getPurchaseOrder).
 *
 * The previous `WHERE id = $1 OR no = $1` bound ONE parameter to an integer column
 * and a varchar column, so EVERY live lookup threw Postgres 42883 ("operator does
 * not exist: character varying = integer"), which isMissingTable then disguised as a
 * WMS_SCHEMA_MISSING 503. The offline suites use a fake pool and never surfaced it;
 * this test pins the real-Postgres fix. Loopback-guarded like the other live suites.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const TEST_URL = process.env.WMS_TEST_DB_URL || '';
function hostOf(url) { try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; } }
function isLoopback(url) { const h = hostOf(url); return h === 'localhost' || h === '::1' || h === '0.0.0.0' || h === '127.0.0.1' || /^127\.\d+\.\d+\.\d+$/.test(h); }
function guardError(url) {
    if (!url) return null;
    const prod = process.env.SUPABASE_DB_URL || '';
    const idOf = (u) => { try { const p = new URL(u); return `${p.hostname.toLowerCase()}${p.pathname.toLowerCase()}`; } catch (_) { return String(u).toLowerCase(); } };
    if (prod && idOf(prod) === idOf(url)) return 'points at production';
    if (!process.env.SUPABASE_DB_URL && !isLoopback(url) && process.env.WMS_TEST_DB_CONFIRM_NON_PROD !== 'true') return 'remote host with no comparison';
    return null;
}
const SKIP = (function () { if (!TEST_URL) return 'set WMS_TEST_DB_URL'; const g = guardError(TEST_URL); return g ? `skipped: ${g}` : false; })();

const wmsSchema = require('../src/database/wmsSchema');
const planningDb = require('../src/services/wms/planning-db');

let Pool; try { Pool = require('pg').Pool; } catch (_) { Pool = null; }
const pool = (TEST_URL && Pool) ? new Pool({
    connectionString: TEST_URL, ssl: /localhost|127\.0\.0\.1/.test(TEST_URL) ? false : { rejectUnauthorized: false },
    max: 4, application_name: 'wms-po-lookup'
}) : null;
const exec = (sql, params) => pool.query(sql, params);
const PID = process.pid;
const SKU = 'po-lookup-' + PID + '-sku';
let createdPoId = null;
let createdMfgId = null;
let createdNo = null;

async function ensure() {
    await exec(`CREATE TABLE IF NOT EXISTS manual_inventory (
        id SERIAL PRIMARY KEY, product_name VARCHAR(255) NOT NULL, category VARCHAR(100),
        size VARCHAR(10) NOT NULL, sku_key VARCHAR(255) UNIQUE NOT NULL, quantity INTEGER DEFAULT 0,
        reorder_level INTEGER DEFAULT 0, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await exec(`CREATE TABLE IF NOT EXISTS hub_operators (
        id SERIAL PRIMARY KEY, username VARCHAR(120) UNIQUE NOT NULL, is_active BOOLEAN DEFAULT TRUE)`);
    const rep = await wmsSchema.initializeWmsTables(pool);
    assert.ok(rep.ok, `schema did not apply: ${JSON.stringify(rep.steps.filter((s) => !s.ok))}`);
    // createPurchaseOrder validates each line SKU against manual_inventory, so the
    // fixture must carry the row before the PO is written.
    await exec(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity)
        VALUES ('Lookup Tee','M',$1,0) ON CONFLICT (sku_key) DO NOTHING`, [SKU]);
    const mfg = await planningDb.createManufacturer(pool, { name: 'Lookup Mfg ' + PID, leadTimeDays: 6, actor: 'po-lookup' });
    createdMfgId = mfg.id;
    const { po } = await planningDb.createPurchaseOrder(pool, {
        manufacturerId: mfg.id, expectedDate: '2026-12-31', state: 'Draft',
        lines: [{ skuKey: SKU, ordered: 5, unitCost: 42 }], actor: 'po-lookup'
    });
    createdPoId = po.id; createdNo = po.no;
}

test('getPurchaseOrder resolves by numeric id without the 42883 type clash', { skip: SKIP }, async () => {
    await ensure();
    const byId = await planningDb.getPurchaseOrder(pool, createdPoId);
    assert.ok(byId && byId.po, 'numeric id lookup returned nothing (previously threw 42883)');
    assert.equal(Number(byId.po.id), Number(createdPoId));
    assert.equal(byId.lines.length, 1);
});

test('getPurchaseOrder resolves by PO number too', { skip: SKIP }, async () => {
    const byNo = await planningDb.getPurchaseOrder(pool, createdNo);
    assert.ok(byNo && byNo.po, 'PO-number lookup returned nothing (previously threw 42883)');
    assert.equal(byNo.po.no, createdNo);
});

test('getPurchaseOrder returns null for an unknown id rather than throwing', { skip: SKIP }, async (t) => {
    t.after(async () => {
        if (createdPoId != null) await exec('DELETE FROM wms_purchase_order_status WHERE po_id=$1', [createdPoId]).catch(() => { });
        if (createdPoId != null) await exec('DELETE FROM wms_purchase_order_lines WHERE po_id=$1', [createdPoId]).catch(() => { });
        if (createdPoId != null) await exec('DELETE FROM wms_purchase_orders WHERE id=$1', [createdPoId]).catch(() => { });
        if (createdMfgId != null) await exec('DELETE FROM wms_manufacturers WHERE id=$1', [createdMfgId]).catch(() => { });
        await exec('DELETE FROM manual_inventory WHERE sku_key=$1', [SKU]).catch(() => { });
        await pool.end();
    });
    const none = await planningDb.getPurchaseOrder(pool, 99999999);
    assert.equal(none, null);
});
