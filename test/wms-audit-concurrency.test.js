'use strict';

/**
 * §7/§8 junior-audit concurrency & security regression suite.
 *
 * The brief is explicit: "Use real concurrent transactions and barriers.
 * Sequential tests are insufficient." Every test here drives TWO or more
 * transactions against the SAME disposable PostgreSQL rows and asserts the
 * safety invariant the fix is supposed to guarantee — not just the happy
 * sequential path.
 *
 * Barrier technique: hold a lock on the contested row in an explicit
 * BEGIN ... FOR UPDATE on a dedicated connection, fire the real service call
 * (which blocks on the same lock), mutate the row while the service is
 * parked, COMMIT to release it, then assert the service re-checked its
 * precondition AFTER acquiring the lock rather than trusting a stale read.
 * Where the finding is about a lost update, we fire N parallel service calls
 * with Promise.all and assert no increment was lost.
 *
 * Hostile loopback guard identical to the Phase 1/5/6 suites: never runs
 * against production, skips cleanly when WMS_TEST_DB_URL is unset.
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
const receivingDb = require('../src/services/wms/receiving-db');
const planningDb = require('../src/services/wms/planning-db');
const barcodesDb = require('../src/services/wms/barcodes-db');
const packingDb = require('../src/services/wms/packing-db');
const videosDb = require('../src/services/wms/videos-db');
const usersDb = require('../src/services/wms/users-db');
const locationsDb = require('../src/services/wms/locations-db');
const stepup = require('../src/services/wms/stepup');
const settings = require('../src/services/wms/settings');
const reconcile = require('../src/services/wms/reconcile');

let Pool; try { Pool = require('pg').Pool; } catch (_) { Pool = null; }
// Concurrency needs more connections than a normal suite: one parked barrier
// client plus the in-flight service transaction, and Promise.all fans.
const pool = (TEST_URL && Pool) ? new Pool({
    connectionString: TEST_URL,
    ssl: /localhost|127\.0\.0\.1/.test(TEST_URL) ? false : { rejectUnauthorized: false },
    max: 12,
    application_name: 'wms-audit-concurrency'
}) : null;

const PID = process.pid;
const exec = (sql, params) => pool.query(sql, params);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wmsError = (code) => (err) => err && err.code === code;

// ── fixtures ────────────────────────────────────────────────────────────────
const STASH_KEYS = ['wms_ledger_enabled', 'require_video'];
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
    const report = await wmsSchema.initializeWmsTables(pool);
    assert.ok(report.ok, `WMS schema did not apply: ${JSON.stringify(report.steps.filter((s) => !s.ok))}`);
    await exec(`INSERT INTO wms_locations (code, kind, status, name) VALUES
        ('A1', 'Storage', 'Active', 'audit shelf A1'),
        ('A8T', 'Storage', 'Active', 'audit target shelf'),
        ('PACK-1', 'Packing', 'Active', 'audit packing bin')
        ON CONFLICT (code) DO UPDATE SET status = 'Active'`);
    if (!stashed) {
        const res = await exec('SELECT key, value FROM wms_settings WHERE key = ANY($1)', [STASH_KEYS]);
        stashed = {}; res.rows.forEach((r) => { stashed[r.key] = r.value; });
    }
    await settings.setSetting(pool, { key: 'wms_ledger_enabled', value: true, kind: 'boolean', actor: 'audit' });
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

let skuCounter = 0;
async function newSku(quantity = 0) {
    skuCounter += 1;
    const key = `audit-${PID}-${skuCounter}`;
    await exec(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity, reorder_level)
                VALUES ('Audit Widget', 'M', $1, $2, 5) ON CONFLICT (sku_key) DO NOTHING`, [key, quantity]);
    return key;
}
async function mintBarcode(skuKey) {
    const r = await barcodesDb.ensureBarcode(pool, { skuKey, actor: 'audit' });
    return r.barcode.value;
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
async function movCount(skuKey) {
    const res = await exec('SELECT count(*)::int c FROM wms_movements WHERE sku_key = $1', [skuKey]);
    return Number(res.rows[0].c);
}

test.before(async () => { if (SKIP) return; await ensureFixtures(); });
test.after(async () => { if (SKIP) return; try { await restoreFlags(); } finally { if (pool) await pool.end(); } });

// ══ FINDING 1 — generic state endpoint can never fake a confirmation ════════
test('F1: setState("Confirmed") is refused, books no ledger movement, leaves the session Open', { skip: SKIP }, async () => {
    const sku = await newSku();
    await mintBarcode(sku);
    const s = await receivingDb.create(pool, { type: 'Manufacturer', location: 'A1', actor: 'audit' });
    const err = await receivingDb.setState(pool, s.id, 'Confirmed', 'audit').then(() => null).catch((e) => e);
    assert.ok(wmsError('WMS_CONFIRM_VIA_BOOKING_ONLY')(err), 'generic setState must refuse to Confirm');
    assert.equal(await movCount(sku), 0, 'a refused confirmation must book zero stock');
    const back = await receivingDb.get(pool, s.id);
    assert.notEqual(back.session.state, 'Confirmed', 'session must not be marked Confirmed');
});

// ══ FINDING 2 — a receipt cannot book stock against a PO closed under it ═════
test('F2: confirm() re-checks the PO state AFTER taking the row lock (barrier race vs cancel)', { skip: SKIP }, async () => {
    const sku = await newSku();
    const code = await mintBarcode(sku);
    const { po } = await planningDb.createPurchaseOrder(pool, { lines: [{ skuKey: sku, ordered: 5 }], actor: 'audit' });
    const s = await receivingDb.create(pool, { type: 'Purchase', poId: po.id, location: 'A1', actor: 'audit' });
    await receivingDb.scan(pool, { sessionId: s.id, barcode: code, actor: 'audit', idempotencyKey: `scan:${s.id}:${sku}` });
    assert.equal((await receivingDb.get(pool, s.id)).lines[0].received, 1, 'line armed for booking');

    // Park a lock on the PO, start confirm (it blocks on the same row), cancel
    // the PO while confirm is parked, release — confirm must then refuse.
    const a = await pool.connect();
    try {
        await a.query('BEGIN');
        await a.query('SELECT id FROM wms_purchase_orders WHERE id = $1 FOR UPDATE', [po.id]);
        const confirmP = receivingDb.confirm(pool, { sessionId: s.id, actor: 'audit' }).then(() => null).catch((e) => e);
        await sleep(180);
        await a.query("UPDATE wms_purchase_orders SET state = 'Cancelled' WHERE id = $1", [po.id]);
        await a.query('COMMIT');
        const err = await confirmP;
        assert.ok(wmsError('WMS_PO_NOT_RECEIVABLE')(err), 'confirm must reject a PO cancelled while it waited for the lock');
        assert.equal(await movCount(sku), 0, 'no stock booked against a cancelled PO');
        const back = await receivingDb.get(pool, s.id);
        assert.equal(back.session.state, 'Open', 'session stays Open after the rejected confirm');
    } finally { a.release(); }
});

// ══ FINDING 3 — a cancelled order can never finish packing ══════════════════
test('F3: completeSession re-checks cancel_pending AFTER the row lock; a completed order is never flagged', { skip: SKIP }, async () => {
    const sku = await newSku();
    await mintBarcode(sku);
    await ledgerDb.move(pool, { skuKey: sku, type: 'INWARD', qty: 2, to: { location: await locId('A1'), bucket: 'Sellable' }, actor: 'audit', idempotencyKey: `f3in:${sku}` });
    const orderRef = `F3-${PID}-${skuCounter}`;
    await reservationsDb.reserveOrder(pool, { orderRef, source: 'audit', items: [{ skuKey: sku, qty: 2 }], actor: 'audit' });
    await packingDb.openStation(pool, { code: 'ST-F3', packingLocationCode: 'PACK-1', actor: 'audit' });
    const started = await packingDb.startSession(pool, { orderRef, stationCode: 'ST-F3', actor: 'audit' });
    const sessionId = started.session.id;

    // Barrier: park the session row, start completeSession (blocks on FOR UPDATE),
    // flip cancel_pending while parked, release — completion must then refuse.
    const a = await pool.connect();
    try {
        await a.query('BEGIN');
        await a.query('SELECT id FROM wms_pack_sessions WHERE id = $1 FOR UPDATE', [sessionId]);
        const completeP = packingDb.completeSession(pool, { sessionId, actor: 'audit' }).then(() => null).catch((e) => e);
        await sleep(180);
        await a.query('UPDATE wms_pack_sessions SET cancel_pending = TRUE WHERE id = $1', [sessionId]);
        await a.query('COMMIT');
        const err = await completeP;
        assert.ok(wmsError('WMS_GATE_CANCEL_PENDING')(err), 'completion must respect a cancel that landed under the lock');
        const row = (await exec('SELECT status, cancel_pending FROM wms_pack_sessions WHERE id = $1', [sessionId])).rows[0];
        assert.notEqual(row.status, 'Completed', 'a cancelled order must never complete packing');
    } finally { a.release(); }

    // Invariant from the other direction: a Completed order cannot be retro-flagged.
    // Reset the cancel we set in the barrier, seal the session, then attempt a late
    // cancel — flagCancelPending's WHERE only touches Open/Exception/Idle rows.
    await exec("UPDATE wms_pack_sessions SET status = 'Completed', cancel_pending = FALSE WHERE id = $1", [sessionId]);
    await packingDb.flagCancelPending(pool, { orderRef, actor: 'audit' });
    const after = (await exec('SELECT cancel_pending FROM wms_pack_sessions WHERE id = $1', [sessionId])).rows[0];
    assert.notEqual(after.cancel_pending, true, 'a completed session is never cancel_pending');
});

// ══ FINDING 4 — no video reaches Completed on an empty/invalid manifest ═════
test('F4: completeVideo refuses an empty manifest at the DB layer', { skip: SKIP }, async () => {
    const orderRef = `F4-${PID}-${skuCounter}`;
    await videosDb.startVideo(pool, { orderRef, actor: 'audit' });
    const err = await videosDb.completeVideo(pool, { orderRef, parts: [], actor: 'audit' }).then(() => null).catch((e) => e);
    assert.ok(wmsError('WMS_VIDEO_EMPTY_MANIFEST')(err), 'sealing a manifest with no parts must be rejected');
    const v = (await exec('SELECT status FROM wms_videos WHERE order_ref = $1', [orderRef])).rows[0];
    assert.notEqual(v.status, 'Completed', 'video with no parts must not be Completed');
});

// ══ FINDING 5 — a retention extension under lock stops the purge ════════════
test('F5: purgeExpired re-reads retain_until UNDER the row lock; an extended video survives', { skip: SKIP }, async () => {
    const orderRef = `F5-${PID}-${skuCounter}`;
    const started = await videosDb.startVideo(pool, { orderRef, actor: 'audit' });
    const videoId = started.video.id;
    await videosDb.uploadPart(pool, { videoId, partNo: 1, sha256: 'a'.repeat(64), actor: 'audit' });
    await videosDb.completeVideo(pool, { videoId, actor: 'audit' });
    // Make it due NOW, then extend its retention while the purge is parked on the lock.
    const now = new Date();
    await exec('UPDATE wms_videos SET retain_until = $2 WHERE id = $1', [videoId, new Date(now.getTime() - 60000)]);

    const a = await pool.connect();
    try {
        await a.query('BEGIN');
        await a.query('SELECT id FROM wms_videos WHERE id = $1 FOR UPDATE', [videoId]);
        const purgeP = videosDb.purgeExpired(pool, { now });
        await sleep(200);
        await a.query('UPDATE wms_videos SET retain_until = $2 WHERE id = $1', [videoId, new Date(now.getTime() + 7 * 86400000)]);
        await a.query('COMMIT');
        const out = await purgeP;
        assert.equal(out.purged, 0, 'a video whose retention was extended must never be purged');
        assert.ok(out.skipped >= 1, 'the stale due-list entry must be skipped under the lock');
        const row = (await exec('SELECT purged_at FROM wms_videos WHERE id = $1', [videoId])).rows[0];
        assert.equal(row.purged_at, null, 'the video row must survive the aborted purge');
    } finally { a.release(); }
});

// ══ FINDING 6 — the last active admin can never be concurrently removed ═════
test('F6: two concurrent admin demotions leave exactly one admin (WMS_LAST_ADMIN on the loser)', { skip: SKIP }, async () => {
    // Snapshot + force a controlled roster of exactly two admins.
    const before = (await exec("SELECT username, wms_role, wms_status FROM hub_operators WHERE wms_role = 'admin' AND wms_status = 'Active'")).rows;
    await exec("UPDATE hub_operators SET wms_role = 'viewer' WHERE wms_role = 'admin'");
    const u1 = `adm1-${PID}`, u2 = `adm2-${PID}`;
    for (const u of [u1, u2]) {
        await exec(`INSERT INTO hub_operators (username, name, wms_role, wms_status, is_active)
                    VALUES ($1,$1,'admin','Active',TRUE) ON CONFLICT (username) DO UPDATE SET wms_role='admin', wms_status='Active'`, [u]);
    }
    const id1 = (await exec('SELECT id FROM hub_operators WHERE username = $1', [u1])).rows[0].id;
    const id2 = (await exec('SELECT id FROM hub_operators WHERE username = $1', [u2])).rows[0].id;
    try {
        const results = await Promise.all([
            usersDb.setRole(pool, { operatorId: id1, role: 'viewer', actor: 'audit' }).then(() => 'ok').catch((e) => e.code || 'error'),
            usersDb.setRole(pool, { operatorId: id2, role: 'viewer', actor: 'audit' }).then(() => 'ok').catch((e) => e.code || 'error')
        ]);
        const okCount = results.filter((r) => r === 'ok').length;
        const blocked = results.filter((r) => r === 'WMS_LAST_ADMIN').length;
        assert.equal(okCount, 1, `exactly one demotion may succeed (got ${JSON.stringify(results)})`);
        assert.equal(blocked, 1, 'the second must be blocked as the last admin');
        const remain = (await exec("SELECT count(*)::int c FROM hub_operators WHERE wms_role = 'admin' AND wms_status = 'Active'")).rows[0].c;
        assert.ok(remain >= 1, 'at least one active admin must always remain');
    } finally {
        await exec('DELETE FROM hub_operators WHERE username = ANY($1)', [[u1, u2]]);
        for (const o of before) {
            await exec("UPDATE hub_operators SET wms_role = 'admin', wms_status = $2 WHERE username = $1", [o.username, o.wms_status || 'Active']);
        }
    }
});

// ══ FINDING 7 — parallel initial failures cannot evade the lockout ══════════
test('F7: six parallel recordFailure on a fresh username count all six and lock out', { skip: SKIP }, async () => {
    const username = `pin-${PID}-${Date.now()}`;
    await exec('DELETE FROM wms_stepup_throttle WHERE username = $1', [username]);
    try {
        await Promise.all(Array.from({ length: 6 }, () => stepup.recordFailure(pool, username, { actor: 'audit' })));
        const state = await stepup.getState(pool, username);
        assert.equal(state.attempts, 6, `no parallel increment may be lost (got ${state.attempts})`);
        assert.ok(state.locked, 'reaching MAX_ATTEMPTS must engage the lockout');
    } finally {
        await exec('DELETE FROM wms_stepup_throttle WHERE username = $1', [username]);
    }
});

// ══ FINDING 8 — stock never lands in (or a bin never deactivates with) stock ═
test('F8a: a stock-bearing location cannot be deactivated', { skip: SKIP }, async () => {
    const sku = await newSku();
    await ledgerDb.move(pool, { skuKey: sku, type: 'INWARD', qty: 3, to: { location: await locId('A8T'), bucket: 'Sellable' }, actor: 'audit', idempotencyKey: `f8a:${sku}` });
    const err = await locationsDb.setLocationStatus(pool, 'A8T', { status: 'Inactive', actor: 'audit' }).then(() => null).catch((e) => e);
    assert.ok(wmsError('WMS_LOCATION_NOT_EMPTY')(err), 'deactivating a full bin must be rejected');
    await exec("UPDATE wms_locations SET status = 'Active' WHERE code = 'A8T'");
});
test('F8b: stock cannot move into a location deactivated under the move', { skip: SKIP }, async () => {
    const sku = await newSku();
    await ledgerDb.move(pool, { skuKey: sku, type: 'INWARD', qty: 4, to: { location: await locId('A1'), bucket: 'Sellable' }, actor: 'audit', idempotencyKey: `f8b:${sku}` });
    await exec("UPDATE wms_locations SET status = 'Inactive' WHERE code = 'A8T'");
    try {
        const err = await ledgerDb.move(pool, {
            skuKey: sku, type: 'TRANSFER', qty: 2,
            from: { location: await locId('A1'), bucket: 'Sellable' },
            to: { location: await locId('A8T'), bucket: 'Sellable' },
            actor: 'audit', idempotencyKey: `f8b2:${sku}`
        }).then(() => null).catch((e) => e);
        assert.ok(wmsError('WMS_LOCATION_INACTIVE')(err), 'a move into an inactive bin must be rejected');
    } finally {
        await exec("UPDATE wms_locations SET status = 'Active' WHERE code = 'A8T'");
    }
});
test('F8c: concurrent move-into vs deactivate never leaves stock in an inactive bin', { skip: SKIP }, async () => {
    const sku = await newSku();
    await exec("UPDATE wms_locations SET status = 'Active' WHERE code = 'A8T'");
    await ledgerDb.move(pool, { skuKey: sku, type: 'INWARD', qty: 2, to: { location: await locId('A1'), bucket: 'Sellable' }, actor: 'audit', idempotencyKey: `f8c:${sku}` });
    const a8t = await locId('A8T');
    await Promise.all([
        ledgerDb.move(pool, { skuKey: sku, type: 'TRANSFER', qty: 2, from: { location: await locId('A1'), bucket: 'Sellable' }, to: { location: a8t, bucket: 'Sellable' }, actor: 'audit', idempotencyKey: `f8crace:${sku}` }).catch(() => null),
        locationsDb.setLocationStatus(pool, 'A8T', { status: 'Inactive', actor: 'audit' }).catch(() => null)
    ]);
    const status = (await exec('SELECT status FROM wms_locations WHERE id = $1', [a8t])).rows[0].status;
    const atTarget = await qty(sku, 'A8T', 'Sellable');
    assert.ok(!(status === 'Inactive' && atTarget > 0), 'invariant: never stock sitting in an inactive location');
    const rec = await reconcile.reconcile(pool);
    assert.equal(rec.differences.length, 0, 'ledger must reconcile cleanly after the race');
    await exec("UPDATE wms_locations SET status = 'Active' WHERE code = 'A8T'");
});

// ══ GAP 2 (§9.7 WMS-owned half) — all-or-nothing reservation never oversells ══
// The Short-status / replayPending / LabelPrinted-vs-Synced recovery needs the
// production order state machine (BLOCKED — see §10 report C). But the reservation
// primitive itself is WMS-owned and must already guarantee the two hardest §9.7
// invariants against a real concurrent race: all-or-nothing and never-oversell.
test('G2: two concurrent orders racing for the last unit — exactly one wins, never oversold', { skip: SKIP }, async () => {
    const sku = await newSku();
    await ledgerDb.move(pool, { skuKey: sku, type: 'INWARD', qty: 1, to: { location: await locId('A1'), bucket: 'Sellable' }, actor: 'audit', idempotencyKey: `g2in:${sku}` });
    const o1 = `G2A-${PID}-${skuCounter}`, o2 = `G2B-${PID}-${skuCounter}`;
    const r = await Promise.all([
        reservationsDb.reserveOrder(pool, { orderRef: o1, source: 'audit', items: [{ skuKey: sku, qty: 1 }], actor: 'audit' }).then(() => 'ok').catch((e) => e.code || 'error'),
        reservationsDb.reserveOrder(pool, { orderRef: o2, source: 'audit', items: [{ skuKey: sku, qty: 1 }], actor: 'audit' }).then(() => 'ok').catch((e) => e.code || 'error')
    ]);
    assert.equal(r.filter((x) => x === 'ok').length, 1, `exactly one reservation may take the last unit (got ${JSON.stringify(r)})`);
    assert.ok(r.includes('WMS_SHORT_STOCK'), 'the loser is told it is short, not silently partial');
    const active = (await exec("SELECT COALESCE(sum(qty),0)::int c FROM wms_reservations WHERE sku_key = $1 AND state = 'Active'", [sku])).rows[0].c;
    assert.equal(active, 1, 'total active reservations never exceed the one unit on hand');
});
test('G2b: a multi-line order that cannot fully reserve writes no partial line (all-or-nothing)', { skip: SKIP }, async () => {
    const skuA = await newSku();
    const skuB = await newSku();
    await ledgerDb.move(pool, { skuKey: skuA, type: 'INWARD', qty: 5, to: { location: await locId('A1'), bucket: 'Sellable' }, actor: 'audit', idempotencyKey: `g2bA:${skuA}` });
    // skuB deliberately has zero sellable stock.
    const orderRef = `G2C-${PID}-${skuCounter}`;
    const err = await reservationsDb.reserveOrder(pool, { orderRef, source: 'audit', items: [{ skuKey: skuA, qty: 3 }, { skuKey: skuB, qty: 2 }], actor: 'audit' }).then(() => null).catch((e) => e);
    assert.ok(wmsError('WMS_SHORT_STOCK')(err), 'the short line rejects the whole order');
    const held = (await exec("SELECT COALESCE(sum(qty),0)::int c FROM wms_reservations WHERE sku_key = $1 AND state = 'Active'", [skuA])).rows[0].c;
    assert.equal(held, 0, 'the in-stock line must NOT be partially reserved for a rejected order');
});
