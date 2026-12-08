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
const stepup = require('../src/services/wms/stepup');
const mirror = require('../src/services/wms/mirror');
const jobsSvc = require('../src/services/wms/jobs');
const retentionCron = require('../src/services/wms/videoRetentionCron');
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

// This suite has to flip GLOBAL settings so packing runs against the real ledger
// instead of shadow mode, and the §22/§9.6 sections below flip the mirror and the
// supervisor-email flags. A shared disposable DB remembers whatever the last run
// left behind, and wms-db-live asserts the shipped migration leaves the production
// flags OFF — so the borrowed values are stashed and handed back.
const STASH_KEYS = ['wms_ledger_enabled', 'require_video', 'wms_mirror_enabled', 'supervisor_email_required'];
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

// ── §9.6/§19 supervisor provisioning, throttling and the email factor ───────
// The three tests below own their own operators (PID-keyed, deleted at the end)
// because p6sup deliberately has NO approval_pin_hash: every test above it proves
// the password fallback, and giving p6sup a PIN would silently switch those over.
const TEMP_OPERATORS = [];

async function makeSupervisor({ role = 'packing_head', password = 'temp-pass-1', pin = null, email = null } = {}) {
    await ensureFixtures();
    TEMP_OPERATORS.push(`p6srv-${PID}-${TEMP_OPERATORS.length + 1}`);
    const username = TEMP_OPERATORS[TEMP_OPERATORS.length - 1];
    await exec(`INSERT INTO hub_operators (username, name, password_hash, is_active)
                VALUES ($1,$2,$3,TRUE)
                ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, is_active = TRUE`,
        [username, 'Temporary step-up subject', bcrypt.hashSync(password, 6)]);
    await exec(`UPDATE hub_operators SET wms_role = $2, wms_status = 'Active', approval_pin_hash = $3,
                approval_pin_set_at = NULL, wms_contact_email = $4 WHERE username = $1`,
        [username, role, pin ? bcrypt.hashSync(pin, 6) : null, email]);
    await exec('DELETE FROM wms_stepup_throttle WHERE username = $1', [username]);
    return username;
}

/** A live session with an Open exception raised by someone else, for a supervisor to decide. */
async function openExceptionFor() {
    // Its own station, so a probe can never collide with the sessions ST-1 holds.
    const ctx = await startPackContext({ units: 1, stationCode: `ST-STEP-${PID}-${TEMP_EXCEPTIONS++}` });
    const raised = await exceptionsDb.raiseException(pool, {
        orderRef: ctx.orderRef, sessionId: ctx.sessionId, type: 'Inventory shortage', note: 'step-up probe', actor: 'p6packer'
    });
    return { ctx, exceptionId: raised.exception.id };
}
let TEMP_EXCEPTIONS = 0;

// The route's real step-up: the field it asks for is the field that is checked,
// and the resolved value is the credential KIND recorded on the approval.
const verifyStepUp = async (op, secret, { field = 'any' } = {}) => {
    const pin = op && op.approval_pin_hash;
    const password = op && op.password_hash;
    const hash = field === 'pin' ? pin : (field === 'password' ? password : (pin || password));
    if (!hash) return false;
    try {
        const match = await bcrypt.compare(String(secret || ''), hash);
        if (!match) return false;
        return field === 'pin' ? 'pin' : (field === 'password' ? 'password' : (pin ? 'pin' : 'password'));
    } catch (_) { return false; }
};

