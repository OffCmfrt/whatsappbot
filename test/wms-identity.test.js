'use strict';

/**
 * WMS Phase 1 — the integer surrogate mapping.
 *
 * Approved decision: WMS modules that expect numeric SKU ids get
 * manual_inventory.id, and the conversion happens ONLY at this adapter boundary.
 * These tests pin the two halves of that promise:
 *
 *   • the mapping is one-to-one with the canonical sku_key and never invents a
 *     second catalogue
 *   • invalid and duplicate input is rejected loudly instead of silently
 *     resolving to the wrong product
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const identity = require('../src/services/wms/identity');
const { createFakePool } = require('./wmsFakeDb');

const SKU_ROW = { id: 4171, sku_key: 'o197-black-m', product_name: 'Everyday Tee', size: 'M', quantity: 12 };

// ── normalisation ──────────────────────────────────────────────────────────

test('sku keys are normalised to the lowercase form this codebase already stores', () => {
    assert.equal(identity.normalizeSkuKey('  O197-Black-M  '), 'o197-black-m');
    assert.equal(identity.normalizeSkuKey('o197-black-m'), 'o197-black-m');
});

test('empty, non-string and over-long sku keys are rejected, never coerced', () => {
    for (const bad of ['', '   ', null, undefined, 42, {}, []]) {
        assert.throws(() => identity.normalizeSkuKey(bad), (err) => {
            assert.equal(err.code, 'WMS_INVALID_SKU_KEY');
            return true;
        }, `accepted ${JSON.stringify(bad)}`);
    }
    assert.throws(() => identity.normalizeSkuKey('x'.repeat(256)), { code: 'WMS_INVALID_SKU_KEY' });
});

test('location codes keep the uppercase scanner form', () => {
    assert.equal(identity.normalizeLocationCode(' pack-1 '), 'PACK-1');
    assert.equal(identity.normalizeLocationCode('r01-s03'), 'R01-S03');
    for (const bad of ['', '   ', null, 7, {}]) {
        assert.throws(() => identity.normalizeLocationCode(bad), { code: 'WMS_INVALID_LOCATION' });
    }
    assert.throws(() => identity.normalizeLocationCode('X'.repeat(25)), { code: 'WMS_INVALID_LOCATION' });
});

test('order references accept numeric Shopify ids as text but reject junk', () => {
    assert.equal(identity.normalizeOrderRef(' 55622 '), '55622');
    assert.equal(identity.normalizeOrderRef(55622), '55622');
    assert.equal(identity.normalizeOrderRef('INF-0001'), 'INF-0001');
    assert.throws(() => identity.normalizeOrderRef(''), { code: 'WMS_INVALID_ORDER_REF' });
    assert.throws(() => identity.normalizeOrderRef(null), { code: 'WMS_INVALID_ORDER_REF' });
    assert.throws(() => identity.normalizeOrderRef('x'.repeat(161)), { code: 'WMS_INVALID_ORDER_REF' });
});

// ── sku_key ↔ integer id ───────────────────────────────────────────────────

test('resolveSkuId returns the existing manual_inventory primary key', async () => {
    const pool = createFakePool([
        { match: /FROM manual_inventory WHERE sku_key = \$1/, reply: { rows: [SKU_ROW] } }
    ]);
    const id = await identity.resolveSkuId(pool, 'O197-BLACK-M');
    assert.equal(id, 4171);
    // Lowercasing happens before the query, so the lookup hits the existing index.
    assert.deepEqual(pool.log[0].params, ['o197-black-m']);
    // A read must not take the row lock.
    assert.equal(/FOR UPDATE/.test(pool.log[0].sql), false);
});

test('an unknown sku_key is a 404, not a zero and not a new catalogue row', async () => {
    const pool = createFakePool([{ match: /FROM manual_inventory/, reply: { rows: [] } }]);
    await assert.rejects(() => identity.resolveSkuId(pool, 'no-such-sku'), (err) => {
        assert.equal(err.code, 'WMS_UNKNOWN_SKU');
        assert.equal(err.status, 404);
        assert.match(err.message, /no-such-sku/);
        return true;
    });
    assert.equal(pool.issued('INSERT'), 0, 'identity resolution must never create catalogue rows');
});

test('resolveSkuKey is the exact inverse of resolveSkuId', async () => {
    const pool = createFakePool([
        { match: /FROM manual_inventory WHERE id = \$1/, reply: { rows: [{ sku_key: 'o197-black-m' }] } }
    ]);
    assert.equal(await identity.resolveSkuKey(pool, 4171), 'o197-black-m');
    assert.deepEqual(pool.log[0].params, [4171]);
});

test('a non-positive or fractional sku id is rejected before it reaches SQL', async () => {
    const pool = createFakePool([]);
    for (const bad of [0, -1, 1.5, 'abc', null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
        await assert.rejects(() => identity.resolveSkuKey(pool, bad), { code: 'WMS_INVALID_SKU_ID' });
    }
    assert.equal(pool.log.length, 0, 'nothing may be queried with an invalid id');
});

test('batch resolution costs one query and names every missing sku', async () => {
    const pool = createFakePool([
        {
            match: /sku_key = ANY\(\$1::text\[\]\)/,
            reply: { rows: [{ id: 1, sku_key: 'a-m' }, { id: 2, sku_key: 'b-m' }] }
        }
    ]);
    const map = await identity.resolveSkuIds(pool, ['A-M', 'b-m']);
    assert.equal(pool.log.length, 1, 'a per-SKU loop would be an N+1');
    assert.equal(map.get('a-m'), 1);
    assert.equal(map.get('b-m'), 2);

    // A batch with one ghost in it fails the whole call, naming the ghosts.
    const partial = createFakePool([
        { match: /sku_key = ANY\(\$1::text\[\]\)/, reply: { rows: [{ id: 1, sku_key: 'a-m' }] } }
    ]);
    await assert.rejects(() => identity.resolveSkuIds(partial, ['a-m', 'ghost-sku']), (err) => {
        assert.equal(err.code, 'WMS_UNKNOWN_SKU');
        assert.match(err.message, /ghost-sku/);
        return true;
    });
});

test('duplicates in a batch collapse to one lookup and never collide in the map', async () => {
    const pool = createFakePool([
        { match: /sku_key = ANY\(\$1::text\[\]\)/, reply: { rows: [{ id: 9, sku_key: 'z-m' }] } }
    ]);
    const map = await identity.resolveSkuIds(pool, ['Z-M', 'z-m', ' z-m ']);
    assert.deepEqual(pool.log[0].params, [['z-m']]);
    assert.equal(map.size, 1);
});

// ── order refs ─────────────────────────────────────────────────────────────

test('ensureOrderRef mints an integer key through the unique index, not a catalogue', async () => {
    const pool = createFakePool([
        { match: /INSERT INTO wms_order_refs/, reply: { rows: [{ id: 77 }] } }
    ]);
    const out = await identity.ensureOrderRef(pool, ' 55622 ', 'shopify');
    assert.deepEqual(out, { id: 77, ref: '55622' });
    assert.match(pool.log[0].sql, /ON CONFLICT \(ref\) DO UPDATE SET ref = EXCLUDED\.ref RETURNING id/);
    assert.deepEqual(pool.log[0].params, ['55622', 'shopify']);
});

test('a failed order-ref mint is a 500 rather than a silent null id', async () => {
    const pool = createFakePool([{ match: /INSERT INTO wms_order_refs/, reply: { rows: [] } }]);
    await assert.rejects(() => identity.ensureOrderRef(pool, '55622'), { code: 'WMS_ORDER_REF_FAILED' });
});

test('lookupOrderRef returns null for an unseen reference instead of throwing', async () => {
    const missing = createFakePool([{ match: /FROM wms_order_refs WHERE ref = \$1/, reply: { rows: [] } }]);
    assert.equal(await identity.lookupOrderRef(missing, '99999'), null);

    const found = createFakePool([{ match: /FROM wms_order_refs WHERE ref = \$1/, reply: { rows: [{ id: 12 }] } }]);
    assert.equal(await identity.lookupOrderRef(found, '55622'), 12);
});

// ── locations ──────────────────────────────────────────────────────────────

test('a location resolves to its id and keeps its code for the response', async () => {
    const pool = createFakePool([
        { match: /FROM wms_locations WHERE code = \$1/, reply: { rows: [{ id: 2, code: 'PACK-1', kind: 'Packing', status: 'Active' }] } }
    ]);
    const out = await identity.resolveLocationId(pool, 'pack-1');
    assert.equal(out.id, 2);
    assert.equal(out.code, 'PACK-1');
});

test('an inactive location blocks the write instead of quietly parking stock in it', async () => {
    const pool = createFakePool([
        { match: /FROM wms_locations WHERE code = \$1/, reply: { rows: [{ id: 5, code: 'R09-S01', kind: 'Storage', status: 'Inactive' }] } }
    ]);
    await assert.rejects(() => identity.resolveLocationId(pool, 'R09-S01'), (err) => {
        assert.equal(err.code, 'WMS_LOCATION_INACTIVE');
        assert.equal(err.status, 409);
        return true;
    });
    // The escape hatch is explicit, so a deactivation cannot be bypassed by accident.
    const allowed = await identity.resolveLocationId(pool, 'R09-S01', { allowInactive: true });
    assert.equal(allowed.id, 5);
});

test('an unknown location id is a 404 and a bad id never reaches SQL', async () => {
    const pool = createFakePool([{ match: /FROM wms_locations WHERE id = \$1/, reply: { rows: [] } }]);
    await assert.rejects(() => identity.resolveLocationCode(pool, 4242), { code: 'WMS_UNKNOWN_LOCATION' });
    await assert.rejects(() => identity.resolveLocationCode(pool, 'R01-S01'), { code: 'WMS_INVALID_LOCATION' });
});

// ── the surrogate stays a surrogate ────────────────────────────────────────

test('nothing persisted keys on the integer id, so a re-created SKU loses no history', async () => {
    // The caveat recorded in identity.js: manual_inventory.id is a surrogate on a
    // row an operator can delete and re-create. If that happens the id changes and
    // the sku_key does not, so every WMS table must anchor on sku_key.
    const sql = require('../src/database/wmsSchema').readSql();
    assert.equal(/REFERENCES manual_inventory\(id\)/.test(sql), false,
        'a WMS table keyed on the surrogate id would orphan its own history');
    assert.ok((sql.match(/REFERENCES manual_inventory\(sku_key\)/g) || []).length >= 3,
        'balances, movements and reservations must all anchor on sku_key');
    assert.match(sql, /sku_id\s+INTEGER,\s*--\s*informational/, 'sku_id must stay informational');
});

test('the mapping is re-read every call, so a changed id is picked up automatically', async () => {
    const before = createFakePool([{ match: /FROM manual_inventory WHERE sku_key = \$1/, reply: { rows: [{ id: 4171, sku_key: 'o197-black-m' }] } }]);
    const after = createFakePool([{ match: /FROM manual_inventory WHERE sku_key = \$1/, reply: { rows: [{ id: 9042, sku_key: 'o197-black-m' }] } }]);
    assert.equal(await identity.resolveSkuId(before, 'o197-black-m'), 4171);
    assert.equal(await identity.resolveSkuId(after, 'o197-black-m'), 9042);
});
