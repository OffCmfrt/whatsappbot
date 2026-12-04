'use strict';

/**
 * WMS Phase 3 — the /counts API over real HTTP against an injected fake service.
 *
 * The real-Postgres suite proves the lifecycle; this file proves only the route
 * contract, which is where the Phase 3 safety promises live:
 *
 *   • counting (scan/shelf/submit) is gated by count.run but NOT by the ledger
 *     flag — a shelf can be counted while wms_ledger_enabled is off, because
 *     recording a read changes no live stock;
 *   • approval IS gated by the ledger flag (503 while off) AND by count.approve;
 *   • a viewer/receiver cannot approve, a receiver cannot be silently escalated;
 *   • WMS error codes (scan key required, empty count) pass through untouched.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { createRouter } = require('../src/routes/wmsRoutes');
const wmsDb = require('../src/services/wms/wmsDb');

const BASE_SETTINGS = { default_buffer: 2, wms_ledger_enabled: false, wms_mirror_enabled: false };

function identityPool(role) {
    const who = role || 'receiver';
    return {
        calls: [],
        async query(sql, params) {
            this.calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
            if (/FROM hub_operators/.test(sql)) return { rows: [{ id: 5, username: 'sarvesh', wms_role: who, wms_status: 'Active', is_active: true }] };
            return { rows: [] };
        },
        async connect() { return { query: async () => ({ rows: [] }), release() { } }; }
    };
}

// A counts service double that records the calls each route should make.
function fakeCounts(over = {}) {
    return Object.assign({
        createSession: async () => ({ id: 7, no: 'CNT-00007', kind: 'Cycle', state: 'Open', blind: true }),
        selectShelf: async () => ({ id: 9, code: 'TST-A', kind: 'Storage' }),
        scan: async () => ({ skuKey: 'o197-black-m', barcode: 'OFC0000001234', locationId: 9, line: { counted: 1 } }),
        removeOne: async () => ({ counted: 0, final: 0 }),
        submit: async () => ({ id: 7, no: 'CNT-00007', state: 'Submitted' }),
        recount: async () => ({ counted: 1, recount: 4, final: 4 }),
        approve: async () => ({ session: { id: 7, no: 'CNT-00007', kind: 'Cycle', state: 'Approved' }, movements: 0, adjustmentsQueued: 1 }),
        reject: async () => ({ id: 7, no: 'CNT-00007', state: 'Rejected' }),
        getCount: async () => ({ session: { id: 7, no: 'CNT-00007', state: 'Open', blind: true }, lines: [], ghosts: [] }),
        listSessions: async () => ([{ id: 7, no: 'CNT-00007', state: 'Open' }])
    }, over);
}

function buildApp(opts = {}) {
    const pool = identityPool(opts.role);
    const settingsStub = Object.assign({}, opts.settings);
    const setSettingCalls = [];
    const router = createRouter(Object.assign({
        pool,
        verifyToken: (req, res, next) => {
            if (opts.token === false) return res.status(401).json({ success: false, error: 'No token' });
            req.admin = opts.admin || { role: 'operator', operatorId: 5, username: 'sarvesh', permissions: [] };
            next();
        },
        hasPermission: () => true,
        logOperatorActivity: () => { },
        isMissingTable: wmsDb.isMissingTable,
        settings: {
            DEFAULTS: BASE_SETTINGS,
            loadSettings: async () => Object.assign({}, BASE_SETTINGS, settingsStub),
            setSetting: async (p, arg) => { setSettingCalls.push(arg); return { key: arg.key, value: arg.value }; }
        },
        countsDb: fakeCounts(opts.counts)
    }, opts.deps || {}));
    const app = express();
    app.use(express.json());
    app.use('/api/admin/wms', router);
    return { app, pool, setSettingCalls };
}

async function call(opts, method, path, body) {
    const built = buildApp(opts);
    const server = http.createServer(built.app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/wms${path}`, {
            method,
            headers: body ? { 'content-type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined
        });
        return { status: res.status, json: await res.json(), built };
    } finally {
        await new Promise((r) => server.close(r));
    }
}

// ── authentication ─────────────────────────────────────────────────────────

test('every count route is behind the token check', async () => {
    for (const [m, p] of [['GET', '/counts'], ['POST', '/counts'], ['POST', '/counts/7/scan'], ['POST', '/counts/7/approve']]) {
        const { status } = await call({ token: false }, m, p, m === 'POST' ? {} : undefined);
        assert.equal(status, 401, `${m} ${p}`);
    }
});

// ── permission gating ──────────────────────────────────────────────────────

test('a viewer role is refused the count verb outright', async () => {
    const res = await call({
        role: 'viewer',
        counts: { createSession: async () => { throw new Error('must not be reached'); } }
    }, 'POST', '/counts', { kind: 'Cycle' });
    assert.equal(res.status, 403, 'count.run is not held by a viewer');
    assert.equal(res.json.code, 'WMS_FORBIDDEN');
    assert.match(res.json.error, /viewer/);
});

test('a receiver may scan but not approve', async () => {
    // identityPool answers receiver for the operator.
    const scan = await call({}, 'POST', '/counts/7/scan', { barcode: 'OFC0000001234' });
    assert.equal(scan.status, 200, 'count.run lets a receiver record a read');
    const approve = await call({}, 'POST', '/counts/7/approve', {});
    assert.equal(approve.status, 403, 'count.approve is not held by a receiver');
    assert.equal(approve.json.code, 'WMS_FORBIDDEN');
});

// ── the production ledger flag, applied only where stock moves ─────────────

test('scanning works with the ledger OFF, because a read changes no stock', async () => {
    const res = await call({ settings: { wms_ledger_enabled: false } }, 'POST', '/counts/7/scan', { barcode: 'OFC0000001234' });
    assert.equal(res.status, 200, 'a count may be taken while the ledger flag is off (§7 / requirement 7)');
});

test('approval answers 503 while the ledger flag is off', async () => {
    const res = await call({ admin: { role: 'admin', username: 'root' }, settings: { wms_ledger_enabled: false } }, 'POST', '/counts/7/approve', {});
    assert.equal(res.status, 503);
    assert.equal(res.json.code, 'WMS_LEDGER_DISABLED', 'no count may move live stock until the flag is raised');
});

test('a go-live approval turns count mode off as part of itself (§7.1/§7.4)', async () => {
    const opts = {
        admin: { role: 'admin', username: 'root' },
        settings: { wms_ledger_enabled: true, count_mode: true },
        counts: { approve: async () => ({ session: { no: 'CNT-00001', kind: 'GoLive', state: 'Approved' }, movements: 3, adjustmentsQueued: 0 }) }
    };
    const built = buildApp(opts);
    const server = http.createServer(built.app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/wms/counts/1/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        assert.equal(res.status, 200);
        assert.equal(built.setSettingCalls.length, 1, 'approving a go-live count disables count mode');
        assert.equal(built.setSettingCalls[0].key, 'count_mode');
        assert.equal(built.setSettingCalls[0].value, false);
    } finally { await new Promise((r) => server.close(r)); }
});

test('a cycle approval leaves count mode alone', async () => {
    const res = await call({
        admin: { role: 'admin', username: 'root' },
        settings: { wms_ledger_enabled: true },
        counts: { approve: async () => ({ session: { no: 'CNT-00001', kind: 'Cycle', state: 'Approved' }, movements: 0, adjustmentsQueued: 1 }) }
    }, 'POST', '/counts/1/approve', {});
    assert.equal(res.status, 200);
    assert.equal(res.built.setSettingCalls.length, 0, 'a cycle count never touches the count-mode flag');
});

// ── the error contract ─────────────────────────────────────────────────────

test('a scan forwards its event id and surfaces a service error with its WMS code', async () => {
    let forwarded = null;
    const res = await call({
        counts: { scan: async (poolArg, arg) => { forwarded = arg; throw Object.assign(new Error('missing scan id'), { code: 'WMS_SCAN_KEY_REQUIRED', status: 422 }); } }
    }, 'POST', '/counts/7/scan', { barcode: 'OFC0000001234', idempotencyKey: 'evt-123' });
    assert.equal(res.status, 422);
    assert.equal(res.json.code, 'WMS_SCAN_KEY_REQUIRED', 'the error contract passes through untouched');
    assert.equal(forwarded.idempotencyKey, 'evt-123', 'the route hands the event id to the service (§7.2 retry safety)');
});

test('an empty count on submit answers 422 with its code', async () => {
    const res = await call({
        counts: { submit: async () => { throw Object.assign(new Error('nothing counted'), { code: 'WMS_EMPTY_COUNT', status: 422 }); } }
    }, 'POST', '/counts/7/submit', {});
    assert.equal(res.status, 422);
    assert.equal(res.json.code, 'WMS_EMPTY_COUNT');
});

test('a rejected self-approval of a go-live count keeps its 403 code', async () => {
    const res = await call({
        admin: { role: 'admin', username: 'root' },
        settings: { wms_ledger_enabled: true },
        counts: { approve: async () => { throw Object.assign(new Error('second person required'), { code: 'WMS_GOLIVE_SELF_APPROVAL', status: 403 }); } }
    }, 'POST', '/counts/7/approve', {});
    assert.equal(res.status, 403);
    assert.equal(res.json.code, 'WMS_GOLIVE_SELF_APPROVAL');
});

// ── wiring ─────────────────────────────────────────────────────────────────

test('the count routes are advertised in the published route table', () => {
    const wmsRoutes = require('../src/routes/wmsRoutes');
    const listed = wmsRoutes.describeRoutes(wmsRoutes);
    assert.ok(listed.includes('POST /api/admin/wms/counts'), 'the count collection is published');
    assert.ok(listed.includes('POST /api/admin/wms/counts/:id/scan'), 'the scan endpoint is published');
    assert.ok(listed.includes('POST /api/admin/wms/counts/:id/approve'), 'the approve endpoint is published');
});