test('supervisor PIN: self-service only, proven against the old credential, and it then outranks the password', { skip: SKIP }, async () => {
    const sup = await makeSupervisor({ password: 'login-pass-1' });
    const PIN = 'approve-7731';

    // Too short (§19 says a PIN, not a password — but not four digits either).
    await assert.rejects(() => usersDb.setApprovalCredential(pool, { username: sup, actor: sup, secret: '12345', currentSecret: 'login-pass-1' }),
        (err) => err.code === 'WMS_PIN_TOO_SHORT' && err.status === 422);
    // An admin may not choose someone else's approval secret. A secret another
    // person set is not evidence that THIS person approved.
    await assert.rejects(() => usersDb.setApprovalCredential(pool, { username: sup, actor: 'p6admin', secret: PIN, currentSecret: 'login-pass-1' }),
        wmsError('WMS_PIN_SELF_ONLY'));
    // Setting one requires proving the credential you already have.
    await assert.rejects(() => usersDb.setApprovalCredential(pool, { username: sup, actor: sup, secret: PIN, currentSecret: 'not-my-password' }),
        wmsError('WMS_BAD_CREDENTIALS'));
    // And the new PIN may not simply be the login password again.
    await assert.rejects(() => usersDb.setApprovalCredential(pool, { username: sup, actor: sup, secret: 'login-pass-1', currentSecret: 'login-pass-1' }),
        wmsError('WMS_PIN_SAME_AS_PASSWORD'));
    await assert.rejects(() => usersDb.setApprovalCredential(pool, { username: `ghost-${PID}`, actor: `ghost-${PID}`, secret: PIN, currentSecret: 'x' }),
        wmsError('WMS_OPERATOR_NOT_FOUND'));

    const saved = await usersDb.setApprovalCredential(pool, {
        username: sup, actor: sup, secret: PIN, currentSecret: 'login-pass-1', email: '  Owner@OffComfrt.COM '
    });
    assert.equal(saved.pinChanged, true);
    assert.equal(saved.operator.hasApprovalPin, true);
    assert.equal(saved.operator.contactEmail, 'owner@offcomfrt.com', 'the WMS contact email is normalised on the way in');
    assert.ok(saved.operator.pinSetAt, 'and the issue date is recorded');
    assert.ok(!('approvalPinHash' in saved.operator) && !('password' in saved.operator), 'no credential is ever returned');

    // The column holds a bcrypt hash and nothing else.
    const row = (await exec('SELECT approval_pin_hash, password_hash FROM hub_operators WHERE username = $1', [sup])).rows[0];
    assert.match(row.approval_pin_hash, /^\$2[aby]\$/, 'the PIN is stored as a hash');
    assert.ok(!JSON.stringify(row).includes(PIN), 'the plaintext PIN exists nowhere in the row');
    assert.notEqual(row.approval_pin_hash, row.password_hash, 'step-up is a genuinely SEPARATE credential (§19)');

    // It is audited — presence, not the secret.
    const log = await auditDb.listAudit(pool, { entity: 'operator', action: 'wms.user.pin_set', limit: 50 });
    const mine = log.rows.filter((r) => r.entityKey === sup);
    assert.ok(mine.length >= 1, 'issuing a PIN is audited');
    assert.deepEqual(detailOf(mine[0]), { pinChanged: true, hasPin: true, email: 'owner@offcomfrt.com' });
    assert.ok(!JSON.stringify(mine).includes(PIN), 'and the audit row does not contain the PIN');

    // Now the ceremony: with a dedicated PIN in place, the LOGIN PASSWORD IS NOT
    // EVEN OFFERED — proving §19's separate credential rather than a convenience.
    const probe = await openExceptionFor();
    await assert.rejects(() => exceptionsDb.resolveException(pool, {
        exceptionId: probe.exceptionId, resolution: 'Resume', supervisorUsername: sup, supervisorSecret: 'login-pass-1',
        verifySupervisor: verifyStepUp, actor: sup
    }), wmsError('WMS_BAD_CREDENTIALS'));
    const ok = await exceptionsDb.resolveException(pool, {
        exceptionId: probe.exceptionId, resolution: 'Resume', supervisorUsername: sup, supervisorSecret: PIN,
        verifySupervisor: verifyStepUp, actor: sup
    });
    assert.equal(ok.exception.status, 'Resume');
    const approval = (await exec('SELECT credential_kind, supervisor_email, step_up_ok FROM wms_supervisor_approvals WHERE exception_id = $1',
        [probe.exceptionId])).rows[0];
    assert.equal(approval.credential_kind, 'pin', 'the evidence row says WHICH credential was proved');
    assert.equal(approval.supervisor_email, 'owner@offcomfrt.com');
    assert.equal(approval.step_up_ok, true);

    // A revoke drops the account back to the Hub-password fallback (and clears any
    // lockout with it), which is what makes a departing supervisor's credential killable.
    const revoked = await usersDb.clearApprovalCredential(pool, { username: sup, actor: sup });
    assert.equal(revoked.operator.hasApprovalPin, false);
    assert.equal(revoked.operator.pinSetAt, null);
    await assert.rejects(() => usersDb.clearApprovalCredential(pool, { username: sup, actor: 'nobody', byAdmin: false }),
        wmsError('WMS_FORBIDDEN'));
    const backToPassword = await openExceptionFor();
    await exceptionsDb.resolveException(pool, {
        exceptionId: backToPassword.exceptionId, resolution: 'Resume', supervisorUsername: sup, supervisorSecret: 'login-pass-1',
        verifySupervisor: verifyStepUp, actor: sup
    });
    const kind = (await exec('SELECT credential_kind FROM wms_supervisor_approvals WHERE exception_id = $1', [backToPassword.exceptionId])).rows[0];
    assert.equal(kind.credential_kind, 'password', 'revoking a PIN returns the account to the Hub-password fallback');
});

