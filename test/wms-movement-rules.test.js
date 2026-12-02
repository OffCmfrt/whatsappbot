
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    STOCK_BUCKETS,
    isLegalTransition
} = require('../src/services/wms/constants');

test('allows Sellable to Packing', () => {
    assert.equal(
        isLegalTransition('PACK_START', STOCK_BUCKETS.SELLABLE, STOCK_BUCKETS.PACKING),
        true
    );
});

test('allows Packing to Sellable when packing is aborted', () => {
    assert.equal(
        isLegalTransition('PACK_ABORT', STOCK_BUCKETS.PACKING, STOCK_BUCKETS.SELLABLE),
        true
    );
});

test('allows QC hold to Sellable after QC pass', () => {
    assert.equal(
        isLegalTransition('QC_PASS', STOCK_BUCKETS.QC_HOLD, STOCK_BUCKETS.SELLABLE),
        true
    );
});

test('rejects Damaged to Packing', () => {
    assert.equal(
        isLegalTransition('PACK_START', STOCK_BUCKETS.DAMAGED, STOCK_BUCKETS.PACKING),
        false
    );
});

test('rejects unknown movement types', () => {
    assert.equal(
        isLegalTransition('UNKNOWN_MOVE', null, STOCK_BUCKETS.SELLABLE),
        false
    );
});

test('allows transfers within the same bucket', () => {
    assert.equal(
        isLegalTransition('TRANSFER', STOCK_BUCKETS.SELLABLE, STOCK_BUCKETS.SELLABLE),
        true
    );
});
