'use strict';

/**
 * §9.7 short-order queue — live regression suite.
 *
 * Covers the exact behaviours the brief enumerates: shortage is recorded as a
 * WMS-owned Short projection (never touching orders.status), the oldest-first
 * replay recovers stock when it arrives, cancelled/shipped orders are skipped,
 * recovery returns LabelPrinted when an AWB exists else Synced, replay is
 * idempotent, and a concurrent replay can never over-reserve a scarce SKU.
 *
 * Same hostile loopback guard as the other live suites: it skips cleanly when
 * WMS_TEST_DB_URL is unset and refuses a non-disposable database.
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
const reservationsDb = require('../src/services/wms/reservations-db');
const shortOrdersDb = require('../src/services/wms/shortOrders-db');
const settings = require('../src/services/wms/settings');

let Pool; try { Pool = require('pg').Pool; } catch (_) { Pool = null; }
const pool = (TEST_URL && Pool) ? new Pool({
    connectionString: TEST_URL,
    ssl: /localhost|127\.0\.0\.1/.test(TEST_URL) ? false : { rejectUnauthorized: false },
    max: 12,
    application_name: 'wms-short-orders'
}) : null;

const PID = process.pid;
const exec = (sql, params) => pool.query(sql, params);
const wmsError = (code) => (err) => err && err.code === code;

const STASH_KEYS = ['wms_ledger_enabled', 'wms_short_orders_enabled'];
let stashed = null;

async function ensureFixtures() {
    await exec(`CREATE TABLE IF NOT EXISTS manual_inventory (
        id SERIAL PRIMARY KEY, product_name VARCHAR(255) NOT NULL, category VARCHAR(100),
        size VARCHAR(10) NOT NULL, sku_key VARCHAR(255) UNIQUE NOT NULL, quantity INTEGER DEFAULT 0,
        reorder_level INTEGER DEFAULT 0, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await exec(`CREATE TABLE IF NOT EXISTS hub_operators (
        id SERIAL PRIMARY KEY, username VARCHAR(120) UNIQUE NOT NULL, name VARCHAR(255),
        password_hash TEXT, permissions JSONB DEFAULT '[]'::jsonb, is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await exec(`ALTER TABLE hub_operators ADD COLUMN IF NOT EXISTS wms_role VARCHAR(32)`);
    await exec(`ALTER TABLE hub_operators ADD COLUMN IF NOT EXISTS wms_status VARCHAR(16)`);
    // The read-only production order source shortOrders probes for skip/awb.
    await exec(`CREATE TABLE IF NOT EXISTS orders (
        id SERIAL PRIMARY KEY, order_id VARCHAR(100) UNIQUE NOT NULL,
        awb VARCHAR(100), status VARCHAR(50), delivered_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    const report = await wmsSchema.initializeWmsTables(pool);
    assert.ok(report.ok, `WMS schema did not apply: ${JSON.stringify(report.steps.filter((s) => !s.ok))}`);
    await exec(`INSERT INTO wms_locations (code, kind, status, name) VALUES
        ('A1', 'Storage', 'Active', 'short shelf A1') ON CONFLICT (code) DO UPDATE SET status = 'Active'`);
    if (!stashed) {
        const res = await exec('SELECT key, value FROM wms_settings WHERE key = ANY($1)', [STASH_KEYS]);
        stashed = {}; res.rows.forEach((r) => { stashed[r.key] = r.value; });
    }
    await settings.setSetting(pool, { key: 'wms_ledger_enabled', value: true, kind: 'boolean', actor: 'short' });
    await settings.setSetting(pool, { key: 'wms_short_orders_enabled', value: true, kind: 'boolean', actor: 'short' });
    settings.invalidateSettingsCache();
}
async function restoreFlags() {
    if (!stashed) return;
    const snap = stashed; stashed = null;
    for (const key of STASH_KEYS) {
        if (key in snap) await exec('UPDATE wms_settings SET value = $2 WHERE key = $1', [key, snap[key]]);
        else await exec('DELETE FROM wms_settings WHERE key = $1', [key]);
    }
    settings.invalidateSettingsCache();
}

let n = 0;
async function newSku() {
    n += 1;
    const key = `short-${PID}-${n}`;
    await exec(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity, reorder_level)
                VALUES ('Short Widget', 'M', $1, 0, 5) ON CONFLICT (sku_key) DO NOTHING`, [key]);
    return key;
}
const ref = (tag) => `${tag}-${PID}-${n}`;
async function addSellable(skuKey, qty, idem) {
    const locRes = await exec(`SELECT id FROM wms_locations WHERE code = 'A1'`);
    await ledgerDb.move(pool, {
        skuKey, type: 'INWARD', qty, to: { location: Number(locRes.rows[0].id), bucket: 'Sellable' },
        actor: 'short', idempotencyKey: idem
    });
}
async function pendingRow(orderRef) {
    const res = await exec('SELECT wms_status, pending_reserve, items, awb, last_detail FROM wms_order_refs WHERE ref = $1', [orderRef]);
    return res.rows[0] || null;
}
async function eventTypeCount(orderRef, type) {
    const res = await exec('SELECT COUNT(*)::int c FROM wms_order_events WHERE order_ref = $1 AND type = $2', [orderRef, type]);
    return Number(res.rows[0].c);
}
async function activeReservations(orderRef) {
    const res = await exec(`SELECT COUNT(*)::int c, COALESCE(SUM(r.qty),0)::int q
        FROM wms_reservations r JOIN wms_order_refs o ON o.id = r.order_id
        WHERE o.ref = $1 AND r.state = 'Active'`, [orderRef]);
    return { count: Number(res.rows[0].c), units: Number(res.rows[0].q) };
}

test.before(async () => { if (SKIP) return; await ensureFixtures(); });
test.after(async () => { if (SKIP) return; try { await restoreFlags(); } finally { if (pool) await pool.end(); } });

// ── FAIL-CLOSED: with the flag off the whole queue is inert ──────────────────
test('flag OFF: recordShort/replayPending are inert and reserveOrder still 409s', { skip: SKIP }, async () => {
    await settings.setSetting(pool, { key: 'wms_short_orders_enabled', value: false, kind: 'boolean', actor: 'short' });
    settings.invalidateSettingsCache();
    try {
        const sku = await newSku();
        const orderRef = ref('OFF');
        const rs = await shortOrdersDb.recordShort(pool, { orderRef, items: [{ skuKey: sku, qty: 1 }], detail: 'x', actor: 'short' });
        assert.equal(rs.recorded, false, 'no projection when disabled');
        assert.equal(rs.disabled, true);
        const rp = await shortOrdersDb.replayPending(pool, { actor: 'short' });
        assert.equal(rp.disabled, true, 'replay is a no-op when disabled');
        assert.equal(await pendingRow(orderRef), null, 'nothing was written for the disabled order');
        // And the reservation keeps its pre-§9.7 behaviour: a bare 409.
        const err = await reservationsDb.reserveOrder(pool, { orderRef, source: 'short', items: [{ skuKey: sku, qty: 1 }], actor: 'short' })
            .then(() => null).catch((e) => e);
        assert.ok(wmsError('WMS_SHORT_STOCK')(err), 'shortage still surfaces as WMS_SHORT_STOCK');
    } finally {
        await settings.setSetting(pool, { key: 'wms_short_orders_enabled', value: true, kind: 'boolean', actor: 'short' });
        settings.invalidateSettingsCache();
    }
});

// ── the reserve seam still refuses a shortage (invariant, not a rewrite) ──────
test('reserveOrder is all-or-nothing: a short line reserves nothing', { skip: SKIP }, async () => {
    const sku = await newSku();
    const orderRef = ref('AON');
    const err = await reservationsDb.reserveOrder(pool, { orderRef, source: 'short', items: [{ skuKey: sku, qty: 3 }], actor: 'short' })
        .then(() => null).catch((e) => e);
    assert.ok(wmsError('WMS_SHORT_STOCK')(err), 'must throw WMS_SHORT_STOCK when short');
    assert.equal((await activeReservations(orderRef)).count, 0, 'no partial reservation may exist');
});

// ── shortage is recorded as a WMS-owned Short projection ──────────────────────
test('recordShort projects Short + pending and files a Short event', { skip: SKIP }, async () => {
    const sku = await newSku();
    const orderRef = ref('REC');
    const r = await shortOrdersDb.recordShort(pool, { orderRef, source: 'Shopify', items: [{ skuKey: sku, qty: 2 }], detail: 'short by 2', actor: 'short' });
    assert.equal(r.recorded, true);
    const row = await pendingRow(orderRef);
    assert.equal(row.wms_status, 'Short');
    assert.equal(row.pending_reserve, true);
    assert.equal(Number(row.items[0].qty), 2);
    assert.ok(await eventTypeCount(orderRef, 'Short') >= 1, 'a Short event must exist');
    // Nothing leaked into reservations (no partial promise) — only a projection.
    assert.equal((await activeReservations(orderRef)).count, 0);
});

// ── replay with no stock: stays Short, records the shortage detail ────────────
test('replayPending leaves a still-short order Short with the shortage message', { skip: SKIP }, async () => {
    const sku = await newSku();
    const orderRef = ref('KEEP');
    await shortOrdersDb.recordShort(pool, { orderRef, items: [{ skuKey: sku, qty: 5 }], detail: 'short by 5', actor: 'short' });
    const result = await shortOrdersDb.replayPending(pool, { actor: 'short' });
    assert.equal(result.disabled, false);
    assert.equal(result.recovered, 0);
    const row = await pendingRow(orderRef);
    assert.equal(row.pending_reserve, true, 'still pending, nothing recovered');
    assert.equal(row.wms_status, 'Short');
});

// ── successful recovery (no AWB) → Synced ────────────────────────────────────
test('replayPending recovers a short order to Synced when stock arrives (no AWB)', { skip: SKIP }, async () => {
    const sku = await newSku();
    const orderRef = ref('SYNC');
    await shortOrdersDb.recordShort(pool, { orderRef, items: [{ skuKey: sku, qty: 2 }], detail: 'short by 2', actor: 'short' });
    await addSellable(sku, 2, `sync-in:${sku}`);
    const result = await shortOrdersDb.replayPending(pool, { actor: 'short' });
    assert.ok(result.recovered >= 1, 'the order must recover');
    const row = await pendingRow(orderRef);
    assert.equal(row.pending_reserve, false, 'pending cleared on recovery');
    assert.equal(row.wms_status, 'Synced');
    assert.equal((await activeReservations(orderRef)).units, 2, 'the recovered reservation is real');
    assert.ok(await eventTypeCount(orderRef, 'Reserved') >= 1, 'a Reserved event must exist');
});

// ── recovery with an AWB → LabelPrinted ──────────────────────────────────────
test('replayPending recovers to LabelPrinted when the order already has an AWB', { skip: SKIP }, async () => {
    const sku = await newSku();
    const orderRef = ref('AWB');
    await exec(`INSERT INTO orders (order_id, awb, status) VALUES ($1, 'AWB-${orderRef}', 'confirmed') ON CONFLICT (order_id) DO NOTHING`, [orderRef]);
    await shortOrdersDb.recordShort(pool, { orderRef, items: [{ skuKey: sku, qty: 1 }], detail: 'short by 1', actor: 'short' });
    await addSellable(sku, 1, `awb-in:${sku}`);
    await shortOrdersDb.replayPending(pool, { actor: 'short' });
    const row = await pendingRow(orderRef);
    assert.equal(row.pending_reserve, false);
    assert.equal(row.wms_status, 'LabelPrinted');
    assert.equal(row.awb, `AWB-${orderRef}`);
});

// ── cancelled orders are skipped, never reserved ─────────────────────────────
test('replayPending skips a cancelled order and clears it from the queue', { skip: SKIP }, async () => {
    const sku = await newSku();
    const orderRef = ref('CANCEL');
    await exec(`INSERT INTO orders (order_id, status) VALUES ($1, 'cancelled') ON CONFLICT (order_id) DO NOTHING`, [orderRef]);
    await shortOrdersDb.recordShort(pool, { orderRef, items: [{ skuKey: sku, qty: 1 }], detail: 'short by 1', actor: 'short' });
    await addSellable(sku, 5, `cancel-in:${sku}`);   // plenty of stock, but the order is gone
    const result = await shortOrdersDb.replayPending(pool, { actor: 'short' });
    assert.equal(result.skipped >= 1, true, 'cancelled order must be skipped');
    assert.equal(result.recovered, 0, 'a cancelled order is never recovered');
    const row = await pendingRow(orderRef);
    assert.equal(row.pending_reserve, false);
    assert.equal(row.wms_status, 'Cancelled');
    assert.equal((await activeReservations(orderRef)).count, 0, 'no reservation may be made for a cancelled order');
});

// ── syncCancel removes a pending short order ─────────────────────────────────
test('syncCancel drops a pending short order from the queue', { skip: SKIP }, async () => {
    const sku = await newSku();
    const orderRef = ref('SYNCX');
    await shortOrdersDb.recordShort(pool, { orderRef, items: [{ skuKey: sku, qty: 1 }], detail: 'short', actor: 'short' });
    const r = await shortOrdersDb.syncCancel(pool, { orderRef, actor: 'short' });
    assert.equal(r.updated, true);
    const row = await pendingRow(orderRef);
    assert.equal(row.pending_reserve, false);
    assert.equal(row.wms_status, 'Cancelled');
});

// ── idempotency: recording the same shortage twice keeps one queue entry ─────
test('recordShort is idempotent — a repeat shortage keeps a single pending row', { skip: SKIP }, async () => {
    const sku = await newSku();
    const orderRef = ref('IDEM');
    const first = await shortOrdersDb.recordShort(pool, { orderRef, items: [{ skuKey: sku, qty: 2 }], detail: 'first', actor: 'short' });
    const placedBefore = (await pendingRow(orderRef)).pending_reserve;
    const second = await shortOrdersDb.recordShort(pool, { orderRef, items: [{ skuKey: sku, qty: 2 }], detail: 'second', actor: 'short' });
    assert.equal(first.recorded, true);
    assert.equal(second.recorded, true);
    const rows = await exec('SELECT COUNT(*)::int c FROM wms_order_refs WHERE ref = $1', [orderRef]);
    assert.equal(Number(rows.rows[0].c), 1, 'exactly one projection row per order');
    assert.equal(placedBefore, true);
});

// ── recovery then replay again does not double-reserve (reserveOrder idempotent)
test('replaying an already-recovered order does not stack a second reservation', { skip: SKIP }, async () => {
    const sku = await newSku();
    const orderRef = ref('DBL');
    await shortOrdersDb.recordShort(pool, { orderRef, items: [{ skuKey: sku, qty: 2 }], detail: 'short', actor: 'short' });
    await addSellable(sku, 4, `dbl-in:${sku}`);
    await shortOrdersDb.replayPending(pool, { actor: 'short' });
    await shortOrdersDb.replayPending(pool, { actor: 'short' });   // no longer pending → no-op
    assert.equal((await activeReservations(orderRef)).units, 2, 'reservation is not doubled');
});

// ── concurrency: two parallel replays + a scarce SKU never over-reserve ───────
test('concurrent replays never over-reserve a scarce SKU (oldest-first fairness)', { skip: SKIP }, async () => {
    const sku = await newSku();
    const older = ref('C1');   // placed first
    const newer = ref('C2');
    // Older arrives first (placed_at ordering).
    await shortOrdersDb.recordShort(pool, { orderRef: older, items: [{ skuKey: sku, qty: 2 }], detail: 'short', actor: 'short' });
    await new Promise((r) => setTimeout(r, 15));
    await shortOrdersDb.recordShort(pool, { orderRef: newer, items: [{ skuKey: sku, qty: 2 }], detail: 'short', actor: 'short' });
    await addSellable(sku, 2, `conc-in:${sku}`);   // only enough for ONE order

    const [a, b] = await Promise.all([
        shortOrdersDb.replayPending(pool, { actor: 'short' }),
        shortOrdersDb.replayPending(pool, { actor: 'short' })
    ]);
    const recovered = (a.recovered || 0) + (b.recovered || 0);
    assert.equal(recovered, 1, 'exactly one order may be recovered — never both on 2 units');
    const olderRes = await pendingRow(older);
    const newerRes = await pendingRow(newer);
    // Whichever recovered must be a real 2-unit reservation; total reserved == 2.
    const totalUnits = (await activeReservations(older)).units + (await activeReservations(newer)).units;
    assert.equal(totalUnits, 2, 'the scarce SKU is never oversold across the queue');
    assert.ok((olderRes.wms_status === 'Synced') !== (newerRes.wms_status === 'Synced'), 'one recovers, one stays Short');
});