test('step-up throttle: five wrong secrets shut the ceremony, and every refusal is audited', { skip: SKIP }, async () => {
    const sup = await makeSupervisor({ password: 'throttle-pass-1' });
    const probe = await openExceptionFor();
    assert.equal((await stepup.getState(pool, sup)).attempts, 0, 'a fresh account starts with no history');

    const guess = async (secret) => exceptionsDb.resolveException(pool, {
        exceptionId: probe.exceptionId, resolution: 'Resume', supervisorUsername: sup,
        supervisorSecret: secret, verifySupervisor: verifyStepUp, actor: sup
    });
    for (let i = 1; i <= stepup.MAX_ATTEMPTS; i += 1) {
        await assert.rejects(() => guess(`guess-${i}`), (err) => {
            assert.equal(err.code, 'WMS_BAD_CREDENTIALS', `attempt ${i}`);
            assert.equal(err.attemptsLeft, Math.max(0, stepup.MAX_ATTEMPTS - i), 'the client is told what is left');
            return true;
        });
    }
    // The sixth attempt is refused BEFORE the transaction opens — so even the right
    // secret cannot get through, and guessing faster does not help.
    await assert.rejects(() => guess('throttle-pass-1'),
        (err) => err.code === 'WMS_STEP_UP_LOCKED' && err.status === 429);

    const state = await stepup.getState(pool, sup);
    assert.equal(state.locked, true);
    assert.equal(state.attempts, stepup.MAX_ATTEMPTS);
    const raw = await exec('SELECT * FROM wms_stepup_throttle WHERE username = $1', [sup]);
    assert.deepEqual(Object.keys(raw.rows[0]).sort(),
        ['attempts', 'last_failed_at', 'locked_until', 'username', 'window_started_at'],
        'the table holds counters and timestamps only (§19: a PIN is never logged)');
    assert.ok(!JSON.stringify(raw.rows).includes('guess-1'), 'no attempted secret is stored');

    // None of it resolved the exception — every attempt rolled back.
    assert.equal((await exec('SELECT status FROM wms_exceptions WHERE id = $1', [probe.exceptionId])).rows[0].status, 'Open');
    const denied = await auditDb.listAudit(pool, { entity: 'exception', action: 'wms.exception.resolve_denied', limit: 300 });
    const mine = denied.rows.filter((r) => r.entityKey === String(probe.exceptionId));
    assert.ok(mine.length >= stepup.MAX_ATTEMPTS + 1, `${mine.length} refusals audited`);
    assert.ok(mine.some((r) => detailOf(r).reason === 'WMS_STEP_UP_LOCKED'), 'the lockout itself is an audited event');
    assert.ok(!JSON.stringify(mine).includes('guess-1') && !JSON.stringify(mine).includes('throttle-pass-1'),
        'the audit trail names the refusal, never the secrets tried');

    // The lockout expires by itself and a correct secret then clears the history.
    await exec('UPDATE wms_stepup_throttle SET locked_until = $1 WHERE username = $2', [new Date(Date.now() - 1000), sup]);
    const resolved = await guess('throttle-pass-1');
    assert.equal(resolved.exception.status, 'Resume');
    const cleared = await exec('SELECT COUNT(*)::int AS n FROM wms_stepup_throttle WHERE username = $1', [sup]);
    assert.equal(cleared.rows[0].n, 0, 'a good secret wipes the counter rather than leaving a penalty on file');
});

