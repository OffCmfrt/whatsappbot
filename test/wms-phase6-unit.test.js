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
