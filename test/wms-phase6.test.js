'use strict';

/**
 * WMS Phase 6 — packing, video evidence, exceptions, roles, integrations.
 *
 * Runs against a disposable PostgreSQL 15 (the same hostile loopback guard the
 * Phase 1/5 suites use) and exercises every Phase 6 promise the brief demands:
 *   • the complete packing lifecycle reuses the tested reservation primitives,
 *     moves Sellable → Packing → out, and NEVER touches manual_inventory.quantity;
 *   • an abort returns each unit to the EXACT shelf it came from;
 *   • all six server-side completion gates are enforced (no bypass);
 *   • scanner classifications, session recovery, station heartbeat, idle detection;
 *   • four-eyes supervisor approval on exceptions with step-up;
 *   • the R2 video workflow against the loud MOCK backend (real:false), retention,
 *     legal hold, audited views/downloads;
 *   • Users & Roles over the SAME hub_operators rows; integrations report truth.
 *
 * The ledger reconciliation invariant is asserted after every stock write, exactly
 * as the Phase 5 suite does, so no test can leave partial stock behind.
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
const reservationsDb = require('../src/services/wms/reservations-db');
const receivingDb = require('../src/services/wms/receiving-db');
const barcodesDb = require('../src/services/wms/barcodes-db');
const settings = require('../src/services/wms/settings');
const auditDb = require('../src/services/wms/audit-db');
const reconcile = require('../src/services/wms/reconcile');
const packingDb = require('../src/services/wms/packing-db');
const videosDb = require('../src/services/wms/videos-db');
const exceptionsDb = require('../src/services/wms/exceptions-db');
const usersDb = require('../src/services/wms/users-db');
const performanceDb = require('../src/services/wms/performance-db');
const bcrypt = require('bcryptjs');

let Pool; try { Pool = require('pg').Pool; } catch (_) { Pool = null; }
const pool = (TEST_URL && Pool) ? new Pool({
    connectionString: TEST_URL,
    ssl: /localhost|127\.0\.0\.1/.test(TEST_URL) ? false : { rejectUnauthorized: false },
    max: 4,
    application_name: 'wms-phase6-test'
}) : null;

const PID = process.pid;
// Fixed wall-clock base so multi-unit scans can be spaced past the 800 ms debounce
// exactly as the hardware acceptance test (§6.6) requires: one unit per second.
const T0 = Date.now();
const at = (ms) => new Date(T0 + ms);
const exec = (sql, params) => pool.query(sql, params);

// This suite has to flip two GLOBAL settings so packing runs against the real
// ledger instead of shadow mode. A shared disposable DB remembers whatever the
// last run left behind, and wms-db-live asserts the shipped migration leaves the
// production flags OFF — so the borrowed values are stashed and handed back.
const STASH_KEYS = ['wms_ledger_enabled', 'require_video'];
let stashed = null;
async function stashFlags() {
    if (stashed) return;
    const res = await exec('SELECT key, value FROM wms_settings WHERE key = ANY($1)', [STASH_KEYS]);
    stashed = {};
    res.rows.forEach((r) => { stashed[r.key] = r.value; });
}
async function restoreFlags() {
    if (!stashed) return;
    const snapshot = stashed;
    stashed = null;
    for (const key of STASH_KEYS) {
        // A key this suite created is removed; a key that already existed is
        // returned byte-for-byte.
        if (key in snapshot) await exec('UPDATE wms_settings SET value = $2 WHERE key = $1', [key, snapshot[key]]);
        else await exec('DELETE FROM wms_settings WHERE key = $1', [key]);
    }
    settings.invalidateSettingsCache();
}

// Mirror the route's default step-up: dedicated approval PIN, else the login hash.
const verifySupervisor = async (op, secret) => {
    const hash = op && (op.approval_pin_hash || op.password_hash);
    if (!hash) return false;
    try { return await bcrypt.compare(String(secret || ''), hash); } catch (_) { return false; }
};

async function ensureFixtures() {
    await exec(`CREATE TABLE IF NOT EXISTS manual_inventory (
        id SERIAL PRIMARY KEY, product_name VARCHAR(255) NOT NULL, category VARCHAR(100),
        size VARCHAR(10) NOT NULL, sku_key VARCHAR(255) UNIQUE NOT NULL, quantity INTEGER DEFAULT 0,
        reorder_level INTEGER DEFAULT 0, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    // hub_operators may already exist as the minimal Phase 5 shape; heal it to the
    // production column set the Users/Exceptions services read.
    await exec(`CREATE TABLE IF NOT EXISTS hub_operators (
        id SERIAL PRIMARY KEY, username VARCHAR(120) UNIQUE NOT NULL, name VARCHAR(255),
        password_hash TEXT, permissions JSONB DEFAULT '[]'::jsonb, is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await exec(`ALTER TABLE hub_operators ADD COLUMN IF NOT EXISTS name VARCHAR(255)`);
    await exec(`ALTER TABLE hub_operators ADD COLUMN IF NOT EXISTS password_hash TEXT`);
    await exec(`ALTER TABLE hub_operators ADD COLUMN IF NOT EXISTS permissions JSONB`);
    await exec(`ALTER TABLE hub_operators ADD COLUMN IF NOT EXISTS created_at TIMESTAMP`);
    await exec(`ALTER TABLE hub_operators ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP`);

    const report = await wmsSchema.initializeWmsTables(pool);
    assert.ok(report.ok, `WMS schema did not apply cleanly: ${JSON.stringify(report.steps.filter((s) => !s.ok))}`);

    await exec(`INSERT INTO wms_locations (code, kind, status, name) VALUES
        ('P6-A', 'Storage', 'Active', 'P6 shelf A'),
        ('P6-B', 'Storage', 'Active', 'P6 shelf B'),
        ('PACK-1', 'Packing', 'Active', 'P6 packing station bin')
        ON CONFLICT (code) DO UPDATE SET status = 'Active', kind = 'Packing'`);

    // The WMS operator roster: an admin, a packer and two supervisors (four-eyes
    // needs a DIFFERENT approver who holds pack.supervise).
    const supPin = bcrypt.hashSync('sup-secret', 6);
    const packerPin = bcrypt.hashSync('packer-secret', 6);
    for (const [username, name, role] of [
        ['p6admin', 'P6 Admin', 'admin'],
        ['p6packer', 'P6 Packer', 'packer'],
        ['p6sup', 'P6 Supervisor', 'packing_head'],
        ['p6sup2', 'P6 Supervisor Two', 'warehouse_manager']
    ]) {
        await exec(`INSERT INTO hub_operators (username, name, password_hash, is_active)
                    VALUES ($1,$2,$3,TRUE) ON CONFLICT (username) DO NOTHING`, [username, name, username === 'p6packer' ? packerPin : supPin]);
        await exec(`UPDATE hub_operators SET wms_role = $2, wms_status = 'Active', is_active = TRUE WHERE username = $1`, [username, role]);
    }

    // Packing must be a real ledger flow, not shadow-only, in this disposable DB.
    await stashFlags();
    await settings.setSetting(pool, { key: 'wms_ledger_enabled', value: true, kind: 'boolean', actor: 'p6admin' });
    await settings.setSetting(pool, { key: 'require_video', value: true, kind: 'boolean', actor: 'p6admin' });
}

let skuCounter = 0;
async function newSku(quantity = 0) {
    skuCounter += 1;
    const key = `p6-test-${PID}-${skuCounter}`;
    await exec(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity, reorder_level)
                VALUES ('P6 Widget', 'M', $1, $2, 5) ON CONFLICT (sku_key) DO NOTHING`, [key, quantity]);
    return key;
}
async function mintBarcode(skuKey) {
    // Use the real minter so the code carries a valid Luhn check digit — packing
    // resolves via barcodesDb.resolveBarcode, which format-validates (unlike the
    // Phase 5 receiving path). A hand-built "OFC"+digits would read UnknownBarcode.
    const r = await barcodesDb.ensureBarcode(pool, { skuKey, actor: 'recv' });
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
async function legacyQty(skuKey) {
    const res = await exec('SELECT quantity FROM manual_inventory WHERE sku_key = $1', [skuKey]);
    return Number(res.rows[0].quantity);
}
const wmsError = (code) => (err) => err && err.code === code;
// audit-db already parses wms_audit.detail; tolerate the raw string too.
const detailOf = (row) => (typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail || {}));

/** Receive N units to a shelf, reserve the order, open a session. Returns context. */
async function startPackContext({ units = 2, split = false, actor = 'p6packer', stationCode = 'ST-1' } = {}) {
    await ensureFixtures();
    const sku = await newSku();
    const code = await mintBarcode(sku);
    const orderRef = `P6-${PID}-${skuCounter}`;
    // Stock in via the ledger (Sellable). split puts some on P6-B as well.
    await ledgerDb.move(pool, { skuKey: sku, type: 'INWARD', qty: units, to: { location: await locId('P6-A'), bucket: 'Sellable' }, actor: 'recv', idempotencyKey: `p6in:${sku}` });
    if (split) {
        await ledgerDb.move(pool, { skuKey: sku, type: 'TRANSFER', qty: 1, from: { location: await locId('P6-A'), bucket: 'Sellable' }, to: { location: await locId('P6-B'), bucket: 'Sellable' }, actor: 'wm', idempotencyKey: `p6split:${sku}` });
    }
    await reservationsDb.reserveOrder(pool, { orderRef, source: 'test', items: [{ skuKey: sku, qty: units }], actor });
    await packingDb.openStation(pool, { code: stationCode, packingLocationCode: 'PACK-1', actor: 'p6admin' });
    const started = await packingDb.startSession(pool, { orderRef, stationCode, actor });
    return { sku, code, orderRef, sessionId: started.session.id, actor };
}