test('§9.6 email attestation: inert until switched on, then a real second factor', { skip: SKIP }, async () => {
    const withMail = await makeSupervisor({ password: 'mail-pass-1', email: 'owner@offcomfrt.com' });
    const noMail = await makeSupervisor({ password: 'nomail-pass-1' });

    // OFF (the shipped default): the secret alone resolves, so no supervisor is
    // locked out of their own job before addresses have been collected.
    await settings.setSetting(pool, { key: 'supervisor_email_required', value: false, kind: 'boolean', actor: 'p6admin' });
    // Read the flag exactly the way the route does (wmsRoutes.js passes
    // req.wmsSettings.supervisor_email_required), so this proves the saved toggle
    // really travels table → loadSettings → gate rather than a hardcoded boolean.
    const gateOn = async () => (await settings.loadSettings(pool, { fresh: true })).supervisor_email_required === true;
    assert.equal(await gateOn(), false, 'the default is off');
    const relaxed = await openExceptionFor();
    const off = await exceptionsDb.resolveException(pool, {
        exceptionId: relaxed.exceptionId, resolution: 'Resume', supervisorUsername: withMail,
        supervisorSecret: 'mail-pass-1', supervisorEmail: 'whoever@else.invalid',
        emailRequired: await gateOn(), verifySupervisor: verifyStepUp, actor: withMail
    });
    assert.equal(off.exception.status, 'Resume');
    const offRow = (await exec('SELECT supervisor_email FROM wms_supervisor_approvals WHERE exception_id = $1', [relaxed.exceptionId])).rows[0];
    assert.equal(offRow.supervisor_email, 'owner@offcomfrt.com',
        'the evidence records the provisioned address, never an unverified string someone typed');

    // ON: three distinct refusals, each telling the operator what to do about it.
    await settings.setSetting(pool, { key: 'supervisor_email_required', value: true, kind: 'boolean', actor: 'p6admin' });
    assert.equal(await gateOn(), true, 'saving the toggle reaches a reader without a restart');
    const decide = async (over) => exceptionsDb.resolveException(pool, Object.assign({
        resolution: 'Resume', verifySupervisor: verifyStepUp, actor: withMail, emailRequired: await gateOn()
    }, over));
    const p1 = await openExceptionFor();
    await assert.rejects(() => decide({ exceptionId: p1.exceptionId, supervisorUsername: noMail, supervisorSecret: 'nomail-pass-1', supervisorEmail: 'a@b.com' }),
        (err) => err.code === 'WMS_EMAIL_NOT_PROVISIONED' && err.status === 409 && /Users and roles/.test(err.message));
    const p2 = await openExceptionFor();
    await assert.rejects(() => decide({ exceptionId: p2.exceptionId, supervisorUsername: withMail, supervisorSecret: 'mail-pass-1', supervisorEmail: 'wrong@b.com' }),
        (err) => err.code === 'WMS_EMAIL_MISMATCH' && err.status === 401);
    const p3 = await openExceptionFor();
    await assert.rejects(() => decide({ exceptionId: p3.exceptionId, supervisorUsername: withMail, supervisorSecret: 'mail-pass-1', supervisorEmail: '' }),
        wmsError('WMS_INVALID_EMAIL'));
    // The secret is still checked even when the email is right — it is AND, not OR.
    const p4 = await openExceptionFor();
    await assert.rejects(() => decide({ exceptionId: p4.exceptionId, supervisorUsername: withMail, supervisorSecret: 'nope', supervisorEmail: 'owner@offcomfrt.com' }),
        wmsError('WMS_BAD_CREDENTIALS'));

    const p5 = await openExceptionFor();
    const attested = await decide({
        exceptionId: p5.exceptionId, supervisorUsername: withMail, supervisorSecret: 'mail-pass-1',
        supervisorEmail: ' OWNER@offcomfrt.com '   // case and padding are not identity
    });
    assert.equal(attested.exception.status, 'Resume');
    const row = (await exec('SELECT credential_kind, supervisor_email FROM wms_supervisor_approvals WHERE exception_id = $1', [p5.exceptionId])).rows[0];
    assert.deepEqual(row, { credential_kind: 'password', supervisor_email: 'owner@offcomfrt.com' });

    // Every refusal above is audited, and none of them resolved anything.
    const stillOpen = await exec("SELECT COUNT(*)::int AS n FROM wms_exceptions WHERE id = ANY($1) AND status = 'Open'",
        [[p1.exceptionId, p2.exceptionId, p3.exceptionId, p4.exceptionId]]);
    assert.equal(stillOpen.rows[0].n, 4, 'an email refusal rolls the whole resolution back');

    await settings.setSetting(pool, { key: 'supervisor_email_required', value: false, kind: 'boolean', actor: 'p6admin' });
});

