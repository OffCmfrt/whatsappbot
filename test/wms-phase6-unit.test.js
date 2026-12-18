'use strict';

/**
 * WMS Phase 6 — no-database unit proofs for the storage adapter, the honest
 * integrations reporter and the route wiring. These run WITHOUT WMS_TEST_DB_URL,
 * so they always execute (the DB-backed lifecycle lives in wms-phase6.test.js).
 *
 * They lock in the two R2 safety promises the brief is emphatic about:
 *   • the mock backend is LOUD — every result is real:false / verified:'mock', so
 *     no code path can present a fake upload as a verified real one;
 *   • selecting 'r2' without credentials FAILS SAFE (throws) rather than silently
 *     degrading to the mock;
 *   • presigning is deterministic given a fixed timestamp, so the SigV4 logic is
 *     testable without any network.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const storage = require('../src/services/wms/videoStorage');
const integrations = require('../src/services/wms/integrations');
const wmsRoutes = require('../src/routes/wmsRoutes');

function withEnv(vars, fn) {
    const saved = {};
    for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { return fn(); }
    finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

// Same, but held open across awaits — a sync wrapper would restore the
// environment at the first `await` and the test would run unconfigured.
async function withEnvAsync(vars, fn) {
    const saved = {};
    for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { return await fn(); }
    finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

// ── backend selection ────────────────────────────────────────────────────────
test('storage backend defaults to the loud mock', () => {
    withEnv({ WMS_VIDEO_STORAGE: undefined }, () => {
        assert.equal(storage.currentBackend(), 'mock');
        const st = storage.status();
        assert.equal(st.real, false);
        assert.equal(st.backend, 'mock');
        assert.match(st.note, /not verified/i);
    });
});

test('r2 selected without credentials fails safe (throws), never degrades to mock', () => {
    withEnv({ WMS_VIDEO_STORAGE: 'r2', WMS_R2_ACCOUNT_ID: undefined, WMS_R2_BUCKET: undefined, WMS_R2_ACCESS_KEY_ID: undefined, WMS_R2_SECRET_ACCESS_KEY: undefined }, () => {
        assert.throws(() => storage.assertR2Configured(), (err) => err.code === 'WMS_VIDEO_STORAGE_UNCONFIGURED' && err.status === 503);
        assert.throws(() => storage.createUpload({ orderRef: 'O1', videoId: 1 }), (err) => err.code === 'WMS_VIDEO_STORAGE_UNCONFIGURED');
    });
});

// ── presigning is deterministic for a fixed clock ────────────────────────────
test('sigv4 presign is deterministic and short-lived for a fixed timestamp', () => {
    const cfg = { accountId: 'acct', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK' };
    const t = new Date('2026-12-05T10:00:00.000Z');
    const { amzDate, dateStamp } = storage.stamps(t);
    const a = storage.sigv4Presign({ cfg, method: 'PUT', key: 'pack/O1/1/part-00001', expiresSec: 900, amzDate, dateStamp });
    const b = storage.sigv4Presign({ cfg, method: 'PUT', key: 'pack/O1/1/part-00001', expiresSec: 900, amzDate, dateStamp });
    assert.equal(a, b, 'same inputs produce the identical URL (unit-testable signing)');
    assert.match(a, /acct\.r2\.cloudflarestorage\.com\/bkt\/pack\/O1\/1\/part-00001/);
    assert.match(a, /X-Amz-Signature=[0-9a-f]{64}/);
    assert.match(a, /X-Amz-Expires=900/);
});

// ── part integrity ───────────────────────────────────────────────────────────
test('acceptPart rejects a malformed hash and labels the mock as unverified', () => {
    assert.throws(() => storage.acceptPart({ sha256: 'not-a-hash', backend: 'mock' }), (e) => e.code === 'WMS_VIDEO_HASH_MISMATCH');
    const ok = storage.acceptPart({ sha256: 'A'.repeat(64), backend: 'mock', sizeBytes: 10 });
    assert.equal(ok.verified, 'mock', 'a mock verification is never claimed as a real byte match');
    assert.equal(ok.sha256, 'a'.repeat(64), 'the hash is lower-cased for the manifest');
});

test('completeUpload requires a contiguous 1..N part list', () => {
    assert.throws(() => storage.completeUpload({ backend: 'mock', parts: [{ partNo: 1, sha256: 'a'.repeat(64) }, { partNo: 3, sha256: 'c'.repeat(64) }] }),
        (e) => e.code === 'WMS_VIDEO_PART_MISSING');
    const r = storage.completeUpload({ backend: 'mock', parts: [{ partNo: 1, sha256: 'a'.repeat(64) }, { partNo: 2, sha256: 'b'.repeat(64) }] });
    assert.equal(r.partCount, 2);
    assert.match(r.manifestSha256, /^[0-9a-f]{64}$/);
});

test('a real r2 completion demands an ETag per part (never trusts an unverified upload)', () => {
    assert.throws(() => storage.completeUpload({ backend: 'r2', parts: [{ partNo: 1, sha256: 'a'.repeat(64) }] }),
        (e) => e.code === 'WMS_VIDEO_PART_UNVERIFIED');
});

// ── integrations report the truth, never a fake success ──────────────────────
test('integrations distinguish not_configured from credentials_present and never claim live without a probe', async () => {
    const snapshot = {
        SHOPIFY_SHOP_URL: process.env.SHOPIFY_SHOP_URL, SHOPIFY_ACCESS_TOKEN: process.env.SHOPIFY_ACCESS_TOKEN,
        ZOHO_CLIENT_ID: process.env.ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET: process.env.ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN: process.env.ZOHO_REFRESH_TOKEN,
        SHIPROCKET_EMAIL: process.env.SHIPROCKET_EMAIL, SHIPROCKET_PASSWORD: process.env.SHIPROCKET_PASSWORD,
        DELHIVERY_API_KEY: process.env.DELHIVERY_API_KEY, EKART_CLIENT_ID: process.env.EKART_CLIENT_ID, EKART_PASSWORD: process.env.EKART_PASSWORD,
        WMS_VIDEO_STORAGE: process.env.WMS_VIDEO_STORAGE
    };
    try {
        process.env.SHOPIFY_SHOP_URL = 'shop.myshopify.com'; process.env.SHOPIFY_ACCESS_TOKEN = 'tok';
        delete process.env.ZOHO_CLIENT_ID;
        delete process.env.WMS_VIDEO_STORAGE;
        const out = await integrations.integrationStatus(null);
        const shopify = out.items.find((i) => i.name === 'Shopify');
        const zoho = out.items.find((i) => i.name === 'Zoho Books');
        assert.equal(shopify.state, 'credentials_present');
        assert.equal(shopify.liveVerified, false, 'presence of credentials is NOT reported as a live handshake');
        assert.equal(zoho.state, 'not_configured');
        const r2 = out.items.find((i) => i.name === 'Cloudflare R2 (video)');
        assert.equal(r2.state, 'mock_backend');
        assert.equal(r2.real, false, 'the mock storage is disclosed on the Integrations screen');
    } finally {
        for (const [k, v] of Object.entries(snapshot)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
});

test('integrations mark a probe that throws as probe_failed, never as success', async () => {
    const out = await integrations.integrationStatus(null, {
        probes: { Shopify: async () => { throw new Error('network down'); } }
    });
    const shopify = out.items.find((i) => i.name === 'Shopify');
    assert.equal(shopify.state, 'probe_failed');
    assert.equal(shopify.liveVerified, false);
    assert.match(shopify.detail, /network down/);
});

// ── route wiring ─────────────────────────────────────────────────────────────
test('every Phase 6 screen is backed by real routes on the WMS router', () => {
    const routes = wmsRoutes.describeRoutes(wmsRoutes).join('\n');
    for (const frag of [
        'POST /api/admin/wms/stations',
        'POST /api/admin/wms/packing/start',
        'POST /api/admin/wms/packing/scan',
        'POST /api/admin/wms/packing/complete',
        'POST /api/admin/wms/packing/abort',
        'POST /api/admin/wms/packing/poll',
        'POST /api/admin/wms/exceptions',
        'POST /api/admin/wms/exceptions/:id/resolve',
        'POST /api/admin/wms/videos/start',
        'POST /api/admin/wms/videos/part',
        'POST /api/admin/wms/videos/view',
        'GET /api/admin/wms/users',
        'POST /api/admin/wms/users/role',
        'GET /api/admin/wms/roles',
        'GET /api/admin/wms/performance/packers',
        'GET /api/admin/wms/integrations'
    ]) {
        assert.ok(routes.includes(frag), `missing route: ${frag}`);
    }
});

// ── §22 retention purge: a SCHEDULE deletes, an endpoint never does ─────────
test('the mock deleteObject makes no network call and never claims a real deletion', async () => {
    let called = 0;
    const r = await storage.deleteObject({ key: 'pack/O1/1/part-00001', backend: 'mock', fetchImpl: () => { called += 1; return Promise.resolve({ ok: true, status: 200 }); } });
    assert.equal(called, 0, 'mock footage was never uploaded, so there is nothing to destroy');
    assert.equal(r.real, false);
    assert.equal(r.deleted, 'mock', 'the result says mock in the value, not just in a flag');
});

test('the r2 deleteObject signs one short-lived DELETE and treats 404 as done', async () => {
    await withEnvAsync({ WMS_VIDEO_STORAGE: 'r2', WMS_R2_ACCOUNT_ID: 'acct', WMS_R2_BUCKET: 'bkt', WMS_R2_ACCESS_KEY_ID: 'AK', WMS_R2_SECRET_ACCESS_KEY: 'SK' }, async () => {
        const seen = [];
        const ok = await storage.deleteObject({ key: 'pack/O1/1/video.webm', backend: 'r2', fetchImpl: (url, init) => { seen.push({ url, init }); return Promise.resolve({ ok: true, status: 204 }); } });
        assert.equal(ok.real, true, 'a real delete is reported as real');
        assert.equal(ok.deleted, true);
        assert.equal(seen[0].init.method, 'DELETE');
        assert.match(seen[0].url, /acct\.r2\.cloudflarestorage\.com\/bkt\/pack\/O1\/1\/video\.webm/);
        assert.match(seen[0].url, /X-Amz-Signature=[0-9a-f]{64}/);
        assert.match(seen[0].url, /X-Amz-Expires=300/, 'the destroy URL is short-lived like every other signature');

        const missing = await storage.deleteObject({ key: 'pack/O1/1/part-00002', backend: 'r2', fetchImpl: () => Promise.resolve({ ok: false, status: 404 }) });
        assert.equal(missing.deleted, true, '404 upstream already means the retention goal is met (idempotent)');

        await assert.rejects(() => storage.deleteObject({ key: 'pack/O1/1/part-00003', backend: 'r2', fetchImpl: () => Promise.resolve({ ok: false, status: 500 }) }),
            (e) => e.code === 'WMS_VIDEO_PURGE_FAILED' && e.status === 502, 'a refused delete must surface so the rows are kept for the retry');
    });
});

test('deleteObject without credentials fails safe instead of deleting nothing quietly', async () => {
    await withEnvAsync({ WMS_VIDEO_STORAGE: 'r2', WMS_R2_ACCOUNT_ID: undefined, WMS_R2_BUCKET: undefined, WMS_R2_ACCESS_KEY_ID: undefined, WMS_R2_SECRET_ACCESS_KEY: undefined }, async () => {
        await assert.rejects(() => storage.deleteObject({ key: 'pack/O1/1/part-00001', backend: 'r2' }),
            (e) => e.code === 'WMS_VIDEO_STORAGE_UNCONFIGURED');
        await assert.rejects(() => storage.deleteObject({ backend: 'mock' }), (e) => e.code === 'WMS_VIDEO_KEY_MISSING');
    });
});

test('the purge schedule is hourly, importable without a database, and wired into the server', () => {
    const cron = require('../src/services/wms/videoRetentionCron');
    assert.equal(cron.SCHEDULE, '0 * * * *', 'plan §22: Video purge | hourly');
    assert.equal(typeof cron.init, 'function');
    assert.equal(typeof cron.runOnce, 'function');
    // The pool is taken inside runOnce, so importing the job cannot open one.
    const cronSrc = require('fs').readFileSync(require.resolve('../src/services/wms/videoRetentionCron'), 'utf8');
    assert.ok(!/^const db = require/m.test(cronSrc), 'no database pool at import time');
    assert.match(cronSrc, /async function runOnce[\s\S]{0,400}require\('\.\.\/\.\.\/database\/db'\)/, 'the pool is resolved lazily, per run');
    const serverSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
    assert.match(serverSrc, /wmsVideoRetentionCron\.init\(\)/, 'the job is started with the other crons');
});

test('runOnce delegates to purgeExpired as the scheduler, capped at one batch', async () => {
    const videosDb = require('../src/services/wms/videos-db');
    const cron = require('../src/services/wms/videoRetentionCron');
    const original = videosDb.purgeExpired;
    const calls = [];
    videosDb.purgeExpired = async (pool, opts) => { calls.push({ pool, opts }); return { scanned: 0, purged: 0, skipped: 0, failed: 0, objects: 0, orders: [] }; };
    // A pool that answers. Passing an object with no query() used to leave a
    // "Could not record WMS job run: dbPool.query is not a function" line in the
    // suite output. That warning was jobs.recordRun failing soft exactly as
    // documented (a run ledger is a report, never a gate) — the defect was here, in
    // a test that handed over a non-pool and then asserted nothing about the
    // bookkeeping the cron had started doing on every tick.
    const sqlLog = [];
    const fakePool = { __fake: true, query: async (sql, params) => { sqlLog.push({ sql, params }); return { rows: [] }; } };
    try {
        await cron.runOnce({ pool: fakePool, now: new Date('2026-12-05T10:00:00.000Z') });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].pool, fakePool, 'the job runs on the WMS pool, never a second one');
        assert.equal(calls[0].opts.actor, 'scheduler', 'the audit actor names the job, not a person');
        assert.equal(calls[0].opts.limit, cron.BATCH);
        assert.ok(calls[0].opts.now instanceof Date);

        const booked = sqlLog.filter((q) => /wms_job_runs/.test(q.sql));
        assert.equal(booked.length, 1, 'the purge reports its own tick into the shared §22 run ledger');
        assert.equal(booked[0].params[0], 'video_purge', 'under the §22 job name');
        assert.equal(booked[0].params[3], 'ok', 'a clean batch books ok, not a silent skip');
        assert.match(booked[0].params[4], /Purged 0 video\(s\)/, 'with one sentence an operator can read');
        assert.match(booked[0].params[4], /scanned 0\./, 'the sentence names the batch it looked at');
        const counters = JSON.parse(booked[0].params[5]);
        assert.deepEqual(Object.keys(counters).sort(), ['failed', 'objects', 'purged', 'skipped'], 'the counters /health reads back are the four the purge can report');
        assert.equal(counters.purged, 0);
    } finally { videosDb.purgeExpired = original; }
});

test('record:false books no run-ledger row, so a tick counted by jobs.js is not counted twice', async () => {
    const videosDb = require('../src/services/wms/videos-db');
    const cron = require('../src/services/wms/videoRetentionCron');
    const original = videosDb.purgeExpired;
    const sqlLog = [];
    const fakePool = { query: async (sql, params) => { sqlLog.push({ sql, params }); return { rows: [] }; } };
    videosDb.purgeExpired = async () => ({ scanned: 1, purged: 1, skipped: 0, failed: 0, objects: 2, orders: ['O1'] });
    try {
        await cron.runOnce({ pool: fakePool, record: false, now: new Date('2026-12-05T11:00:00.000Z') });
        assert.equal(sqlLog.filter((q) => /wms_job_runs/.test(q.sql)).length, 0, 'the caller owns the ledger row');
    } finally { videosDb.purgeExpired = original; }
});

test('no route can purge footage (§10.3), only the schedule can', () => {
    const routes = wmsRoutes.describeRoutes(wmsRoutes).join('\n');
    assert.ok(!/purge|delete/i.test(routes), 'the WMS router exposes no delete/purge endpoint');
});

// §7 audit finding 4 (storage layer): empty / incomplete / non-contiguous
// manifests are refused here too, so a zero-part video can never be sealed as
// 'Completed' even if a caller bypassed the DB check. Pure function — runs with
// no database, so this always executes.
test('storage.completeUpload refuses empty and non-contiguous manifests (422)', () => {
    const empty = (() => { try { storage.completeUpload({ backend: 'mock', parts: [] }); return null; } catch (e) { return e; } })();
    assert.ok(empty && empty.code === 'WMS_VIDEO_EMPTY_MANIFEST', 'an empty manifest must be rejected');
    assert.equal(empty.status, 422, 'storage-layer rejection is a 422');
    const gaps = (() => { try { storage.completeUpload({ backend: 'mock', parts: [{ partNo: 1, etag: 'a', sha256: 'x'.repeat(64) }, { partNo: 3, etag: 'b', sha256: 'y'.repeat(64) }] }); return null; } catch (e) { return e; } })();
    assert.ok(gaps && /^WMS_/.test(String(gaps.code)), 'a non-contiguous manifest (1,3) must be rejected');
});