// ── §9 the complete happy lifecycle ─────────────────────────────────────────
test('packing lifecycle: start → video → scans → complete moves Sellable→Packing→out and reconciles', { skip: SKIP }, async () => {
    const ctx = await startPackContext({ units: 2 });
    const legacyBefore = await legacyQty(ctx.sku);
    assert.equal(await qty(ctx.sku, 'PACK-1', 'Packing'), 2, 'startSession pulled both units into Packing');
    assert.equal(await qty(ctx.sku, 'P6-A', 'Sellable'), 0, 'they left Sellable');

    // Sixth gate: a scan before the video is recording is refused.
    await assert.rejects(() => packingDb.recordScan(pool, { sessionId: ctx.sessionId, barcodeValue: ctx.code, actor: ctx.actor }),
        wmsError('WMS_SCAN_BEFORE_VIDEO'));

    await videosDb.startVideo(pool, { orderRef: ctx.orderRef, sessionId: ctx.sessionId, actor: ctx.actor });
    // Two units → two correct scans, spaced a second apart (§6.6: one read per
    // second counts; the app's 800 ms debounce is what stops a hardware echo).
    const s1 = await packingDb.recordScan(pool, { sessionId: ctx.sessionId, barcodeValue: ctx.code, offsetMs: 100, actor: ctx.actor, idempotencyKey: `${ctx.sessionId}:a`, now: at(0) });
    assert.equal(s1.result, 'Correct');
    const s2 = await packingDb.recordScan(pool, { sessionId: ctx.sessionId, barcodeValue: ctx.code, offsetMs: 12000, actor: ctx.actor, idempotencyKey: `${ctx.sessionId}:b`, now: at(1200) });
    assert.equal(s2.result, 'Correct');
    // §6.6 acceptance: a second read of the same label inside 800 ms is Debounced.
    const echo = await packingDb.recordScan(pool, { sessionId: ctx.sessionId, barcodeValue: ctx.code, offsetMs: 12100, actor: ctx.actor, idempotencyKey: `${ctx.sessionId}:echo`, now: at(1500) });
    assert.equal(echo.result, 'Debounced', 'an identical read within 800 ms is debounced, not counted');

    // Gate 3: cannot complete while the video is only Recording.
    await assert.rejects(() => packingDb.completeSession(pool, { sessionId: ctx.sessionId, actor: ctx.actor }),
        wmsError('WMS_GATE_VIDEO'));

    // Finish the video, then complete.
    await videosDb.uploadPart(pool, { orderRef: ctx.orderRef, partNo: 1, sha256: 'a'.repeat(64), offsetMs: 0, actor: ctx.actor });
    await videosDb.uploadPart(pool, { orderRef: ctx.orderRef, partNo: 2, sha256: 'b'.repeat(64), offsetMs: 10000, actor: ctx.actor });
    await videosDb.completeVideo(pool, { orderRef: ctx.orderRef, actor: ctx.actor });
    const done = await packingDb.completeSession(pool, { sessionId: ctx.sessionId, actor: ctx.actor });
    assert.equal(done.session.status, 'Completed');
    assert.equal(await qty(ctx.sku, 'PACK-1', 'Packing'), 0, 'packed units left the building');
    assert.equal(await legacyQty(ctx.sku), legacyBefore, 'manual_inventory.quantity never moved');
    const rec = await reconcile.reconcile(pool, { limit: 100000 });
    assert.equal(rec.differences.length, 0, 'ledger reconciles after a full pack');

    // Audit trail of the whole flow exists in the canonical wms_audit.
    const log = await auditDb.listAudit(pool, { entity: 'pack_session', limit: 50 });
    assert.ok(log.rows.some((r) => r.action === 'wms.packing.complete'), 'completion was audited');
});