// ── §22 the scheduled jobs, run for real against PostgreSQL ─────────────────
// The fake-pool suite (test/wms-jobs.test.js) proves the shape; this proves the SQL
// actually executes, the run ledger really persists, and /wms/health really answers.
test('jobs: every §22 job runs against a real database and lands in the run ledger', { skip: SKIP }, async () => {
    await ensureFixtures();
    const before = await jobsSvc.listRuns(pool);
    assert.equal(before.length, 7, 'the hub lists all seven §22 rows even before anything has run');

    const ran = [];
    for (const name of ['balance_reconcile', 'idle_session_sweep', 'po_expected_date', 'label_queue_check', 'failed_upload_retry', 'manual_inventory_mirror']) {
        const out = await jobsSvc.runJob(pool, name, { actor: 'p6admin' });
        ran.push(out);
        assert.equal(out.job, name);
        assert.ok(['ok', 'warn', 'skipped'].includes(out.status), `${name} returned "${out.status}" — an error is a failure here`);
        assert.ok(out.detail && out.detail.length > 10, `${name} explains itself: ${out.detail}`);
        assert.equal(typeof out.durationMs, 'number');
    }
    // The mirror tick with its flag off must REPORT the cutover delta, not write it.
    const mirrorRun = ran.find((r) => r.job === 'manual_inventory_mirror');
    assert.equal(mirrorRun.status, 'skipped');
    assert.equal(mirrorRun.counters.enabled, false);
    assert.equal(typeof mirrorRun.counters.wouldChange, 'number');

    // The purge is the one job a person may not trigger. Whether the hourly timer has
    // already ticked earlier in this file is beside the point — what must hold is that
    // a refused click leaves the ledger exactly as it found it.
    const purgeBefore = (await jobsSvc.listRuns(pool)).find((r) => r.job === 'video_purge');
    await assert.rejects(() => jobsSvc.runJob(pool, 'video_purge', { actor: 'p6admin' }), wmsError('WMS_JOB_SCHEDULE_ONLY'));

    const after = await jobsSvc.listRuns(pool);
    const byName = new Map(after.map((r) => [r.job, r]));
    for (const out of ran) {
        const row = byName.get(out.job);
        assert.ok(row.runs >= 1, `${out.job} is recorded`);
        assert.equal(row.lastStatus, out.status, 'and what it reported is what was stored');
        // last_counters is a JSON TEXT column, so whatever JSON cannot carry comes back
        // in the only form it can: a Date returns as its ISO string (the Settings
        // screen formats it either way). Everything JSON DOES carry must be identical.
        assert.deepEqual(row.lastCounters, JSON.parse(JSON.stringify(out.counters)),
            'counters survive the round trip through JSON');
    }
    const purgeUntouched = (await jobsSvc.listRuns(pool)).find((r) => r.job === 'video_purge');
    assert.equal(purgeUntouched.runs, purgeBefore.runs, 'the refused trigger did not even record an attempt');
    assert.equal(purgeUntouched.lastStatus, purgeBefore.lastStatus, 'and left the stored outcome alone');

    // /wms/health in the shape §22 specifies, on a real database.
    const health = await jobsSvc.healthSnapshot(pool);
    for (const key of ['ok', 'db', 'r2', 'cache', 'lastReconcile', 'imbalances', 'failedUploads']) {
        assert.ok(key in health, `§22 key "${key}" missing from the live /wms/health`);
    }
    assert.equal(health.db, 'up');
    assert.equal(health.r2, 'mock', 'the health endpoint says the mock backend is a mock');
    assert.equal(health.storage.real, false);
    assert.equal(health.lastReconcile instanceof Date, true, 'the reconcile tick really stamped the ledger');
    assert.equal(health.neverRun.includes('video_purge'), purgeUntouched.lastStatus === 'never',
        'the hub calls the purge never-run exactly when it has never run, and never invents a tick');

    // Its scheduler lives in videoRetentionCron.js, so it reports its own outcome.
    // A clock in 2000 means nothing is past retain_until: the pass is a no-op that
    // still has to reach the run ledger.
    const idlePurge = await retentionCron.runOnce({ now: new Date('2000-01-01T00:00:00Z'), pool });
    assert.equal(idlePurge.purged, 0, 'no footage is due on a clock that early');
    const afterPurge = await jobsSvc.listRuns(pool);
    const purgeRow = afterPurge.find((r) => r.job === 'video_purge');
    assert.equal(purgeRow.lastStatus, 'ok', 'the hourly purge is visible beside the other six jobs');
    assert.ok(purgeRow.runs > purgeUntouched.runs, 'and the scheduler, not a button, is what recorded it');
    assert.equal(purgeRow.manuallyRunnable, false, 'visible, and still not clickable');
    assert.deepEqual(purgeRow.lastCounters, { purged: 0, failed: 0, skipped: 0, objects: 0 });

    // Running a job twice must be visible as two runs, not a replacement.
    const twice = await jobsSvc.runJob(pool, 'label_queue_check', { actor: 'p6admin' });
    assert.equal(twice.status, 'ok');
    const reread = await jobsSvc.listRuns(pool);
    assert.ok(reread.find((r) => r.job === 'label_queue_check').runs >= 2);

    // A tick on a name nobody scheduled is not an outage, and it never throws.
    assert.equal(await jobsSvc.tick('not_a_real_job', { pool }), null);
});

