'use strict';

/**
 * WMS Phase 1 — the API, over real HTTP.
 *
 * The router is built by a factory, so these tests boot an actual Express server
 * on an ephemeral port and drive it with fetch(). Nothing is mocked at the
 * transport layer: what is injected is only the database and the operator
 * identity. That makes the three Phase 1 safety promises testable as behaviour
 * rather than as comments:
 *
 *   • an unauthenticated caller gets 401 on every route,
 *   • a WMS role that lacks the verb gets 403, never a silent pass,
 *   • every write gets 503 while wms_ledger_enabled is false,
 *
 * plus the error contract: clients see WMS codes, never Postgres messages.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const wmsRoutes = require('../src/routes/wmsRoutes');
const { createRouter } = wmsRoutes;
const wmsDb = require('../src/services/wms/wmsDb');

const BASE_SETTINGS = {
    default_buffer: 2,
    wms_ledger_enabled: false,
    wms_mirror_enabled: false
};

/** A pool that only answers the hub_operators lookup unless told otherwise. */
function identityPool(row) {
    return {
        calls: [],
        async query(sql, params) {
            this.calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
            if (/FROM hub_operators/.test(sql)) return { rows: row ? [row] : [] };
            return { rows: [] };
        },
        async connect() {
            return { query: async () => ({ rows: [] }), release() { } };
        }
    };
}

const ACTIVE_OPERATOR = { id: 5, username: 'sarvesh', wms_role: 'viewer', wms_status: 'Active', is_active: true };

function buildApp(opts = {}) {
    const settingsStub = Object.assign({}, opts.settings);
    const pool = opts.pool || identityPool(Object.assign({}, ACTIVE_OPERATOR, opts.operator || {}));
    const router = createRouter(Object.assign({
        pool,
        verifyToken: (req, res, next) => {
            if (opts.token === false) return res.status(401).json({ success: false, error: 'No token provided' });
            req.admin = opts.admin || { role: 'operator', operatorId: 5, username: 'sarvesh', permissions: [] };
            next();
        },
        hasPermission: () => true,
        logOperatorActivity: () => { },
        isMissingTable: wmsDb.isMissingTable,
        settings: {
            DEFAULTS: BASE_SETTINGS,
            loadSettings: async () => Object.assign({}, BASE_SETTINGS, settingsStub),
            setSetting: async () => ({ key: 'x', value: 'y', kind: 'string' })
        }
    }, opts.deps || {}));

    const app = express();
    app.use(express.json());
    app.use('/api/admin/wms', router);
    return { app, pool };
}

