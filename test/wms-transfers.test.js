
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    TRANSFER_BUCKETS,
    validateTransfer,
    validateTransferQuantity
} = require('../src/services/wms/transfers');

test('accepts a valid Sellable stock transfer', () => {
    const result = validateTransfer({
        skuId: 10,
        qty: 5,
        fromLocationId: 1,
        toLocationId: 2,
        bucket: 'Sellable'
    });

    assert.equal(result.type, 'TRANSFER');
    assert.equal(result.fromBucket, 'Sellable');
    assert.equal(result.toBucket, 'Sellable');
});

test('accepts a QCHold stock transfer', () => {
    const result = validateTransfer({
        skuId: 10,
        qty: 2,
        fromLocationId: 1,
        toLocationId: 2,
        bucket: 'QCHold'
    });

    assert.equal(result.fromBucket, 'QCHold');
    assert.equal(result.toBucket, 'QCHold');
});

test('accepts a Damaged stock transfer', () => {
    const result = validateTransfer({
        skuId: 10,
        qty: 2,
        fromLocationId: 1,
        toLocationId: 2,
        bucket: 'Damaged'
    });

    assert.equal(result.fromBucket, 'Damaged');
    assert.equal(result.toBucket, 'Damaged');
});

test('rejects transfer to the same location', () => {
    assert.throws(
        () => validateTransfer({
            skuId: 10,
            qty: 2,
            fromLocationId: 1,
            toLocationId: 1,
            bucket: 'Sellable'
        }),
        { code: 'WMS_INVALID_TRANSFER' }
    );
});

test('rejects Packing bucket transfers', () => {
    assert.throws(
        () => validateTransfer({
            skuId: 10,
            qty: 2,
            fromLocationId: 1,
            toLocationId: 2,
            bucket: 'Packing'
        }),
        { code: 'WMS_INVALID_TRANSFER_BUCKET' }
    );
});

test('rejects invalid SKU IDs', () => {
    assert.throws(() => validateTransfer({
        skuId: 0,
        qty: 2,
        fromLocationId: 1,
        toLocationId: 2,
        bucket: 'Sellable'
    }));
});

test('rejects zero or decimal transfer quantities', () => {
    assert.throws(() => validateTransfer({
        skuId: 10,
        qty: 0,
        fromLocationId: 1,
        toLocationId: 2,
        bucket: 'Sellable'
    }));

    assert.throws(() => validateTransfer({
        skuId: 10,
        qty: 1.5,
        fromLocationId: 1,
        toLocationId: 2,
        bucket: 'Sellable'
    }));
});

test('rejects invalid location IDs', () => {
    assert.throws(() => validateTransfer({
        skuId: 10,
        qty: 2,
        fromLocationId: 0,
        toLocationId: 2,
        bucket: 'Sellable'
    }));
});

test('accepts a transfer within available stock', () => {
    assert.equal(validateTransferQuantity(5, 10), true);
});

test('rejects a transfer exceeding available stock', () => {
    assert.throws(
        () => validateTransferQuantity(8, 5),
        { code: 'WMS_SHORT_STOCK' }
    );
});

test('rejects negative available stock', () => {
    assert.throws(() => validateTransferQuantity(2, -1));
});

test('exposes only transferable stock buckets', () => {
    assert.deepEqual(TRANSFER_BUCKETS, [
        'Sellable',
        'QCHold',
        'Damaged'
    ]);
});