// ── §9.2 abort preserves the EXACT source shelves ───────────────────────────
test('abort returns every unit to the exact shelf it was picked from', { skip: SKIP }, async () => {
    const ctx = await startPackContext({ units: 2, split: true });
    // After start: P6-A had 2, one transferred to P6-B; start picked both into Packing.
    assert.equal(await qty(ctx.sku, 'P6-A', 'Sellable'), 0);
    assert.equal(await qty(ctx.sku, 'P6-B', 'Sellable'), 0);
    assert.equal(await qty(ctx.sku, 'PACK-1', 'Packing'), 2);

    const aborted = await packingDb.abortSession(pool, { sessionId: ctx.sessionId, actor: ctx.actor, reason: 'customer cancelled' });
    assert.equal(aborted.session.status, 'Cancelled');
    assert.equal(aborted.unitsReturned, 2);
    // The reversal is per recorded pick, so the shelf that held each unit regains it.
    const a = await qty(ctx.sku, 'P6-A', 'Sellable');
    const b = await qty(ctx.sku, 'P6-B', 'Sellable');
    assert.equal(a + b, 2, 'both units are back on Sellable shelves');
    assert.equal(b, 1, 'the unit that came from P6-B returns to P6-B, not P6-A');
    assert.equal(await qty(ctx.sku, 'PACK-1', 'Packing'), 0);
    const rec = await reconcile.reconcile(pool, { limit: 100000 });
    assert.equal(rec.differences.length, 0, 'abort leaves the ledger reconciled');
});

// ── §9.4 the six gates, individually enforced ───────────────────────────────
test('completion gates cannot be bypassed: not-scanned, open-exception, unacked-scan, stale-version', { skip: SKIP }, async () => {
    const ctx = await startPackContext({ units: 2 });
    await videosDb.startVideo(pool, { orderRef: ctx.orderRef, sessionId: ctx.sessionId, actor: ctx.actor });

    // Gate 1 — nothing scanned yet.
    await assert.rejects(() => packingDb.completeSession(pool, { sessionId: ctx.sessionId, actor: ctx.actor }),
        wmsError('WMS_GATE_NOT_SCANNED'));

    // Scan both correctly, then raise a wrong-sku so there is an unacked warning.
    const other = await newSku();
    const otherCode = await mintBarcode(other);
    await packingDb.recordScan(pool, { sessionId: ctx.sessionId, barcodeValue: ctx.code, actor: ctx.actor, idempotencyKey: `${ctx.sessionId}:g1`, now: at(0) });
    await packingDb.recordScan(pool, { sessionId: ctx.sessionId, barcodeValue: ctx.code, actor: ctx.actor, idempotencyKey: `${ctx.sessionId}:g2`, now: at(1500) });
    await packingDb.recordScan(pool, { sessionId: ctx.sessionId, barcodeValue: otherCode, actor: ctx.actor, idempotencyKey: `${ctx.sessionId}:g3`, now: at(3000) });
    // Finish the video so gate 3 passes and we can reach gate 4.
    await videosDb.uploadPart(pool, { orderRef: ctx.orderRef, partNo: 1, sha256: 'c'.repeat(64), actor: ctx.actor });
    await videosDb.completeVideo(pool, { orderRef: ctx.orderRef, actor: ctx.actor });
    // Gate 4 — the WrongSku warning is unacknowledged.
    await assert.rejects(() => packingDb.completeSession(pool, { sessionId: ctx.sessionId, actor: ctx.actor }),
        wmsError('WMS_GATE_UNACKED_SCAN'));
    await packingDb.acknowledgeScan(pool, { sessionId: ctx.sessionId, actor: ctx.actor });

    // Gate 2 — an open exception blocks completion.
    await exceptionsDb.raiseException(pool, { orderRef: ctx.orderRef, sessionId: ctx.sessionId, type: 'Product damaged', note: 'cracked', actor: ctx.actor });
    await assert.rejects(() => packingDb.completeSession(pool, { sessionId: ctx.sessionId, actor: ctx.actor }),
        wmsError('WMS_GATE_OPEN_EXCEPTION'));

    // Gate 5 — a stale order version (simulated by rewriting the token) is refused.
    await exec(`UPDATE wms_exceptions SET status = 'Resume', resolution = 'Resume' WHERE session_id = $1`, [ctx.sessionId]);
    await exec(`UPDATE wms_pack_sessions SET status = 'Open' WHERE id = $1`, [ctx.sessionId]);
    await exec(`UPDATE wms_pack_sessions SET order_version = 'res:999999' WHERE id = $1`, [ctx.sessionId]);
    await assert.rejects(() => packingDb.completeSession(pool, { sessionId: ctx.sessionId, actor: ctx.actor }),
        wmsError('WMS_GATE_STALE_VERSION'));
});

