
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    calculateStock,
    calculateStockFromBuckets
} = require('../src/services/wms/calculations');

const { STOCK_BUCKETS } = require('../src/services/wms/constants');

test('calculates physical, reserved, available and Shopify stock', () => {
    const result = calculateStock({
        sellable: 100,
        packing: 10,
        qcHold: 5,
        damaged: 2,
        reserved: 20,
        buffer: 5
    });

    assert.deepEqual(result, {
        physical: 117,
        reserved: 20,
        available: 80,
        shopify: 75
    });
});

test('calculates stock from ledger buckets', () => {
    const result = calculateStockFromBuckets({
        [STOCK_BUCKETS.SELLABLE]: 50,
        [STOCK_BUCKETS.PACKING]: 5,
        [STOCK_BUCKETS.QC_HOLD]: 3,
        [STOCK_BUCKETS.DAMAGED]: 2
    }, 10, 5);

    assert.deepEqual(result, {
        physical: 60,
        reserved: 10,
        available: 40,
        shopify: 35
    });
});

test('rejects negative and decimal quantities', () => {
    assert.throws(
        () => calculateStock({ sellable: -5 }),
        /non-negative integer/
    );

    assert.throws(
        () => calculateStock({ sellable: 2.5 }),
        /non-negative integer/
    );
});

test('allows negative available stock but never negative Shopify stock', () => {
    const result = calculateStock({
        sellable: 5,
        reserved: 8,
        buffer: 2
    });

    assert.equal(result.available, -3);
    assert.equal(result.shopify, 0);
});
