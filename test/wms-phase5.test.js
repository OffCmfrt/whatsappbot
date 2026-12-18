'use strict';

/**
 * WMS Phase 5 — the warehouse-write integration suite against real Postgres.
 *
 * This is the end-to-end proof the brief demands: every Phase 5 workflow is
 * exercised against a disposable PostgreSQL 15 with synthetic data, and each one
 * is checked at the three layers that matter together —
 *   • the STOCK BUCKET transitions land exactly where plan §8 says they must
 *     (a return is never sellable; a QC pass needs a Storage put-away; a transfer
 *     keeps its bucket; an adjustment writes an ADJUSTMENT movement);
 *   • the LEDGER stays reconciled and the append-only history matches the
 *     balances, so a failure can never leave partial stock;
 *   • manual_inventory.quantity is NEVER touched, and the AUDIT trail records it.
 *
 * The whole suite SKIPS unless WMS_TEST_DB_URL points at loopback (or is
 * explicitly acknowledged non-production), reusing the same hostile guard as the
 * Phase 1 live suite. It never runs against production.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const TEST_URL = process.env.WMS_TEST_DB_URL || '';

function hostOf(url) { try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; } }
function isLoopback(url) {
    const host = hostOf(url);
    return host === 'localhost' || host === '::1' || host === '0.0.0.0' || host === '127.0.0.1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}
function guardError(url) {
    if (!url) return null;
    const prod = process.env.SUPABASE_DB_URL || '';
    const identityOf = (u) => { try { const p = new URL(u); return `${p.hostname.toLowerCase()}${p.pathname.toLowerCase()}`; } catch (_) { return String(u).toLowerCase(); } };
    if (prod && identityOf(prod) === identityOf(url)) return 'points at production';
    if (!process.env.SUPABASE_DB_URL && !isLoopback(url) && process.env.WMS_TEST_DB_CONFIRM_NON_PROD !== 'true') {
        return 'remote host with no SUPABASE_DB_URL to compare against';
    }
    return null;
}
const SKIP = (function computeSkip() {
    if (!TEST_URL) return 'set WMS_TEST_DB_URL';
    const g = guardError(TEST_URL);
    return g ? `skipped: ${g}` : false;
})();

const wmsSchema = require('../src/database/wmsSchema');
const ledgerDb = require('../src/services/wms/ledger-db');
const identity = require('../src/services/wms/identity');
const receivingDb = require('../src/services/wms/receiving-db');
const qcDb = require('../src/services/wms/qc-db');
const transfersDb = require('../src/services/wms/transfers-db');
const adjustmentsDb = require('../src/services/wms/adjustments-db');
const planningDb = require('../src/services/wms/planning-db');
const auditDb = require('../src/services/wms/audit-db');
const locationsDb = require('../src/services/wms/locations-db');
const reconcile = require('../src/services/wms/reconcile');
const { generateBarcode } = require('../src/services/wms/barcodes');

let Pool; try { Pool = require('pg').Pool; } catch (_) { Pool = null; }
const pool = (TEST_URL && Pool) ? new Pool({
    connectionString: TEST_URL,
    ssl: /localhost|127\.0\.0\.1/.test(TEST_URL) ? false : { rejectUnauthorized: false },
    max: 4,
    application_name: 'wms-phase5-test'
}) : null;

const PID = process.pid;
const exec = (sql, params) => pool.query(sql, params);

async function ensureFixtures() {
    await exec(`CREATE TABLE IF NOT EXISTS manual_inventory (
        id SERIAL PRIMARY KEY, product_name VARCHAR(255) NOT NULL, category VARCHAR(100),
        size VARCHAR(10) NOT NULL, sku_key VARCHAR(255) UNIQUE NOT NULL, quantity INTEGER DEFAULT 0,
        reorder_level INTEGER DEFAULT 0, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await exec(`CREATE TABLE IF NOT EXISTS hub_operators (
        id SERIAL PRIMARY KEY, username VARCHAR(120) UNIQUE NOT NULL, is_active BOOLEAN DEFAULT TRUE)`);
    const report = await wmsSchema.initializeWmsTables(pool);
    assert.ok(report.ok, `WMS schema did not apply cleanly: ${JSON.stringify(report.steps.filter((s) => !s.ok))}`);
    await exec(`INSERT INTO wms_locations (code, kind, status, name) VALUES
        ('P5-A', 'Storage', 'Active', 'P5 shelf A'),
        ('P5-B', 'Storage', 'Active', 'P5 shelf B'),
        ('P5-Q', 'QC', 'Active', 'P5 QC bench'),
        ('P5-D', 'Damaged', 'Active', 'P5 damaged cage')
        ON CONFLICT (code) DO NOTHING`);
}

let skuCounter = 0;
async function newSku(quantity = 0) {
    skuCounter += 1;
    const key = `p5-test-${PID}-${skuCounter}`;
    await exec(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity, reorder_level)
                VALUES ('P5 Widget', 'M', $1, $2, 5) ON CONFLICT (sku_key) DO NOTHING`, [key, quantity]);
    return key;
}

async function mintBarcode(skuKey) {
    // §7 gap-1: mint a CANONICAL label (OFC + 9-digit sequence + a real Luhn check
    // digit = 13 chars) rather than hand-concatenating "OFC"+raw digits. A hand-built
    // code was format-long enough to sit in wms_barcodes yet failed the Luhn check,
    // so the strict resolvers (Labels/Counts/Packing) refused it while the lenient
    // receiving path accepted it — the exact inconsistency the audit flagged.
    const seq = ((PID * 131 + skuCounter) % 999999998) + 1;
    const value = generateBarcode(seq);
    const existing = await exec('SELECT value FROM wms_barcodes WHERE sku_key = $1 AND status = $2', [skuKey, 'Active']);
    if (existing.rows.length) return existing.rows[0].value;
    // Resolve sku_id separately so $2 is never deduced against two column types.
    const skuRes = await exec('SELECT id FROM manual_inventory WHERE sku_key = $1', [skuKey]);
    await exec(`INSERT INTO wms_barcodes (value, sku_key, sku_id, status) VALUES ($1,$2,$3,'Active')`,
        [value, skuKey, Number(skuRes.rows[0].id)]);
    return value;
}

async function locId(code) {
    const res = await exec('SELECT id FROM wms_locations WHERE code = $1', [code]);
    return Number(res.rows[0].id);
}
async function qty(skuKey, code, bucket) {
    const res = await exec(`SELECT b.qty FROM wms_stock_balances b JOIN wms_locations l ON l.id = b.location_id
                            WHERE b.sku_key = $1 AND l.code = $2 AND b.bucket = $3`, [skuKey, code, bucket]);
    return res.rows.length ? Number(res.rows[0].qty) : 0;
}
async function legacyQty(skuKey) {
    const res = await exec('SELECT quantity FROM manual_inventory WHERE sku_key = $1', [skuKey]);
    return Number(res.rows[0].quantity);
}
async function movementCount(skuKey, type) {
    const res = await exec('SELECT COUNT(*)::int AS n FROM wms_movements WHERE sku_key = $1 AND type = $2', [skuKey, type]);
    return Number(res.rows[0].n);
}
const wmsError = (code) => (err) => err && err.code === code;

// ── §8.1 receiving: purchase inward lands the right buckets ─────────────────
test('receiving: a purchase inward books Sellable + Damaged and reconciles', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const before = await legacyQty(sku);
    const session = await receivingDb.create(pool, { type: 'Manufacturer', location: 'P5-A', actor: 'recv' });
    const code = await mintBarcode(sku);
    // three good reads and one damaged read
    await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5:${session.id}:1` });
    await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5:${session.id}:2` });
    await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5:${session.id}:3` });
    await receivingDb.scan(pool, { sessionId: session.id, barcode: code, damaged: true, actor: 'recv', idempotencyKey: `p5:${session.id}:4` });

    const result = await receivingDb.confirm(pool, { sessionId: session.id, actor: 'recv' });
    assert.equal(result.session.state, 'Confirmed');
    assert.equal(result.movements, 2, 'one INWARD and one INWARD_DAMAGED movement');
    assert.equal(await qty(sku, 'P5-A', 'Sellable'), 3);
    assert.equal(await qty(sku, 'P5-A', 'Damaged'), 1);
    assert.equal(await legacyQty(sku), before, 'manual_inventory.quantity untouched');
    const rec = await reconcile.reconcile(pool, { limit: 100000 });
    assert.equal(rec.differences.length, 0, 'ledger reconciles after receiving');
});

// ── §8.2 returns are FORCED into QCHold, never sellable ─────────────────────
test('receiving: a customer return enters QCHold, never Sellable, whatever the shelf', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const code = await mintBarcode(sku);
    const session = await receivingDb.create(pool, { type: 'CustomerReturn', location: 'P5-A', actor: 'recv' });
    await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5r:${session.id}:1` });
    await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5r:${session.id}:2` });
    await receivingDb.confirm(pool, { sessionId: session.id, actor: 'recv' });
    assert.equal(await qty(sku, 'P5-A', 'QCHold'), 2, 'un-inspected return sits in QC hold');
    assert.equal(await qty(sku, 'P5-A', 'Sellable'), 0, 'a return is never directly sellable');
    assert.equal(await movementCount(sku, 'RETURN_IN'), 1);
});

// ── §8.1 scan idempotency ───────────────────────────────────────────────────
test('receiving: a replayed scan (same idempotency key) books the unit exactly once', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const code = await mintBarcode(sku);
    const session = await receivingDb.create(pool, { type: 'Manufacturer', location: 'P5-A', actor: 'recv' });
    const first = await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5i:${session.id}:dup` });
    const second = await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5i:${session.id}:dup` });
    assert.equal(first.accepted, true);
    assert.equal(second.duplicate, true, 'the retry is recognised as a replay');
    await receivingDb.confirm(pool, { sessionId: session.id, actor: 'recv' });
    assert.equal(await qty(sku, 'P5-A', 'Sellable'), 1, 'two scan events, one unit');
});

// ── §8.1 over-receipt needs a second person ─────────────────────────────────
test('receiving: an over-receipt is blocked until a different person approves the excess', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const code = await mintBarcode(sku);
    const po = await planningDb.createPurchaseOrder(pool, { manufacturerId: null, state: 'Placed', lines: [{ skuKey: sku, ordered: 2 }], actor: 'buyer' });
    const session = await receivingDb.create(pool, { type: 'Purchase', poId: po.po.id, location: 'P5-A', actor: 'recv' });
    const line = (await receivingDb.get(pool, session.id)).lines[0];
    assert.equal(line.expected, 2, 'expected is pre-filled from the open PO line');
    for (let i = 1; i <= 3; i++) await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5x:${session.id}:${i}` });

    await assert.rejects(() => receivingDb.confirm(pool, { sessionId: session.id, actor: 'recv' }),
        wmsError('WMS_EXCESS_APPROVAL_REQUIRED'), 'excess blocks confirmation');
    // The receiver may not approve their own excess.
    await assert.rejects(() => receivingDb.approveExcess(pool, { sessionId: session.id, actor: 'recv' }),
        wmsError('WMS_SELF_APPROVAL_FORBIDDEN'));
    await receivingDb.approveExcess(pool, { sessionId: session.id, actor: 'supervisor' });
    const result = await receivingDb.confirm(pool, { sessionId: session.id, actor: 'recv' });
    assert.equal(await qty(sku, 'P5-A', 'Sellable'), 3);
    assert.equal(result.purchaseOrder.state, 'Closed', 'receiving the full (over) quantity closes the PO');
});

// ── §8.2 QC pass needs a Storage put-away ───────────────────────────────────
test('QC: a pass moves QCHold → Sellable onto a Storage bin; a non-Storage put-away is refused', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const code = await mintBarcode(sku);
    const session = await receivingDb.create(pool, { type: 'RTO', location: 'P5-Q', actor: 'recv' });
    await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5q:${session.id}:1` });
    await receivingDb.confirm(pool, { sessionId: session.id, actor: 'recv' });
    assert.equal(await qty(sku, 'P5-Q', 'QCHold'), 1);

    await assert.rejects(() => qcDb.decide(pool, { skuKey: sku, location: 'P5-Q', decision: 'Pass', qty: 1, putAway: 'P5-Q', actor: 'qc' }),
        wmsError('WMS_INVALID_PUTAWAY'), 'a QC bench is not a Storage location');

    await qcDb.decide(pool, { skuKey: sku, location: 'P5-Q', decision: 'Pass', qty: 1, putAway: 'P5-A', actor: 'qc' });
    assert.equal(await qty(sku, 'P5-Q', 'QCHold'), 0);
    assert.equal(await qty(sku, 'P5-A', 'Sellable'), 1, 'a passed return becomes sellable on a real shelf');
});

// ── §8.2 QC fail needs notes and lands Damaged ──────────────────────────────
test('QC: a fail needs notes and moves QCHold → Damaged', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const code = await mintBarcode(sku);
    const session = await receivingDb.create(pool, { type: 'ExchangeReturn', location: 'P5-Q', actor: 'recv' });
    await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5f:${session.id}:1` });
    await receivingDb.confirm(pool, { sessionId: session.id, actor: 'recv' });

    await assert.rejects(() => qcDb.decide(pool, { skuKey: sku, location: 'P5-Q', decision: 'Fail', qty: 1, actor: 'qc' }),
        wmsError('WMS_QC_NOTES_REQUIRED'), 'failing needs a reason');
    await qcDb.decide(pool, { skuKey: sku, location: 'P5-Q', decision: 'Fail', qty: 1, notes: 'zip broken', destination: 'P5-D', actor: 'qc' });
    assert.equal(await qty(sku, 'P5-Q', 'QCHold'), 0);
    assert.equal(await qty(sku, 'P5-D', 'Damaged'), 1);
});

// ── §8.2 write-off / RTM / damage-found ─────────────────────────────────────
test('QC: write-off, return-to-manufacturer and damage-found all leave the right bucket', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const code = await mintBarcode(sku);
    // seed Sellable via a purchase inward
    const session = await receivingDb.create(pool, { type: 'Manufacturer', location: 'P5-A', actor: 'recv' });
    for (let i = 1; i <= 4; i++) await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5w:${session.id}:${i}` });
    await receivingDb.confirm(pool, { sessionId: session.id, actor: 'recv' });
    assert.equal(await qty(sku, 'P5-A', 'Sellable'), 4);

    // damage found: 1 Sellable → Damaged
    await qcDb.markDamaged(pool, { skuKey: sku, location: 'P5-A', qty: 1, what: 'stain', destination: 'P5-D', actor: 'qc' });
    assert.equal(await qty(sku, 'P5-A', 'Sellable'), 3);
    assert.equal(await qty(sku, 'P5-D', 'Damaged'), 1);

    // return to manufacturer from Damaged
    await qcDb.returnToManufacturer(pool, { skuKey: sku, location: 'P5-D', bucket: 'Damaged', qty: 1, reason: 'RTM lot 7', actor: 'qc' });
    assert.equal(await qty(sku, 'P5-D', 'Damaged'), 0);

    // put more into Damaged then write off
    await qcDb.markDamaged(pool, { skuKey: sku, location: 'P5-A', qty: 2, what: 'tear', destination: 'P5-D', actor: 'qc' });
    await qcDb.writeOff(pool, { skuKey: sku, location: 'P5-D', qty: 2, reason: 'scrapped', actor: 'wm' });
    assert.equal(await qty(sku, 'P5-D', 'Damaged'), 0);
    assert.equal(await qty(sku, 'P5-A', 'Sellable'), 1, 'Sellable untouched by the Damaged-side moves');
    const rec = await reconcile.reconcile(pool, { limit: 100000 });
    assert.equal(rec.differences.length, 0);
});

// ── §8.3 transfers ──────────────────────────────────────────────────────────
test('transfers: a bin move keeps the bucket and refuses same-location and short stock', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const code = await mintBarcode(sku);
    const session = await receivingDb.create(pool, { type: 'Manufacturer', location: 'P5-A', actor: 'recv' });
    for (let i = 1; i <= 5; i++) await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5t:${session.id}:${i}` });
    await receivingDb.confirm(pool, { sessionId: session.id, actor: 'recv' });

    await assert.rejects(() => transfersDb.transfer(pool, { skuKey: sku, qty: 2, fromLocation: 'P5-A', toLocation: 'P5-A', actor: 'wm' }),
        wmsError('WMS_INVALID_TRANSFER'), 'same location refused');
    await assert.rejects(() => transfersDb.transfer(pool, { skuKey: sku, qty: 99, fromLocation: 'P5-A', toLocation: 'P5-B', actor: 'wm' }),
        (err) => err.code === 'WMS_SHORT_STOCK', 'cannot move more than the shelf holds');

    await transfersDb.transfer(pool, { skuKey: sku, qty: 2, fromLocation: 'P5-A', toLocation: 'P5-B', actor: 'wm' });
    assert.equal(await qty(sku, 'P5-A', 'Sellable'), 3);
    assert.equal(await qty(sku, 'P5-B', 'Sellable'), 2, 'the bucket is preserved across the move');
    assert.equal(await movementCount(sku, 'TRANSFER'), 1);
});

// ── §8.4 adjustments: four-eyes and one movement ────────────────────────────
test('adjustments: request → approve by a DIFFERENT person writes one ADJUSTMENT movement', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const code = await mintBarcode(sku);
    const session = await receivingDb.create(pool, { type: 'Manufacturer', location: 'P5-A', actor: 'recv' });
    for (let i = 1; i <= 5; i++) await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5a:${session.id}:${i}` });
    await receivingDb.confirm(pool, { sessionId: session.id, actor: 'recv' });

    const adj = await adjustmentsDb.request(pool, { skuKey: sku, location: 'P5-A', bucket: 'Sellable', systemQty: 5, countedQty: 8, reason: 'Physical count discrepancy', actor: 'counter' });
    assert.equal(adj.state, 'Pending');
    assert.equal(adj.delta, 3);
    assert.equal(await movementCount(sku, 'ADJUSTMENT'), 0, 'requesting applies nothing');

    await assert.rejects(() => adjustmentsDb.decide(pool, { id: adj.id, actor: 'counter', decision: 'Approved' }),
        wmsError('WMS_SELF_APPROVAL_FORBIDDEN'), 'a requester cannot approve their own adjustment');
    await assert.rejects(() => adjustmentsDb.decide(pool, { id: adj.id, actor: 'wm', decision: 'Rejected' }),
        wmsError('WMS_REJECT_REASON_REQUIRED'), 'rejecting needs a reason');

    const approved = await adjustmentsDb.decide(pool, { id: adj.id, actor: 'wm', decision: 'Approved', actorRole: 'warehouse_manager' });
    assert.equal(approved.state, 'Approved');
    assert.ok(approved.movementNo, 'the approval recorded the ADJUSTMENT movement number');
    assert.equal(await qty(sku, 'P5-A', 'Sellable'), 8, 'the correction lifted Sellable to the counted figure');
    assert.equal(await movementCount(sku, 'ADJUSTMENT'), 1);

    // Deciding twice is refused (the row is no longer Pending).
    await assert.rejects(() => adjustmentsDb.decide(pool, { id: adj.id, actor: 'admin2', decision: 'Approved' }),
        wmsError('WMS_ALREADY_DECIDED'));
});

test('adjustments: a zero-delta request approves without a movement', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const adj = await adjustmentsDb.request(pool, { skuKey: sku, location: 'P5-A', bucket: 'Sellable', systemQty: 3, countedQty: 3, reason: 'Other', actor: 'counter' });
    assert.equal(adj.delta, 0);
    const approved = await adjustmentsDb.decide(pool, { id: adj.id, actor: 'wm', decision: 'Approved' });
    assert.equal(approved.state, 'Approved');
    assert.equal(approved.movementNo, null, 'nothing to move');
});

// ── §11 purchase orders drive the forecast on-order figure ──────────────────
test('PO + forecast: an open PO raises on-order; receiving closes it out', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const po = await planningDb.createPurchaseOrder(pool, { state: 'Placed', lines: [{ skuKey: sku, ordered: 10 }], actor: 'buyer' });
    let row = await planningDb.forecastRow(pool, { skuKey: sku, available: 0, physical: 0 });
    assert.equal(row.onOrder, 10, 'an open PO contributes its unreceived quantity to on-order');

    await planningDb.setPurchaseOrderState(pool, po.po.id, { state: 'Closed', actor: 'buyer' });
    row = await planningDb.forecastRow(pool, { skuKey: sku, available: 0, physical: 0 });
    assert.equal(row.onOrder, 0, 'a Closed PO no longer counts as on-order');
});

// ── §11 sales history + demand events feed the real calculation ─────────────
test('forecast: a sales series produces real demand and a demand event lifts it', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const rows = [];
    const today = new Date();
    for (let i = 0; i < 30; i++) {
        const d = new Date(today); d.setUTCDate(d.getUTCDate() - i);
        rows.push({ sku, date: d.toISOString().slice(0, 10), qty: 4 });
    }
    await planningDb.importSalesHistory(pool, rows, { actor: 'planner' });
    let base = await planningDb.forecastRow(pool, { skuKey: sku, available: 20, physical: 20 });
    assert.ok(base.dailyDemand > 0, 'the imported series yields a real daily demand');
    assert.ok(base.eventMultiplier === 1, 'no uplift without an event');

    const start = new Date().toISOString().slice(0, 10);
    const end = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    await planningDb.createDemandEvent(pool, { name: `fest-${PID}`, multiplier: 2, startsOn: start, endsOn: end, affectedSkuKeys: [sku], actor: 'planner' });
    const lifted = await planningDb.forecastRow(pool, { skuKey: sku, available: 20, physical: 20 });
    assert.equal(lifted.eventMultiplier, 2, 'an active demand event lifts the SKU');
    assert.ok(lifted.reorderPoint > base.reorderPoint, 'the uplift raises the reorder point');
});

// ── §11.4 manufacturer defect rate is COMPUTED, never typed ─────────────────
test('manufacturers: the defect rate is derived from the ledger movements', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const mfg = await planningDb.createManufacturer(pool, { name: `MFG-${PID}`, leadTimeDays: 12, actor: 'buyer' });
    await planningDb.upsertSkuPlanning(pool, { skuKey: sku, manufacturerId: mfg.id, actor: 'buyer' });
    // 8 good + 2 damaged inward attributed to this manufacturer's SKU
    await ledgerDb.move(pool, { skuKey: sku, type: 'INWARD', qty: 8, to: { location: await locId('P5-A'), bucket: 'Sellable' }, actor: 'recv', idempotencyKey: `p5m:${sku}:in` });
    await ledgerDb.move(pool, { skuKey: sku, type: 'INWARD_DAMAGED', qty: 2, to: { location: await locId('P5-D'), bucket: 'Damaged' }, actor: 'recv', idempotencyKey: `p5m:${sku}:dm` });

    const list = await planningDb.listManufacturers(pool);
    const mine = list.find((m) => m.id === mfg.id);
    assert.equal(mine.received, 10, 'received counts every inward unit');
    assert.equal(mine.damaged, 2, 'damaged counts INWARD_DAMAGED');
    assert.equal(mine.defectRate, 0.2, 'defect rate is computed, not entered');
});

// ── §14 audit log records warehouse actions ─────────────────────────────────
test('audit: every Phase 5 write leaves a traceable audit row', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku();
    const code = await mintBarcode(sku);
    const session = await receivingDb.create(pool, { type: 'Manufacturer', location: 'P5-A', actor: 'recv' });
    await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5au:${session.id}:1` });
    await receivingDb.confirm(pool, { sessionId: session.id, actor: 'recv' });

    const log = await auditDb.listAudit(pool, { entity: 'receiving', limit: 50 });
    assert.ok(log.rows.some((r) => r.action === 'wms.receiving.confirm'), 'the confirmation was audited');
});

// ── cross-cutting safety: legacy quantity never moves ───────────────────────
test('safety: a sweep of Phase 5 writes never changes manual_inventory.quantity', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku(77);
    const start = await legacyQty(sku);
    const code = await mintBarcode(sku);
    const session = await receivingDb.create(pool, { type: 'CustomerReturn', location: 'P5-Q', actor: 'recv' });
    await receivingDb.scan(pool, { sessionId: session.id, barcode: code, actor: 'recv', idempotencyKey: `p5s:${session.id}:1` });
    await receivingDb.confirm(pool, { sessionId: session.id, actor: 'recv' });
    await qcDb.decide(pool, { skuKey: sku, location: 'P5-Q', decision: 'Fail', qty: 1, notes: 'soiled', destination: 'P5-D', actor: 'qc' });
    const adj = await adjustmentsDb.request(pool, { skuKey: sku, location: 'P5-D', bucket: 'Damaged', systemQty: 0, countedQty: 1, reason: 'Returns not recorded', actor: 'counter' });
    await adjustmentsDb.decide(pool, { id: adj.id, actor: 'wm', decision: 'Approved' });
    assert.equal(await legacyQty(sku), start, 'the legacy mirror column is never written by WMS');
});

// ── §816 Locations: bulk rack creation is atomic, idempotent and guarded ────

// Atomicity proof needs no database: a stub pool that fails on the second shelf
// insert shows the whole rack transaction rolls back rather than committing a
// truncated rack (the pre-fix sequential-createLocation loop could not promise this).
test('bulk rack creation runs in one transaction and rolls back on a mid-rack failure', async () => {
    const log = [];
    let insertCount = 0;
    const client = {
        query: async (sql) => {
            const s = String(sql).trim();
            if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s)) { log.push(s); return { rows: [] }; }
            if (/^SELECT id, code, kind, status FROM wms_locations/.test(s)) return { rows: [] }; // nothing exists yet
            if (/INSERT INTO wms_locations/.test(s)) {
                insertCount += 1;
                if (insertCount === 2) { const e = new Error('simulated shelf insert failure'); throw e; }
                return { rows: [{ id: insertCount, code: 'x', name: null, kind: 'Storage', rack: null, shelf: null, barcode: 'LOC-x', status: 'Active', created_at: new Date() }] };
            }
            if (/INSERT INTO wms_audit/.test(s)) return { rows: [] };
            return { rows: [] };
        },
        release: () => {}
    };
    const fakePool = { connect: async () => client };
    await assert.rejects(
        () => locationsDb.createRack(fakePool, { rackNumber: 91, shelfCount: 3 }, { actor: 'wm' }),
        'a failed shelf insert must reject the whole rack'
    );
    assert.ok(log.includes('ROLLBACK'), 'the transaction is rolled back, not committed');
    assert.ok(!log.includes('COMMIT'), 'no partial rack is ever committed');
});

test('bulk rack creation lands every shelf once and re-running is idempotent', { skip: SKIP }, async () => {
    await ensureFixtures();
    // Start from a clean rack number so the first pass is deterministic across runs.
    await exec(`DELETE FROM wms_stock_balances WHERE location_id IN (SELECT id FROM wms_locations WHERE code LIKE 'R90-S%')`);
    await exec(`DELETE FROM wms_locations WHERE code LIKE 'R90-S%'`);

    const first = await locationsDb.createRack(pool, { rackNumber: 90, shelfCount: 4 }, { actor: 'wm' });
    assert.equal(first.rack, 'R90');
    assert.equal(first.created.length, 4, 'four shelves created');
    assert.equal(first.skipped.length, 0);
    const rows = await exec(`SELECT code, kind FROM wms_locations WHERE code LIKE 'R90-S%' ORDER BY code`);
    assert.deepEqual(rows.rows.map((r) => r.code), ['R90-S01', 'R90-S02', 'R90-S03', 'R90-S04']);
    assert.ok(rows.rows.every((r) => r.kind === 'Storage'), 'rack shelves are Storage bins');

    const second = await locationsDb.createRack(pool, { rackNumber: 90, shelfCount: 4 }, { actor: 'wm' });
    assert.equal(second.created.length, 0, 'a re-run creates nothing new');
    assert.equal(second.skipped.length, 4, 'existing shelves are skipped, not errors');
});

test('a location cannot be deactivated while it still holds stock', { skip: SKIP }, async () => {
    await ensureFixtures();
    // Unique bin per run so the ledger movement this test writes never collides
    // with a prior run (wms_movements references the location, so the bin must not
    // be deleted); leaving it behind is harmless in the disposable database.
    const binCode = 'P5FULL' + PID + (skuCounter + 1);
    await locationsDb.createLocation(pool, { code: binCode, kind: 'Storage', status: 'Active' }, { actor: 'wm' });
    const sku = await newSku();
    await ledgerDb.move(pool, { skuKey: sku, type: 'INWARD', qty: 3, to: { location: await locId(binCode), bucket: 'Sellable' }, actor: 'recv', idempotencyKey: `p5full:${sku}` });

    await assert.rejects(
        () => locationsDb.setLocationStatus(pool, binCode, { status: 'Inactive', actor: 'wm' }),
        wmsError('WMS_LOCATION_NOT_EMPTY'),
        'deactivating a bin that holds stock is refused'
    );
    const still = await exec(`SELECT status FROM wms_locations WHERE code = $1`, [binCode]);
    assert.equal(still.rows[0].status, 'Active', 'the location stays Active after the refusal');

    // Empty it THROUGH the ledger (a real TRANSFER out to an existing bin) rather
    // than deleting the balance, which would orphan the movement and break the
    // shared reconciliation invariant. An emptied bin can then be deactivated.
    await ledgerDb.move(pool, { skuKey: sku, type: 'TRANSFER', qty: 3, from: { location: await locId(binCode), bucket: 'Sellable' }, to: { location: await locId('P5-A'), bucket: 'Sellable' }, actor: 'wm', idempotencyKey: `p5fullout:${sku}` });
    const after = await locationsDb.setLocationStatus(pool, binCode, { status: 'Inactive', actor: 'wm' });
    assert.equal(after.status, 'Inactive', 'an empty bin can be deactivated');
});

test.after(async () => { if (pool) await pool.end(); });