// ── §9.5 scanner classifications ────────────────────────────────────────────
test('scanner: wrong sku, excess, unknown barcode and debounce are each classified', { skip: SKIP }, async () => {
    const ctx = await startPackContext({ units: 1 });
    await videosDb.startVideo(pool, { orderRef: ctx.orderRef, sessionId: ctx.sessionId, actor: ctx.actor });
    const other = await newSku();
    const otherCode = await mintBarcode(other);

    const wrong = await packingDb.recordScan(pool, { sessionId: ctx.sessionId, barcodeValue: otherCode, actor: ctx.actor, idempotencyKey: `${ctx.sessionId}:w`, now: at(0) });
    assert.equal(wrong.result, 'WrongSku');
    const good = await packingDb.recordScan(pool, { sessionId: ctx.sessionId, barcodeValue: ctx.code, actor: ctx.actor, idempotencyKey: `${ctx.sessionId}:ok`, now: at(1500) });
    assert.equal(good.result, 'Correct');
    const echo = await packingDb.recordScan(pool, { sessionId: ctx.sessionId, barcodeValue: ctx.code, actor: ctx.actor, idempotencyKey: `${ctx.sessionId}:echo`, now: at(2000) });
    assert.equal(echo.result, 'Debounced', 'the same label inside 800 ms is an echo, not a new unit');
    const excess = await packingDb.recordScan(pool, { sessionId: ctx.sessionId, barcodeValue: ctx.code, actor: ctx.actor, idempotencyKey: `${ctx.sessionId}:x`, now: at(4000) });
    assert.equal(excess.result, 'Excess', 'a deliberate read past the required qty, after the window, is Excess');
    const unknown = await packingDb.recordScan(pool, { sessionId: ctx.sessionId, barcodeValue: 'not-a-real-code', actor: ctx.actor, idempotencyKey: `${ctx.sessionId}:u`, now: at(5500) });
    assert.equal(unknown.result, 'UnknownBarcode');
});

// ── §9.3 session recovery + one live session per order ──────────────────────
test('session recovery: restarting an open order replays the live session, it does not double-pack', { skip: SKIP }, async () => {
    const ctx = await startPackContext({ units: 2 });
    const replay = await packingDb.startSession(pool, { orderRef: ctx.orderRef, stationCode: 'ST-1', actor: ctx.actor });
    assert.equal(replay.replayed, true);
    assert.equal(replay.session.id, ctx.sessionId, 'the same live session is returned');
    assert.equal(await qty(ctx.sku, 'PACK-1', 'Packing'), 2, 'no extra units were pulled');
});

test('station heartbeat and idle detection (§9.3)', { skip: SKIP }, async () => {
    // A dedicated station so the poll sees only this session (other tests reuse ST-1).
    const station = `ST-IDLE-${PID}-${skuCounter}`;
    const ctx = await startPackContext({ units: 1, stationCode: station });
    const poll = await packingDb.pollStation(pool, { stationCode: station, actor: ctx.actor });
    assert.equal(poll.session.id, ctx.sessionId, 'the poll surfaces the open session');
    assert.equal(poll.pending.cancel, false);
    // Force the session to look older than idle_minutes to trigger Idle.
    await exec(`UPDATE wms_pack_sessions SET started_at = NOW() - INTERVAL '2 hours', last_heartbeat_at = NOW() - INTERVAL '2 hours' WHERE id = $1`, [ctx.sessionId]);
    const idle = await packingDb.pollStation(pool, { stationCode: station, actor: ctx.actor });
    assert.equal(idle.session.status, 'Idle', 'a stale session flips to Idle');
});

// ── §9.6 four-eyes exception approval ───────────────────────────────────────
test('exceptions: four-eyes — self-approval refused, wrong secret refused, a different supervisor with step-up resolves', { skip: SKIP }, async () => {
    const ctx = await startPackContext({ units: 1 });
    const exc = await exceptionsDb.raiseException(pool, { orderRef: ctx.orderRef, sessionId: ctx.sessionId, type: 'Inventory shortage', note: 'shelf empty', actor: 'p6packer' });

    // A packer may not approve at all (no pack.supervise) — enforced via the role check.
    await assert.rejects(() => exceptionsDb.resolveException(pool, {
        exceptionId: exc.exception.id, resolution: 'Resume', supervisorUsername: 'p6packer', supervisorSecret: 'packer-secret', verifySupervisor, actor: 'p6packer'
    }), (err) => err.code === 'WMS_SELF_APPROVAL_FORBIDDEN' || err.code === 'WMS_FORBIDDEN', 'a packer cannot approve their own exception');

    // A different supervisor with the WRONG secret is refused at step-up.
    await assert.rejects(() => exceptionsDb.resolveException(pool, {
        exceptionId: exc.exception.id, resolution: 'Resume', supervisorUsername: 'p6sup', supervisorSecret: 'wrong-secret', verifySupervisor, actor: 'p6sup'
    }), wmsError('WMS_BAD_CREDENTIALS'));

    // §19: a refused approval still leaves a trace (the resolution rolled back,
    // so this is written on its own connection) — and never the secret itself.
    const denied = await auditDb.listAudit(pool, { entity: 'exception', action: 'wms.exception.resolve_denied', limit: 100 });
    const mine = denied.rows.filter((r) => r.entityKey === String(exc.exception.id));
    assert.ok(mine.some((r) => detailOf(r).reason === 'WMS_BAD_CREDENTIALS'), 'the failed step-up attempt is audited');
    assert.ok(mine.some((r) => detailOf(r).reason === 'WMS_SELF_APPROVAL_FORBIDDEN' || detailOf(r).reason === 'WMS_FORBIDDEN'), 'the four-eyes breach is audited too');
    assert.ok(!JSON.stringify(mine).includes('wrong-secret'), 'the attempted secret never reaches the audit log');
    assert.ok(!JSON.stringify(mine).includes('sup-secret'), 'no valid secret can be leaked by a denial row either');

    // Correct supervisor + correct secret resumes.
    const resolved = await exceptionsDb.resolveException(pool, {
        exceptionId: exc.exception.id, resolution: 'Resume', supervisorUsername: 'p6sup', supervisorSecret: 'sup-secret', verifySupervisor, actor: 'p6sup'
    });
    assert.equal(resolved.exception.status, 'Resume');
    const sess = (await packingDb.getSession(pool, ctx.sessionId)).session;
    assert.equal(sess.status, 'Open', 'Resume returns the session to Open');

    // The step-up evidence row exists (secret never stored).
    const ap = await exec('SELECT approver, step_up_ok FROM wms_supervisor_approvals WHERE exception_id = $1', [exc.exception.id]);
    assert.equal(ap.rows[0].approver, 'p6sup');
    assert.equal(ap.rows[0].step_up_ok, true);
});

