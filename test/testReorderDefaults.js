'use strict';
// Unit tests for reorderDefaults — the reorder point new SKUs inherit instead of 0.
// Run: node --test test/testReorderDefaults.js

const test = require('node:test');
const assert = require('node:assert/strict');
const rd = require('../src/services/reorderDefaults');

test('normProduct folds punctuation, case and spacing', () => {
    assert.equal(rd.normProduct('HENLEY - 001 ( W )'), 'henley001w');
    assert.equal(rd.normProduct('  henley-001 (w) '), 'henley001w');
    assert.equal(rd.normProduct(null), '');
});

test('sizeBucket keeps the size token and drops colour suffixes', () => {
    assert.equal(rd.sizeBucket('S'), 'S');
    assert.equal(rd.sizeBucket('s'), 'S');
    assert.equal(rd.sizeBucket('S / Black'), 'S');
    assert.equal(rd.sizeBucket('S/Black'), 'S');
    assert.equal(rd.sizeBucket('XL / Deep Navy'), 'XL');
    assert.equal(rd.sizeBucket('Free Size'), 'FREE');
    assert.equal(rd.sizeBucket('One Size'), 'ONE SIZE');
    assert.equal(rd.sizeBucket('32'), '32');
    assert.equal(rd.sizeBucket('34 / Blue'), '34');
    assert.equal(rd.sizeBucket(''), '');
});

test('buildReorderIndex ignores zero rows', () => {
    const idx = rd.buildReorderIndex([
        { product_name: 'ALPHA', size: 'M', reorder_level: 60 },
        { product_name: 'BETA', size: 'M', reorder_level: 0 },
        { product_name: 'GAMMA', size: 'L', reorder_level: null },
    ]);
    assert.deepEqual(idx.overall, [60]);
    assert.deepEqual(idx.byProduct.get('alpha'), [60]);
    assert.equal(idx.byProduct.has('beta'), false);
    assert.deepEqual(idx.bySize.get('M'), [60]);
    assert.equal(idx.bySize.has('L'), false);
});

test('defaultReorderLevel uses the product sibling median first', () => {
    const idx = rd.buildReorderIndex([
        { product_name: 'HENLEY - 001', size: 'M', reorder_level: 40 },
        { product_name: 'HENLEY - 001', size: 'L', reorder_level: 80 },
        // size M overall is mostly 100 — product siblings must still win
        { product_name: 'OTHER', size: 'M', reorder_level: 100 },
        { product_name: 'OTHER', size: 'M', reorder_level: 100 },
    ]);
    assert.equal(rd.defaultReorderLevel(idx, { productName: 'Henley 001', size: 'XL / Black' }), 60);
});

test('defaultReorderLevel falls back to size mode when product is new', () => {
    const idx = rd.buildReorderIndex([
        { product_name: 'A', size: 'S / Black', reorder_level: 60 },
        { product_name: 'B', size: 'S / White', reorder_level: 60 },
        { product_name: 'C', size: 'S / Red', reorder_level: 20 },
        { product_name: 'D', size: 'M', reorder_level: 100 },
    ]);
    assert.equal(rd.defaultReorderLevel(idx, { productName: 'BRAND NEW TEE', size: 'S / Navy' }), 60);
});

test('defaultReorderLevel falls back to overall mode when size is unseen, else 60', () => {
    const idx = rd.buildReorderIndex([
        { product_name: 'A', size: 'M', reorder_level: 20 },
        { product_name: 'B', size: 'M', reorder_level: 20 },
        { product_name: 'C', size: 'L', reorder_level: 80 },
    ]);
    assert.equal(rd.defaultReorderLevel(idx, { productName: 'NEW', size: 'FREE' }), 20);
    // empty ledger → constant fallback, never 0
    assert.equal(rd.defaultReorderLevel(rd.buildReorderIndex([]), { productName: 'NEW', size: 'M' }), 60);
    assert.equal(rd.defaultReorderLevel(null, {}), 60);
});

test('mode ties resolve to the higher level', () => {
    const idx = rd.buildReorderIndex([
        { product_name: 'A', size: 'M', reorder_level: 20 },
        { product_name: 'B', size: 'M', reorder_level: 80 },
    ]);
    assert.equal(rd.defaultReorderLevel(idx, { productName: 'NEW', size: 'M' }), 80);
});

test('defaultReorderLevel never returns 0', () => {
    const idx = rd.buildReorderIndex([{ product_name: 'A', size: 'M', reorder_level: 0 }]);
    const out = rd.defaultReorderLevel(idx, { productName: 'A', size: 'M' });
    assert.ok(out > 0, `expected > 0, got ${out}`);
});