test('mirror: the §22 sync turns the derived number into manual_inventory.quantity, one SKU at a time', { skip: SKIP }, async () => {
    await ensureFixtures();
    const skuA = await newSku(50);        // the one the mirror will correct
    const skuB = await newSku(70);        // the control that must never move
    await ledgerDb.move(pool, { skuKey: skuA, type: 'INWARD', qty: 10, to: { location: await locId('P6-A'), bucket: 'Sellable' }, actor: 'recv', idempotencyKey: `mir1:${skuA}` });
    await ledgerDb.move(pool, { skuKey: skuB, type: 'INWARD', qty: 20, to: { location: await locId('P6-A'), bucket: 'Sellable' }, actor: 'recv', idempotencyKey: `mir1:${skuB}` });

    // 1. Flags off (the production state today) — the number does not move.
    assert.equal(await legacyQty(skuA), 50);
    const off = await mirror.syncSellable(pool, { skuKeys: [skuA, skuB] });
    assert.equal(off.enabled, false);
    assert.equal(off.written, 0);
    assert.equal(await legacyQty(skuA), 50, 'a scheduled tick with the flag off cannot rewrite live stock');

    // 2. A dry run shows exactly what the cutover would do.
    const preview = await mirror.syncSellable(pool, { skuKeys: [skuA, skuB], dryRun: true });
    const forA = (rep) => rep.rows.find((r) => r.skuKey === skuA);
    assert.equal(forA(preview).before, 50);
    assert.equal(forA(preview).after, 8, 'max(0, 10 Sellable − 0 reserved − 2 buffer)');
    assert.equal(await legacyQty(skuA), 50, 'and a preview writes nothing');

    // 3. Enabled, but the blast-radius guard goes first.
    await settings.setSetting(pool, { key: 'wms_mirror_enabled', value: true, kind: 'boolean', actor: 'p6admin' });
    assert.equal(await settings.isMirrorEnabled(pool), true);
    const refused = await mirror.syncSellable(pool, { skuKeys: [skuA, skuB], maxSkus: 1 });
    assert.equal(refused.aborted, true);
    assert.match(refused.note, /blast-radius/);
    assert.equal(await legacyQty(skuA), 50, 'refusing means refusing, not writing half the list');

    // 4. The real write, scoped to one SKU. The control row is untouched.
    const wrote = await mirror.syncSellable(pool, { skuKeys: [skuA], actor: 'p6admin', reason: 'manual' });
    assert.equal(wrote.aborted, false);
    assert.equal(wrote.written, 1);
    assert.equal(await legacyQty(skuA), 8, 'the derived number is what Shopify and Zoho now read');
    assert.equal(await legacyQty(skuB), 70, 'a scoped run never touches another SKU');
    const log = await auditDb.listAudit(pool, { entity: 'manual_inventory', action: 'wms.inventory.mirror', limit: 20 });
    assert.ok(log.rows.some((r) => String(r.detail).includes(skuA)), 'the write is attributed and explained');

    // 5. An Active reservation lowers the number WITHOUT being a movement — this is
    //    exactly why the mirror is a job rather than a hook on ledger-db.move().
    await reservationsDb.reserveOrder(pool, { orderRef: `P6MIR-${PID}`, source: 'test', items: [{ skuKey: skuA, qty: 3 }], actor: 'p6packer' });
    const afterReserve = await mirror.deriveSellable(pool, { skuKeys: [skuA] });
    assert.equal(afterReserve[0].reserved, 3);
    assert.equal(afterReserve[0].after, 5);
    await mirror.syncSellable(pool, { skuKeys: [skuA], audit: false });
    assert.equal(await legacyQty(skuA), 5);

    // 6. A per-SKU buffer beats the default, and never goes below zero.
    await exec(`INSERT INTO wms_sku_planning (sku_key, shopify_buffer) VALUES ($1, 4) ON CONFLICT (sku_key) DO UPDATE SET shopify_buffer = 4`, [skuA]);
    const buffered = await mirror.deriveSellable(pool, { skuKeys: [skuA] });
    assert.equal(buffered[0].buffer, 4);
    assert.equal(buffered[0].after, 3, '10 − 3 reserved − 4 buffer');
    await exec(`UPDATE wms_sku_planning SET shopify_buffer = 40 WHERE sku_key = $1`, [skuA]);
    const floored = await mirror.deriveSellable(pool, { skuKeys: [skuA] });
    assert.equal(floored[0].after, 0, 'a buffer larger than stock yields 0, never a negative quantity');

    // 7. Turning the mirror back off stops the writes immediately (§23 rollback).
    await settings.setSetting(pool, { key: 'wms_mirror_enabled', value: false, kind: 'boolean', actor: 'p6admin' });
    await exec('UPDATE manual_inventory SET quantity = 50 WHERE sku_key = $1', [skuA]);
    const afterOff = await mirror.syncSellable(pool, { skuKeys: [skuA] });
    assert.equal(afterOff.written, 0);
    assert.equal(await legacyQty(skuA), 50, 'a flag flip is the whole rollback');

    const rec = await reconcile.reconcile(pool, { limit: 100000 });
    assert.equal(rec.differences.length, 0, 'mirroring left the ledger reconciled');
    await exec('DELETE FROM wms_sku_planning WHERE sku_key = $1', [skuA]);
});