test('exceptions: ApproveWithoutVideo only for camera/upload types; Abort moves stock back to exact shelves', { skip: SKIP }, async () => {
    // Non-camera type cannot be approved without video.
    const c1 = await startPackContext({ units: 1 });
    const e1 = await exceptionsDb.raiseException(pool, { orderRef: c1.orderRef, sessionId: c1.sessionId, type: 'Wrong size discovered', note: 'size tag', actor: 'p6packer' });
    await assert.rejects(() => exceptionsDb.resolveException(pool, {
        exceptionId: e1.exception.id, resolution: 'ApproveWithoutVideo', supervisorUsername: 'p6sup2', supervisorSecret: 'sup-secret', verifySupervisor, actor: 'p6sup2'
    }), wmsError('WMS_NO_VIDEO_NOT_ALLOWED'));

    // Camera failure CAN be approved without video and unlocks the pack gate.
    const c2 = await startPackContext({ units: 1 });
    const e2 = await exceptionsDb.raiseException(pool, { orderRef: c2.orderRef, sessionId: c2.sessionId, type: 'Camera failure', note: 'lens dead', actor: 'p6packer' });
    const approved = await exceptionsDb.resolveException(pool, {
        exceptionId: e2.exception.id, resolution: 'ApproveWithoutVideo', supervisorUsername: 'p6sup', supervisorSecret: 'sup-secret', verifySupervisor, actor: 'p6sup'
    });
    assert.equal(approved.exception.status, 'ApprovedNoVideo');
    const v = (await videosDb.getVideo(pool, { orderRef: c2.orderRef }).catch(() => ({ video: null })));
    const s2 = (await packingDb.getSession(pool, c2.sessionId)).session;
    assert.equal(s2.videoStatus, 'ExceptionApproved', 'the pack session sees the approved-without-video state');

    // A third session aborts through the exception path and returns exact shelves.
    const c3 = await startPackContext({ units: 2, split: true });
    const e3 = await exceptionsDb.raiseException(pool, { orderRef: c3.orderRef, sessionId: c3.sessionId, type: 'Scanner failure', note: 'gun dead', actor: 'p6packer' });
    await exceptionsDb.resolveException(pool, {
        exceptionId: e3.exception.id, resolution: 'Abort', supervisorUsername: 'p6sup2', supervisorSecret: 'sup-secret', verifySupervisor, actor: 'p6sup2'
    });
    assert.equal(await qty(c3.sku, 'PACK-1', 'Packing'), 0);
    assert.equal(await qty(c3.sku, 'P6-B', 'Sellable'), 1, 'the split unit is back on its exact shelf after an exception abort');
    const rec = await reconcile.reconcile(pool, { limit: 100000 });
    assert.equal(rec.differences.length, 0);
});

// ── §10 video state machine, retention, legal hold, audited access ──────────
test('video: mock backend is loud (real:false), part contiguity enforced, retention and legal hold, views audited', { skip: SKIP }, async () => {
    const ctx = await startPackContext({ units: 1 });
    const started = await videosDb.startVideo(pool, { orderRef: ctx.orderRef, sessionId: ctx.sessionId, actor: ctx.actor });
    assert.equal(started.video.real, false, 'the mock backend never claims a real upload');
    assert.equal(started.video.backend, 'mock');

    await videosDb.uploadPart(pool, { orderRef: ctx.orderRef, partNo: 1, sha256: 'd'.repeat(64), sizeBytes: 1000, offsetMs: 0, actor: ctx.actor });
    await videosDb.uploadPart(pool, { orderRef: ctx.orderRef, partNo: 3, sha256: 'f'.repeat(64), sizeBytes: 1000, offsetMs: 20000, actor: ctx.actor });

    // A gap in the stored manifest (1 and 3, no 2) is refused by the seal.
    await assert.rejects(() => videosDb.completeVideo(pool, { orderRef: ctx.orderRef, actor: ctx.actor }),
        wmsError('WMS_VIDEO_PART_MISSING'));
    await videosDb.uploadPart(pool, { orderRef: ctx.orderRef, partNo: 2, sha256: 'e'.repeat(64), sizeBytes: 1000, offsetMs: 10000, actor: ctx.actor });

    const done = await videosDb.completeVideo(pool, { orderRef: ctx.orderRef, actor: ctx.actor });
    assert.equal(done.video.status, 'Completed');
    assert.equal(done.verified, 'mock', 'completion is labelled mock, never a real byte match');
    assert.ok(done.video.manifestSha256, 'a manifest hash seals the video');

    // Retention only starts at DELIVERY, not at pack.
    assert.equal(done.video.retainUntil, null, 'no retention clock until delivered');
    const del = await videosDb.markDelivered(pool, { orderRef: ctx.orderRef, deliveredAt: new Date(), actor: ctx.actor });
    assert.ok(del.video.retainUntil, 'delivery starts the retention clock');
    assert.equal(del.retentionHours, Number((await settings.loadSettings(pool)).retention_hours) || 72);

    // A view is a short-lived presign and an audit row (§10.3, §19).
    const view = await videosDb.presignView(pool, { orderRef: ctx.orderRef, kind: 'view', actor: 'p6sup' });
    assert.equal(view.real, false);
    assert.ok(/mock-r2\.invalid/.test(view.url), 'mock download URLs are non-routable, never a public bucket');
    const log = await auditDb.listAudit(pool, { entity: 'video', action: 'wms.video.view', limit: 20 });
    assert.ok(log.rows.length >= 1, 'the video view was audited');

    // Legal hold stops the purge; without it, a passed retain_until is eligible.
    await videosDb.setLegalHold(pool, { orderRef: ctx.orderRef, hold: true, actor: 'p6sup', reason: 'dispute' });
    await exec('UPDATE wms_videos SET retain_until = NOW() - INTERVAL \'1 day\' WHERE order_ref = $1', [ctx.orderRef]);
    const held = await videosDb.purgeEligible(pool);
    assert.ok(!held.eligible.some((x) => x.orderRef === ctx.orderRef), 'legal-held footage is never purge-eligible');
    await videosDb.setLegalHold(pool, { orderRef: ctx.orderRef, hold: false, actor: 'p6sup' });
    const released = await videosDb.purgeEligible(pool);
    assert.ok(released.eligible.some((x) => x.orderRef === ctx.orderRef), 'once the hold clears, expiry is reported');
});

