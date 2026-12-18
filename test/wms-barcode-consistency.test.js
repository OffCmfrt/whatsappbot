'use strict';

/**
 * §7 gap-1 — barcode resolver consistency across every workflow.
 *
 * The audit's worry: Receiving used a lenient resolver while Labels / Counts /
 * Packing used a strict one, so a hand-built "OFC"+digits code that sat in
 * wms_barcodes (the table CHECK only enforces the 13-char FORMAT regex, not the
 * Luhn digit) could be accepted at the dock yet read UnknownBarcode on the
 * shop floor. All four paths now gate on the SAME barcodes.validateBarcode
 * contract, so a code is accepted/rejected identically everywhere.
 *
 * Canonical format (per plan §6.1/§6.2/§6.6, reconciling the §5 "8 digits"
 * sequence wording): OFC + 9-digit zero-padded sequence + 1 Luhn check digit =
 * 13 characters. The total length is the load-bearing contract; it is asserted
 * here, not assumed.
 *
 * Runs against the disposable PostgreSQL only (hostile loopback guard).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const TEST_URL = process.env.WMS_TEST_DB_URL || '';
function hostOf(url) { try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; } }
function isLoopback(url) {
    const h = hostOf(url);
    return h === 'localhost' || h === '::1' || h === '0.0.0.0' || h === '127.0.0.1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}
function guardError(url) {
    if (!url) return null;
    const prod = process.env.SUPABASE_DB_URL || '';
    const idOf = (u) => { try { const p = new URL(u); return `${p.hostname.toLowerCase()}${p.pathname.toLowerCase()}`; } catch (_) { return String(u).toLowerCase(); } };
    if (prod && idOf(prod) === idOf(url)) return 'points at production';
    if (!process.env.SUPABASE_DB_URL && !isLoopback(url) && process.env.WMS_TEST_DB_CONFIRM_NON_PROD !== 'true') return 'remote host with no SUPABASE_DB_URL';
    return null;
}
const SKIP = (function () {
    if (!TEST_URL) return 'set WMS_TEST_DB_URL';
    const g = guardError(TEST_URL);
    return g ? `skipped: ${g}` : false;
})();

const wmsSchema = require('../src/database/wmsSchema');
const barcodes = require('../src/services/wms/barcodes');
const barcodesDb = require('../src/services/wms/barcodes-db');
const receivingDb = require('../src/services/wms/receiving-db');
const labels = require('../src/services/wms/labels');

let Pool; try { Pool = require('pg').Pool; } catch (_) { Pool = null; }
const pool = (TEST_URL && Pool) ? new Pool({
    connectionString: TEST_URL,
    ssl: /localhost|127\.0\.0\.1/.test(TEST_URL) ? false : { rejectUnauthorized: false },
    max: 4,
    application_name: 'wms-barcode-consistency'
}) : null;
const PID = process.pid;
const exec = (sql, params) => pool.query(sql, params);
const wmsError = (code) => (err) => err && err.code === code;

let n = 0;
async function newSku() {
    n += 1;
    const key = `bcd-${PID}-${n}`;
    await exec(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity, reorder_level)
                VALUES ('BCD Widget','M',$1,0,5) ON CONFLICT (sku_key) DO NOTHING`, [key]);
    return key;
}
async function seedLocation(code) {
    await exec(`INSERT INTO wms_locations (code, kind, status, name) VALUES ($1,'Storage','Active',$1)
                ON CONFLICT (code) DO UPDATE SET status='Active'`, [code]);
}

test.before(async () => {
    if (SKIP) return;
    await exec(`CREATE TABLE IF NOT EXISTS manual_inventory (
        id SERIAL PRIMARY KEY, product_name VARCHAR(255) NOT NULL, category VARCHAR(100),
        size VARCHAR(10) NOT NULL, sku_key VARCHAR(255) UNIQUE NOT NULL, quantity INTEGER DEFAULT 0,
        reorder_level INTEGER DEFAULT 0, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    const report = await wmsSchema.initializeWmsTables(pool);
    assert.ok(report.ok, 'schema failed');
    await seedLocation('BCD-1');
});
test.after(async () => { if (!SKIP && pool) await pool.end(); });

// ── canonical contract ───────────────────────────────────────────────────────
test('canonical barcode is OFC + 9-digit sequence + 1 Luhn check digit (13 chars)', { skip: SKIP }, () => {
    const good = barcodes.generateBarcode(123456789);
    assert.equal(good.length, 13, 'total length is 13');
    assert.equal(good.slice(0, 3), 'OFC', 'OFC prefix');
    assert.match(good, /^OFC\d{10}$/, 'matches the table CHECK format');
    assert.ok(barcodes.validateBarcode(good), 'a generated code passes validation');
    assert.ok(!barcodes.validateBarcode('OFC123'), 'a short/legacy code is rejected');
});

// ── one code, one verdict across every workflow ──────────────────────────────
test('a code Receiving accepts is resolved identically by Labels / Counts / Packing', { skip: SKIP }, async () => {
    const sku = await newSku();
    const { barcode } = await barcodesDb.ensureBarcode(pool, { skuKey: sku, actor: 'bcd' });
    const code = barcode.value;

    // Shared strict gate agrees for all readers. labels.js requires the SAME
    // barcodes.validateBarcode (labels.js:25/53), so this single validator is the
    // one contract behind Receiving, Labels, Counts and Packing.
    assert.ok(barcodes.validateBarcode(code), 'validateBarcode');

    // Packing / Counts path (barcodesDb.resolveBarcode).
    const resolved = await barcodesDb.resolveBarcode(pool, code);
    assert.equal(resolved.skuKey, sku, 'resolveBarcode returns the SKU');

    // Receiving path (a real dock scan of the SAME code).
    const s = await receivingDb.create(pool, { type: 'Manufacturer', location: 'BCD-1', actor: 'bcd' });
    const scan = await receivingDb.scan(pool, { sessionId: s.id, barcode: code, actor: 'bcd', idempotencyKey: `bcd:${s.id}:${code}` });
    assert.equal(scan.accepted, true, 'Receiving accepts the same code it shares the contract for');
    assert.equal(scan.line.skuKey, sku, 'Receiving lands on the SAME SKU the floor resolvers return');
});

// ── the divergence the fix removes: format-valid but Luhn-invalid ────────────
test('a bad-Luhn code present in wms_barcodes is rejected by BOTH Receiving and the floor', { skip: SKIP }, async () => {
    const sku = await newSku();
    const good = barcodes.generateBarcode(987654321);
    const last = good.slice(-1);
    const bad = good.slice(0, -1) + (last === '0' ? '1' : '0'); // same length/format, wrong check digit
    assert.match(bad, /^OFC\d{10}$/, 'still passes the table FORMAT check');
    assert.ok(!barcodes.validateBarcode(bad), 'but fails the Luhn check');

    // Seat it directly as an Active label, bypassing the minter, to emulate a
    // hand-seeded test barcode.
    const inv = await exec('SELECT id FROM manual_inventory WHERE sku_key = $1', [sku]);
    await exec(`INSERT INTO wms_barcodes (value, sku_key, sku_id, status) VALUES ($1,$2,$3,'Active')
                ON CONFLICT (value) DO NOTHING`, [bad, sku, inv.rows[0].id]);
    const present = await exec('SELECT 1 FROM wms_barcodes WHERE value = $1', [bad]);
    assert.equal(present.rows.length, 1, 'the row genuinely exists in the table');

    // Strict resolvers (Labels / Counts / Packing) refuse it on the format gate.
    const floorErr = await barcodesDb.resolveBarcode(pool, bad).then(() => null).catch((e) => e);
    assert.ok(wmsError('WMS_UNKNOWN_BARCODE')(floorErr), 'resolveBarcode must reject a bad-Luhn code');

    // Receiving must now refuse it too (this is the consistency fix) — even
    // though the row is physically present.
    const s = await receivingDb.create(pool, { type: 'Manufacturer', location: 'BCD-1', actor: 'bcd' });
    const scan = await receivingDb.scan(pool, { sessionId: s.id, barcode: bad, actor: 'bcd', idempotencyKey: `bad:${s.id}:${bad}` });
    assert.equal(scan.accepted, false, 'Receiving must not accept a code the floor rejects');
    assert.equal(scan.result, 'Unknown barcode', 'and it is logged as unknown, not silently booked');
    const lines = (await receivingDb.get(pool, s.id)).lines;
    assert.equal(lines.length, 0, 'no line was created for the invalid code');
});