async function call(opts, method, path, body) {
    const { app, pool } = buildApp(opts);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/wms${path}`, {
            method,
            headers: body ? { 'content-type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined
        });
        const json = await res.json();
        return { status: res.status, json, pool };
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

/** A dep that fails in a controlled way, to pin the error contract. */
function throwingDeps(err, over = {}) {
    return Object.assign({
        ledgerDb: {
            move: async () => { throw err; },
            getStockOverview: async () => { throw err; },
            getStockView: async () => { throw err; },
            getLedgerPage: async () => { throw err; },
            openingBaseline: async () => { throw err; }
        },
        reservationsDb: {
            listActiveReservations: async () => { throw err; },
            reserveOrder: async () => { throw err; },
            startPacking: async () => { throw err; },
            completePacking: async () => { throw err; },
            abortPacking: async () => { throw err; },
            cancelOrder: async () => { throw err; }
        },
        locationsDb: { listLocations: async () => { throw err; }, getLocation: async () => { throw err; } },
        reconcile: { reconcile: async () => { throw err; }, getShadowDivergences: async () => { throw err; }, reconcileReservations: async () => { throw err; } },
        identity: { normalizeSkuKey: (k) => String(k).toLowerCase() }
    }, over);
}

// ── authentication ─────────────────────────────────────────────────────────

test('every WMS route is behind the token check, including the health probe', async () => {
    for (const [method, path] of [['GET', '/status'], ['GET', '/skus'], ['POST', '/ledger/move'], ['GET', '/'], ['GET', '/permissions/matrix']]) {
        const { status } = await call({ token: false }, method, path, method === 'POST' ? {} : undefined);
        assert.equal(status, 401, `${method} ${path} answered ${status} without a token`);
    }
});

test('the operator identity is loaded from hub_operators, not trusted from the token', async () => {
    const res = await call({ operator: { wms_role: 'receiver' } }, 'GET', '/permissions/matrix');
    assert.equal(res.status, 200);
    assert.equal(res.json.me.wmsRole, 'receiver');
    assert.ok(res.pool.calls.some((c) => /FROM hub_operators WHERE id = \$1/.test(c.sql)),
        'the role must be re-read so a revocation takes effect immediately');
});

test('a revoked operator account is refused even with a still-valid token', async () => {
    const res = await call({ operator: { is_active: false } }, 'GET', '/skus');
    assert.equal(res.status, 403);
    assert.equal(res.json.code, 'WMS_ACCOUNT_INACTIVE');
});

test('an operator row that has disappeared is refused rather than treated as an admin', async () => {
    const res = await call({ pool: identityPool(null) }, 'GET', '/skus');
    assert.equal(res.status, 403);
    assert.equal(res.json.code, 'WMS_ACCOUNT_INACTIVE');
});

// ── the permission matrix, enforced ────────────────────────────────────────

test('a viewer may read the stock table', async () => {
    const res = await call(
        { settings: { wms_ledger_enabled: true }, deps: { ledgerDb: { getStockOverview: async () => ({ rows: [{ skuKey: 'o197-black-m', sellable: 4 }] }) } } },
        'GET', '/skus');
    assert.equal(res.status, 200);
    assert.equal(res.json.items[0].skuKey, 'o197-black-m');
});

test('a viewer may not record a ledger movement', async () => {
    const res = await call({
        settings: { wms_ledger_enabled: true },
        deps: { ledgerDb: { move: async () => { throw new Error('must not be reached'); } } }
    }, 'POST', '/ledger/move', { skuKey: 'o197-black-m', type: 'ADJUSTMENT', qty: 1 });
    assert.equal(res.status, 403);
    assert.equal(res.json.code, 'WMS_FORBIDDEN');
    assert.match(res.json.error, /viewer/);
});

test('a packer may pack but may not seed the opening balance', async () => {
    const packer = { operator: { wms_role: 'packer' }, settings: { wms_ledger_enabled: true } };
    const ok = await call(Object.assign({}, packer, {
        deps: { reservationsDb: { startPacking: async () => ({ picks: [] }) } }
    }), 'POST', '/reservations/pack-start', { orderRef: '55622', skuKey: 'o197-black-m', qty: 1 });
    assert.equal(ok.status, 200);

    const denied = await call(Object.assign({}, packer, {
        deps: { ledgerDb: { seedOpeningSellable: async () => { throw new Error('must not be reached'); } } }
    }), 'POST', '/ledger/seed-opening', {});
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, 'WMS_FORBIDDEN');
});

test('only an admin or warehouse manager may change a setting', async () => {
    const asReceiver = await call({ operator: { wms_role: 'receiver' } }, 'GET', '/settings');
    assert.equal(asReceiver.status, 403);

    const asManager = await call({
        admin: { role: 'admin', username: 'root' },
        deps: { settings: { DEFAULTS: BASE_SETTINGS, loadSettings: async () => BASE_SETTINGS, setSetting: async () => ({ key: 'default_buffer', value: '3', kind: 'number' }) } }
    }, 'PUT', '/settings/default_buffer', { value: 3 });
    assert.equal(asManager.status, 200);
});

test('the role is checked on every request, so a demotion applies on the next call', async () => {
    let role = 'warehouse_manager';
    const pool = {
        async query(sql, params) {
            if (/FROM hub_operators/.test(sql)) return { rows: [{ id: 5, username: 'sarvesh', wms_role: role, wms_status: 'Active', is_active: true }] };
            return { rows: [] };
        },
        async connect() { return { query: async () => ({ rows: [] }), release() { } }; }
    };
    const deps = { ledgerDb: { move: async () => ({ replayed: false, movement: { no: 1 }, totals: {}, changed: [] }) } };
    const body = { skuKey: 'o197-black-m', type: 'ADJUSTMENT', qty: 1, to: null, from: { location: 1, bucket: 'Sellable' } };

    const first = await call({ pool, deps, settings: { wms_ledger_enabled: true } }, 'POST', '/ledger/move', body);
    assert.equal(first.status, 201, 'a warehouse manager holds ledger.move');
    role = 'viewer';
    const second = await call({ pool, deps, settings: { wms_ledger_enabled: true } }, 'POST', '/ledger/move', body);
    assert.equal(second.status, 403, 'the same session is refused once the row changes');
});

// ── the production flag, enforced ──────────────────────────────────────────

test('every write answers 503 while the ledger flag is off, even for an admin', async () => {
    const writes = [
        ['/ledger/move', { skuKey: 'o197-black-m', type: 'ADJUSTMENT', qty: 1 }],
        ['/reservations', { orderRef: '55622', items: [{ skuKey: 'o197-black-m', qty: 1 }] }],
        ['/reservations/pack-start', { orderRef: '55622', skuKey: 'o197-black-m', qty: 1 }],
        ['/reservations/pack-complete', { orderRef: '55622', skuKey: 'o197-black-m', qty: 1 }],
        ['/reservations/abort', { orderRef: '55622' }],
        ['/reservations/cancel', { orderRef: '55622' }],
        ['/ledger/seed-opening', {}],
        ['/shadow/snapshot', {}],
        ['/locations', { code: 'R09-S01', type: 'Storage' }]
    ];
    const neverReached = async () => { throw new Error('a disabled ledger must short-circuit before the service layer'); };
    const deps = {
        ledgerDb: { move: neverReached, seedOpeningSellable: neverReached },
        reservationsDb: { reserveOrder: neverReached, startPacking: neverReached, completePacking: neverReached, abortPacking: neverReached, cancelOrder: neverReached },
        locationsDb: { createLocation: neverReached, setLocationStatus: neverReached },
        reconcile: { computeShadowSnapshot: neverReached }
    };
    for (const [path, body] of writes) {
        const res = await call({ admin: { role: 'admin', username: 'root' }, deps }, 'POST', path, body);
        assert.equal(res.status, 503, `POST ${path} returned ${res.status} with the flag off`);
        assert.equal(res.json.code, 'WMS_LEDGER_DISABLED', `POST ${path}`);
    }
});

test('reads keep working with the ledger off, which is what shadow mode needs', async () => {
    const deps = {
        ledgerDb: {
            getStockOverview: async () => ({ rows: [] }),
            getStockView: async () => ({ physical: 0, available: 0, shopify: 0 }),
            getLocationBalances: async () => ([]),
            getLedgerPage: async () => ({ rows: [], total: 0 }),
            openingBaseline: async () => ({ rows: [], skus: 0 })
        },
        reservationsDb: { listActiveReservations: async () => [] },
        locationsDb: { listLocations: async () => [], getLocation: async () => ({ code: 'PACK-1' }) },
        reconcile: { reconcile: async () => ({ ok: true, differences: [] }), getShadowDivergences: async () => ({ rows: [] }), reconcileReservations: async () => ({ stale: [] }) },
        identity: { normalizeSkuKey: (k) => String(k).toLowerCase(), resolveSkuId: async () => 4171, resolveLocationId: async () => ({ id: 1, code: 'PACK-1' }) }
    };
    for (const path of ['/skus', '/skus/o197-black-m', '/skus/o197-black-m/ledger', '/locations', '/locations/PACK-1', '/ledger/reconcile', '/ledger/baseline', '/shadow/divergences', '/shadow/reservations', '/status']) {
        const res = await call({ admin: { role: 'admin', username: 'root' }, deps }, 'GET', path);
        assert.equal(res.status, 200, `GET ${path} was blocked by a disabled ledger`);
    }
});

test('status advertises both flags and the Phase 1 production promise', async () => {
    const res = await call({ admin: { role: 'admin', username: 'root' } }, 'GET', '/status');
    assert.equal(res.status, 200);
    assert.equal(res.json.flags.wms_ledger_enabled, false);
    assert.equal(res.json.flags.wms_mirror_enabled, false, 'a mirror without a ledger is reported as off');
    assert.equal(res.json.productionSafety.writesToManualInventory, false);
    assert.equal(res.json.productionSafety.cutoverRequiresSeparateApproval, true);
});

test('the mirror flag cannot read as on unless the ledger flag is on too', async () => {
    // The route recomputes the pair exactly as settings.isMirrorEnabled does.
    const res = await call({
        admin: { role: 'admin', username: 'root' },
        settings: { wms_mirror_enabled: true, wms_ledger_enabled: false }
    }, 'GET', '/status');
    assert.equal(res.json.flags.wms_mirror_enabled, false);
});

// ── the error contract ─────────────────────────────────────────────────────

test('a short-stock conflict surfaces as 409 with its WMS code', async () => {
    const err = Object.assign(new Error('1|Sellable holds only 2 unit(s); cannot remove 5.'), { code: 'WMS_SHORT_STOCK', status: 409 });
    const res = await call({
        admin: { role: 'admin', username: 'root' },
        settings: { wms_ledger_enabled: true },
        deps: throwingDeps(err)
    }, 'POST', '/ledger/move', { skuKey: 'o197-black-m', type: 'ADJUSTMENT', qty: 5 });
    assert.equal(res.status, 409);
    assert.equal(res.json.code, 'WMS_SHORT_STOCK');
    assert.match(res.json.error, /holds only 2 unit/);
});

test('a missing schema answers 503 with instructions, not a stack trace', async () => {
    const err = Object.assign(new Error('relation "wms_movements" does not exist'), { code: '42P01' });
    const res = await call({
        admin: { role: 'admin', username: 'root' },
        settings: { wms_ledger_enabled: true },
        deps: throwingDeps(err)
    }, 'POST', '/ledger/move', { skuKey: 'o197-black-m', type: 'ADJUSTMENT', qty: 1 });
    assert.equal(res.status, 503);
    assert.equal(res.json.code, 'WMS_SCHEMA_MISSING');
    assert.match(res.json.error, /add_wms_ledger\.sql/);
});

test('an unexpected failure never leaks the database message to the browser', async () => {
    const res = await call({
        admin: { role: 'admin', username: 'root' },
        settings: { wms_ledger_enabled: true },
        deps: throwingDeps(new Error('connect ECONNREFUSED 10.112.0.42:5432 password authentication failed for "postgres"'))
    }, 'POST', '/ledger/move', { skuKey: 'o197-black-m', type: 'ADJUSTMENT', qty: 1 });
    assert.equal(res.status, 500);
    assert.equal(res.json.code, 'WMS_INTERNAL');
    assert.doesNotMatch(JSON.stringify(res.json), /ECONNREFUSED|postgres|10\.112\.0\.42/, 'host, port and role must stay server-side');
});

test('a malformed sku key is rejected before the database is asked', async () => {
    const res = await call({ admin: { role: 'admin', username: 'root' } }, 'GET', '/reservations/active');
    assert.equal(res.status, 422);
    assert.equal(res.json.code, 'WMS_BAD_REQUEST');
});

// ── the wiring, checked as behaviour ───────────────────────────────────────

test('the operator that made the change is forwarded as the ledger actor', async () => {
    let seen = null;
    const res = await call({
        operator: { wms_role: 'warehouse_manager' },
        settings: { wms_ledger_enabled: true },
        deps: { ledgerDb: { move: async (pool, input) => { seen = input; return { replayed: false, movement: { no: 12 }, totals: {}, changed: [] }; } } }
    }, 'POST', '/ledger/move', { skuKey: 'O197-Black-M', type: 'ADJUSTMENT', qty: 2 });
    assert.equal(res.status, 201);
    assert.equal(seen.actor, 'sarvesh', 'audit is attributed to the person, not to "system"');
    assert.equal(seen.actorRole, 'warehouse_manager');
});

test('a replayed movement answers 200 while a fresh one answers 201', async () => {
    const stub = (replayed) => ({
        admin: { role: 'admin', username: 'root' },
        settings: { wms_ledger_enabled: true },
        deps: { ledgerDb: { move: async () => ({ replayed, movement: { no: 12 }, totals: {}, changed: [] }) } }
    });
    const body = { skuKey: 'o197-black-m', type: 'ADJUSTMENT', qty: 1 };
    assert.equal((await call(stub(false), 'POST', '/ledger/move', body)).status, 201);
    assert.equal((await call(stub(true), 'POST', '/ledger/move', body)).status, 200);
});

test('the published route table is the router that is actually mounted', () => {
    const listed = wmsRoutes.describeRoutes(wmsRoutes);
    assert.ok(listed.length >= 20, 'the Phase 1 API must publish its endpoint inventory');
    assert.ok(listed.every((line) => line.includes('/api/admin/wms')), 'every route carries the mount prefix');
    assert.ok(listed.includes('POST /api/admin/wms/ledger/move'));
    assert.ok(listed.includes('GET /api/admin/wms/status'));
    assert.ok(!listed.some((line) => /^DELETE/.test(line)), 'Phase 1 exposes no delete verb — the ledger is append-only');
});

test('a duplicate location code is reported as a conflict rather than a crash', async () => {
    const res = await call({
        admin: { role: 'admin', username: 'root' },
        settings: { wms_ledger_enabled: true },
        deps: {
            locationsDb: {
                createLocation: async () => {
                    throw Object.assign(new Error('Location "R01-S01" already exists.'), { code: 'WMS_DUPLICATE', status: 409 });
                }
            }
        }
    }, 'POST', '/locations', { code: 'R01-S01', type: 'Storage' });
    assert.equal(res.status, 409);
    assert.equal(res.json.code, 'WMS_DUPLICATE');
});

test('health reports the API version the dashboard can pin against', async () => {
    const res = await call({ admin: { role: 'admin', username: 'root' } }, 'GET', '/health');
    assert.equal(res.status, 200);
    assert.equal(res.json.version, 'wms-phase1');
});

// ── Barcode labels closeout: the print log read route (§14 third tab) ──────

test('the label print log is behind the token check', async () => {
    const { status } = await call({ token: false }, 'GET', '/labels/prints');
    assert.equal(status, 401);
});

test('the label print log is gated by labels.print and is read-only', async () => {
    const prints = [{ id: 9, at: '2026-12-05T10:00:00Z', actor: 'sam', kind: 'sku', sku_key: 'o197-black-m', barcode_value: 'OFC0000000420', copies: 2, reason: 'reprint' }];
    const seen = {};
    const deps = { barcodesDb: { listPrints: async (pool, opts) => { Object.assign(seen, opts); return prints; } } };
    // A viewer holds no labels.print → refused before any query runs.
    const denied = await call({ operator: { wms_role: 'viewer' }, deps }, 'GET', '/labels/prints');
    assert.equal(denied.status, 403);
    // A receiver holds labels.print → returns the log, limit forwarded, no ledger gate.
    const ok = await call({ operator: { wms_role: 'receiver' }, deps }, 'GET', '/labels/prints?limit=10');
    assert.equal(ok.status, 200);
    assert.equal(ok.json.success, true);
    assert.deepEqual(ok.json.prints, prints);
    assert.equal(seen.limit, '10', 'the limit is forwarded to barcodesDb.listPrints');
});