test.after(async () => {
    if (!pool) return;
    try {
        if (TEMP_OPERATORS.length) {
            await exec(`DELETE FROM wms_supervisor_approvals WHERE approver = ANY($1)`, [TEMP_OPERATORS]);
            await exec(`DELETE FROM wms_stepup_throttle WHERE username = ANY($1)`, [TEMP_OPERATORS]);
            // wms_audit is deliberately NOT deleted: WMS invariant 2 makes it
            // append-only (the trigger refuses DELETE) so evidence cannot be
            // destroyed, and actor is a name, not a foreign key, so the operators
            // can still go. Their audit rows stay behind — in a disposable database
            // that is the correct end state for an audit trail.
            await exec(`DELETE FROM hub_operators WHERE username = ANY($1)`, [TEMP_OPERATORS]);
        }
    } catch (err) { console.warn('phase6 temp-operator cleanup failed:', err.message); }
    // ── scratch teardown ────────────────────────────────────────────────────
    // Every run of this file mints PID-keyed SKUs and packing sessions. Left in
    // place they grew manual_inventory past 600 rows, which silently pushed another
    // suite's fixture out of its own `ORDER BY sku_key LIMIT 500` baseline. This is
    // teardown of scratch data, not a business operation, so it disables the
    // append-only trigger the way the migration itself does — see wms-db-live.test.js.
    // One multi-statement call on one connection: session_replication_role is
    // per-session, so it would not survive the pool handing the next exec elsewhere.
    try {
        const sku = `p6-test-${PID}%`;
        const orders = [`P6-${PID}-%`, `P6SAFE-${PID}-%`];
        const like = (col) => orders.map((p) => `${col} LIKE '${p}'`).join(' OR ');
        const sess = `(SELECT id FROM wms_pack_sessions WHERE ${like('order_ref')})`;
        const exc = `(SELECT id FROM wms_exceptions WHERE ${like('order_ref')})`;
        const vid = `(SELECT id FROM wms_videos WHERE ${like('order_ref')})`;
        await exec(`
            SET session_replication_role = replica;
            DELETE FROM wms_supervisor_approvals WHERE exception_id IN ${exc};
            DELETE FROM wms_exceptions WHERE ${like('order_ref')};
            DELETE FROM wms_video_parts WHERE video_id IN ${vid};
            DELETE FROM wms_videos WHERE ${like('order_ref')};
            DELETE FROM wms_pack_scans WHERE ${like('order_ref')};
            DELETE FROM wms_pack_session_lines WHERE session_id IN ${sess};
            DELETE FROM wms_order_events WHERE ${like('order_ref')};
            DELETE FROM wms_movements WHERE session_id IN ${sess};
            DELETE FROM wms_pack_sessions WHERE ${like('order_ref')};
            DELETE FROM wms_stock_balances WHERE sku_key LIKE '${sku}';
            DELETE FROM wms_reservations WHERE sku_key LIKE '${sku}';
            DELETE FROM wms_movements WHERE sku_key LIKE '${sku}';
            DELETE FROM wms_stock_snapshot WHERE sku_key LIKE '${sku}';
            DELETE FROM wms_adjustments WHERE sku_key LIKE '${sku}';
            DELETE FROM wms_barcodes WHERE sku_key LIKE '${sku}';
            DELETE FROM wms_sku_planning WHERE sku_key LIKE '${sku}';
            DELETE FROM manual_inventory WHERE sku_key LIKE '${sku}';
            RESET session_replication_role;`);
    } catch (err) { console.warn('phase6 scratch cleanup failed:', err.message); }
    try { await restoreFlags(); } finally { await pool.end(); }
});