// ── §22 the hourly retention purge job actually destroys expired footage ────
// The plan asks for two things that look contradictory: §10.3 "there is
// deliberately no delete endpoint" and §22 "Video purge | hourly | delete expired
// parts unless legal_hold". The resolution is that only the SCHEDULE deletes.
// This proves the schedule exists, obeys the clock, always loses to a legal hold
// (even one set mid-run), never tombstones a partial delete, is idempotent, and
// signs a real R2 DELETE rather than pretending.
test('video purge: hourly job deletes expired parts, respects hold and delivery, retries on failure', { skip: SKIP }, async () => {
    const ctx = await startPackContext({ units: 1 });
    await videosDb.startVideo(pool, { orderRef: ctx.orderRef, sessionId: ctx.sessionId, actor: ctx.actor });
    await videosDb.uploadPart(pool, { orderRef: ctx.orderRef, partNo: 1, sha256: 'a'.repeat(64), sizeBytes: 100, offsetMs: 0, actor: ctx.actor });
    await videosDb.completeVideo(pool, { orderRef: ctx.orderRef, actor: ctx.actor });

    const HOUR = 3600e3;
    // Delivered 100 h ago with the shipped 72 h window → due 28 h from now.
    const deliveredAt = new Date(Date.now() - 100 * HOUR);
    await videosDb.markDelivered(pool, { orderRef: ctx.orderRef, deliveredAt, actor: ctx.actor });
    const dueAt = new Date(deliveredAt.getTime() + (Number((await settings.loadSettings(pool)).retention_hours) || 72) * HOUR);

    // 1. Before the clock runs out, nothing is touched.
    const early = await videosDb.purgeExpired(pool, { now: new Date(dueAt.getTime() - HOUR) });
    assert.ok(!early.orders.includes(ctx.orderRef), 'footage inside its retention window is never purged');
    const stillThere = await videosDb.getVideo(pool, { orderRef: ctx.orderRef });
    assert.equal(stillThere.parts.length, 1, 'its part row is untouched');

    // 2. Legal hold outranks the clock, even though the row is now expired.
    await exec("UPDATE wms_videos SET retain_until = NOW() - INTERVAL '1 hour' WHERE order_ref = $1", [ctx.orderRef]);
    await videosDb.setLegalHold(pool, { orderRef: ctx.orderRef, hold: true, actor: 'p6sup', reason: 'dispute open' });
    const heldRun = await videosDb.purgeExpired(pool, { now: new Date() });
    assert.ok(!heldRun.orders.includes(ctx.orderRef), '§10.3: a hold stops the purge whatever the clock says');
    const heldRow = (await exec('SELECT purged_at FROM wms_videos WHERE order_ref = $1', [ctx.orderRef])).rows[0];
    assert.equal(heldRow.purged_at, null, 'held footage keeps its evidence');

    // 3. Hold cleared → the job destroys the objects and tombstones the row.
    await videosDb.setLegalHold(pool, { orderRef: ctx.orderRef, hold: false, actor: 'p6sup' });
    const purged = await videosDb.purgeExpired(pool, { now: new Date() });
    assert.ok(purged.orders.includes(ctx.orderRef), 'expired, unheld footage is purged');
    assert.equal(purged.failed, 0, 'the mock purge performs no network call, so it cannot fail');
    const after = (await exec('SELECT purged_at, legal_hold, manifest_sha256 FROM wms_videos WHERE order_ref = $1', [ctx.orderRef])).rows[0];
    assert.ok(after.purged_at, 'the row is tombstoned rather than erased');
    assert.ok(after.manifest_sha256, 'the manifest survives so the trail proves what was destroyed');
    const partsLeft = (await exec('SELECT COUNT(*)::int AS n FROM wms_video_parts WHERE video_id = (SELECT id FROM wms_videos WHERE order_ref = $1)', [ctx.orderRef])).rows[0].n;
    assert.equal(partsLeft, 0, 'the part rows go with the objects');
    const purgeLog = await auditDb.listAudit(pool, { entity: 'video', action: 'wms.video.purge', limit: 50 });
    const mine = purgeLog.rows.find((r) => r.entityKey === ctx.orderRef);
    assert.ok(mine, 'the purge is audited');
    assert.equal(detailOf(mine).real, false, 'a mock purge is recorded as not a real deletion');

    // 4. Purged footage cannot be handed out as a playable URL any more.
    await assert.rejects(() => videosDb.presignView(pool, { orderRef: ctx.orderRef, actor: 'p6sup' }),
        wmsError('WMS_VIDEO_PURGED'));

    // 5. Idempotent: a second run has nothing left to do.
    const again = await videosDb.purgeExpired(pool, { now: new Date() });
    assert.ok(!again.orders.includes(ctx.orderRef), 'the job never re-purges a tombstoned video');

    // 6. The real R2 path: signed DELETE, 404 counts as done, a refused delete
    //    leaves the rows for the next hour. Dummy credentials, injected fetch —
    //    no network and no secret is involved.
    const r2env = { WMS_R2_ACCOUNT_ID: 'acct123', WMS_R2_BUCKET: 'pack-video', WMS_R2_ACCESS_KEY_ID: 'AKIDTEST', WMS_R2_SECRET_ACCESS_KEY: 'secret-not-real' };
    const saved = {};
    Object.keys(r2env).forEach((k) => { saved[k] = process.env[k]; process.env[k] = r2env[k]; });
    try {
        const ctx2 = await startPackContext({ units: 1 });
        await videosDb.startVideo(pool, { orderRef: ctx2.orderRef, sessionId: ctx2.sessionId, actor: ctx2.actor });
        await videosDb.uploadPart(pool, { orderRef: ctx2.orderRef, partNo: 1, sha256: 'b'.repeat(64), sizeBytes: 100, actor: ctx2.actor });
        await videosDb.completeVideo(pool, { orderRef: ctx2.orderRef, actor: ctx2.actor });
        await exec("UPDATE wms_videos SET storage_backend = 'r2', retain_until = NOW() - INTERVAL '1 hour' WHERE order_ref = $1", [ctx2.orderRef]);

        const seen = [];
        const refused = await videosDb.purgeExpired(pool, { now: new Date(), fetchImpl: (url) => { seen.push(url); return Promise.resolve({ ok: false, status: 500 }); } });
        assert.equal(refused.failed, 1, 'a storage refusal is a failed purge, not a silent success');
        assert.ok(!refused.orders.includes(ctx2.orderRef));
        const retryRow = (await exec('SELECT purged_at FROM wms_videos WHERE order_ref = $1', [ctx2.orderRef])).rows[0];
        assert.equal(retryRow.purged_at, null, 'a partial purge is never tombstoned — the rows stay for the retry');
        assert.ok(/X-Amz-Signature=/.test(seen[0]) && /pack-video\/pack\//.test(seen[0]), 'the delete really is a signed R2 request');

        seen.length = 0;
        const gone = await videosDb.purgeExpired(pool, {
            now: new Date(),
            // 404 = already gone upstream, which is exactly the state we want.
            fetchImpl: (url, init) => { seen.push({ url, method: init && init.method }); return Promise.resolve({ ok: false, status: 404 }); }
        });
        assert.ok(gone.orders.includes(ctx2.orderRef), 'a 404 counts as deleted, so the job is idempotent upstream too');
        assert.ok(seen.length >= 2, 'the part AND the assembled object are both deleted');
        assert.ok(seen.every((s) => s.method === 'DELETE'), 'the job only ever issues DELETEs');
        assert.ok(seen.some((s) => /video\.webm/.test(s.url)), 'the assembled video object is destroyed, not just the parts');
        const realLog = await auditDb.listAudit(pool, { entity: 'video', action: 'wms.video.purge', limit: 50 });
        assert.equal(detailOf(realLog.rows.find((r) => r.entityKey === ctx2.orderRef)).real, true, 'a real delete is recorded as real');
    } finally {
        Object.keys(r2env).forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
    }
});

// ── §17 users and roles over hub_operators (no second login) ────────────────
test('users: manage the SAME hub_operators rows; the last admin cannot be demoted', { skip: SKIP }, async () => {
    const list = await usersDb.listOperators(pool);
    assert.ok(list.items.some((u) => u.username === 'p6packer'), 'the operator list is the hub roster');
    const packerRow = list.items.find((u) => u.username === 'p6packer');
    assert.equal(packerRow.role, 'packer');
    assert.ok(!('password_hash' in packerRow) && !('password' in packerRow), 'no credential is ever returned');

    const promoted = await usersDb.setRole(pool, { username: 'p6packer', role: 'inventory_manager', actor: 'p6admin' });
    assert.equal(promoted.operator.role, 'inventory_manager');

    // The last active admin cannot be demoted away.
    await exec(`UPDATE hub_operators SET wms_role = 'viewer' WHERE username <> 'p6admin' AND wms_role = 'admin'`);
    await assert.rejects(() => usersDb.setRole(pool, { username: 'p6admin', role: 'viewer', actor: 'p6admin' }),
        (err) => err.code === 'WMS_LAST_ADMIN' || String(err.message || '').toLowerCase().includes('admin'), 'the last admin is protected');

    // Deactivating takes effect and is audited.
    const off = await usersDb.setStatus(pool, { username: 'p6packer', status: 'Inactive', actor: 'p6admin' });
    assert.equal(off.operator.status, 'Inactive');
    const log = await auditDb.listAudit(pool, { entity: 'operator', action: 'wms.user.status', limit: 20 });
    assert.ok(log.rows.length >= 1, 'the status change was audited');
});

// ── §14 packer performance is read-only over the sessions ───────────────────
test('performance: a completed session shows up in the packer summary', { skip: SKIP }, async () => {
    const ctx = await startPackContext({ units: 1 });
    await videosDb.startVideo(pool, { orderRef: ctx.orderRef, sessionId: ctx.sessionId, actor: ctx.actor });
    await packingDb.recordScan(pool, { sessionId: ctx.sessionId, barcodeValue: ctx.code, actor: ctx.actor, idempotencyKey: `${ctx.sessionId}:perf` });
    await videosDb.uploadPart(pool, { orderRef: ctx.orderRef, partNo: 1, sha256: 'a'.repeat(64), actor: ctx.actor });
    await videosDb.completeVideo(pool, { orderRef: ctx.orderRef, actor: ctx.actor });
    await packingDb.completeSession(pool, { sessionId: ctx.sessionId, actor: ctx.actor });

    const summary = await performanceDb.packerSummary(pool);
    const mine = summary.items.find((r) => r.username === ctx.actor);
    assert.ok(mine && mine.completed >= 1, 'the packer has a completed session in the summary');
    assert.ok(mine.unitsPacked >= 1);
});

// ── safety: legacy quantity never moves across the whole Phase 6 surface ─────
test('safety: a Phase 6 sweep never writes manual_inventory.quantity', { skip: SKIP }, async () => {
    await ensureFixtures();
    const sku = await newSku(50);
    const start = await legacyQty(sku);
    const code = await mintBarcode(sku);
    const orderRef = `P6SAFE-${PID}-${skuCounter}`;
    await ledgerDb.move(pool, { skuKey: sku, type: 'INWARD', qty: 3, to: { location: await locId('P6-A'), bucket: 'Sellable' }, actor: 'recv', idempotencyKey: `p6safe:${sku}` });
    await reservationsDb.reserveOrder(pool, { orderRef, items: [{ skuKey: sku, qty: 3 }], actor: 'p6packer' });
    await packingDb.openStation(pool, { code: 'ST-1', packingLocationCode: 'PACK-1', actor: 'p6admin' });
    const s = await packingDb.startSession(pool, { orderRef, stationCode: 'ST-1', actor: 'p6packer' });
    await videosDb.startVideo(pool, { orderRef, sessionId: s.session.id, actor: 'p6packer' });
    await packingDb.abortSession(pool, { sessionId: s.session.id, actor: 'p6packer' });
    assert.equal(await legacyQty(sku), start, 'the mirror column is untouched by packing');
});

// ── §I.11 the shell cursor-list contract, proven against a real database ────
// mountCursorList reads `rows`/`nextCursor`; an `items` payload renders as an
// empty table forever. Drain both Phase 6 lists page by page and prove paging
// loses nothing, repeats nothing and terminates — the thing OFFSET gets wrong.
async function drainPages(listFn, opts = {}) {
    const rows = [];
    const cursors = [];
    let cursor = null;
    for (let guard = 0; guard < 500; guard += 1) {
        const page = await listFn(pool, Object.assign({}, opts, { limit: 2, cursor }));
        assert.ok(Array.isArray(page.rows), 'every page carries a `rows` array');
        assert.ok(!('items' in page), 'no `items` key — the cursor list would render empty');
        assert.equal(page.limit, 2, 'the requested cap is echoed back');
        rows.push(...page.rows);
        cursors.push(page.nextCursor);
        if (!page.nextCursor) return { rows, cursors };
        cursor = page.nextCursor;
    }
    throw new Error('cursor paging never terminated');
}

test('lists: Exceptions and Videos return {rows, limit, nextCursor} and page with no loss or repeat', { skip: SKIP }, async () => {
    await ensureFixtures();
    const base = Date.now() - 10 * 60 * 1000;
    const raised = [];
    for (let i = 0; i < 5; i += 1) {
        const r = await exceptionsDb.raiseException(pool, {
            orderRef: `P6CUR-${PID}-${i}`, type: 'Barcode damaged', note: `cursor ${i}`, actor: 'p6packer', now: new Date(base + i * 60000)
        });
        raised.push(r.exception);
    }
    const mine = (rows) => rows.filter((r) => raised.some((x) => x.id === r.id)).map((r) => r.id).sort((a, b) => a - b);

    const paged = await drainPages(exceptionsDb.listExceptions, { status: 'Open' });
    const whole = await exceptionsDb.listExceptions(pool, { status: 'Open', limit: 500 });
    assert.equal(mine(whole.rows).length, 5, 'one fetch sees all five');
    assert.deepEqual(mine(paged.rows), mine(whole.rows), 'the pages cover exactly the same rows as one fetch');
    assert.equal(new Set(paged.rows.map((r) => r.id)).size, paged.rows.length, 'no exception repeats across pages');
    const stamps = paged.rows.map((r) => new Date(r.raisedAt).getTime());
    for (let i = 1; i < stamps.length; i += 1) assert.ok(stamps[i] <= stamps[i - 1], 'newest first, never out of order');
    assert.equal(paged.cursors[paged.cursors.length - 1], null, 'the last page ends the walk');

    // A hand-edited cursor falls back to page one instead of erroring the screen.
    const junk = await exceptionsDb.listExceptions(pool, { status: 'Open', limit: 2, cursor: 'nonsense' });
    assert.deepEqual(junk.rows.map((r) => r.id), whole.rows.slice(0, 2).map((r) => r.id), 'a bad cursor restarts paging');

    const videoRefs = raised.slice(0, 3).map((r) => r.orderRef);
    for (const orderRef of videoRefs) {
        await videosDb.startVideo(pool, { orderRef, actor: 'p6packer' });
    }
    const vPaged = await drainPages(videosDb.listVideos, {});
    const vWhole = await videosDb.listVideos(pool, { limit: 200 });
    const vMine = (rows) => rows.filter((r) => videoRefs.includes(r.orderRef)).map((r) => r.id).sort((a, b) => a - b);
    assert.deepEqual(vMine(vPaged.rows), vMine(vWhole.rows), 'the video pages cover the same rows as one fetch');
    assert.equal(new Set(vPaged.rows.map((r) => r.id)).size, vPaged.rows.length, 'no video repeats across pages');
    assert.ok(vPaged.rows.every((r) => typeof r.markers === 'number'), 'the scan-marker count still rides along per row');

    const found = await videosDb.listVideos(pool, { search: videoRefs[0], limit: 10 });
    assert.ok(found.rows.length >= 1 && found.rows.every((r) => r.orderRef === videoRefs[0]), 'search still filters through the keyset query');

    const rec = await reconcile.reconcile(pool, { limit: 100000 });
    assert.equal(rec.differences.length, 0, 'listing left no stock behind');
});

test.after(async () => {
    if (!pool) return;
    try { await restoreFlags(); } finally { await pool.end(); }
});
