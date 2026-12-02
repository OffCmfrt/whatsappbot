
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    ADJUSTMENT_DIRECTIONS,
    validateAdjustment,
    validateAdjustmentBalance
} = require('../src/services/wms/adjustments');

test('accepts a valid stock addition', () => {
    const result = validateAdjustment({
        skuId: 10,
        locationId: 2,
        bucket: 'Sellable',
        direction: 'ADD',
        qty: 5,
        reason: 'Opening stock correction'
    });

    assert.equal(result.type, 'ADJUSTMENT');
    assert.equal(result.toBucket, 'Sellable');
    assert.equal(result.fromBucket, null);
});

test('accepts a valid stock removal', () => {
    const result = validateAdjustment({
        skuId: 10,
        locationId: 2,
        bucket: 'Damaged',
        direction: 'REMOVE',
        qty: 3,
        reason: 'Physical count correction'
    });

    assert.equal(result.fromBucket, 'Damaged');
    assert.equal(result.toBucket, null);
});

test('accepts adjustments in every valid bucket', () => {
    for (const bucket of ['Sellable', 'Packing', 'QCHold', 'Damaged']) {
        const result = validateAdjustment({
            skuId: 10,
            locationId: 2,
            bucket,
            direction: 'ADD',
            qty: 1,
            reason: 'Test adjustment'
        });

        assert.equal(result.bucket, bucket);
    }
});

test('rejects an invalid SKU ID', () => {
    assert.throws(() => validateAdjustment({
        skuId: 0,
        locationId: 2,
        bucket: 'Sellable',
        direction: 'ADD',
        qty: 1,
        reason: 'Correction'
    }));
});

test('rejects an invalid location ID', () => {
    assert.throws(() => validateAdjustment({
        skuId: 10,
        locationId: 0,
        bucket: 'Sellable',
        direction: 'ADD',
        qty: 1,
        reason: 'Correction'
    }));
});

test('rejects an invalid bucket', () => {
    assert.throws(
        () => validateAdjustment({
            skuId: 10,
            locationId: 2,
            bucket: 'Unknown',
            direction: 'ADD',
            qty: 1,
            reason: 'Correction'
        }),
        { code: 'WMS_INVALID_ADJUSTMENT_BUCKET' }
    );
});

test('rejects an invalid adjustment direction', () => {
    assert.throws(
        () => validateAdjustment({
            skuId: 10,
            locationId: 2,
            bucket: 'Sellable',
            direction: 'CHANGE',
            qty: 1,
            reason: 'Correction'
        }),
        { code: 'WMS_INVALID_ADJUSTMENT_DIRECTION' }
    );
});

test('rejects zero or decimal adjustment quantities', () => {
    assert.throws(() => validateAdjustment({
        skuId: 10,
        locationId: 2,
        bucket: 'Sellable',
        direction: 'ADD',
        qty: 0,
        reason: 'Correction'
    }));

    assert.throws(() => validateAdjustment({
        skuId: 10,
        locationId: 2,
        bucket: 'Sellable',
        direction: 'ADD',
        qty: 1.5,
        reason: 'Correction'
    }));
});

test('requires a reason for every adjustment', () => {
    assert.throws(
        () => validateAdjustment({
            skuId: 10,
            locationId: 2,
            bucket: 'Sellable',
            direction: 'ADD',
            qty: 1,
            reason: '   '
        }),
        { code: 'WMS_ADJUSTMENT_REASON_REQUIRED' }
    );
});

test('trims whitespace from adjustment reasons', () => {
    const result = validateAdjustment({
        skuId: 10,
        locationId: 2,
        bucket: 'Sellable',
        direction: 'ADD',
        qty: 1,
        reason: '  Count correction  '
    });

    assert.equal(result.reason, 'Count correction');
});

test('allows removal within available stock', () => {
    assert.equal(validateAdjustmentBalance({
        direction: 'REMOVE',
        qty: 5,
        availableQty: 10
    }), true);
});

test('rejects removal exceeding available stock', () => {
    assert.throws(
        () => validateAdjustmentBalance({
            direction: 'REMOVE',
            qty: 8,
            availableQty: 5
        }),
        { code: 'WMS_SHORT_STOCK' }
    );
});

test('allows stock addition', () => {
    assert.equal(validateAdjustmentBalance({
        direction: 'ADD',
        qty: 10,
        availableQty: 0
    }), true);
});

test('rejects negative available stock', () => {
    assert.throws(() => validateAdjustmentBalance({
        direction: 'ADD',
        qty: 1,
        availableQty: -1
    }));
});

test('exposes the expected adjustment directions', () => {
    assert.deepEqual(ADJUSTMENT_DIRECTIONS, {
        ADD: 'ADD',
        REMOVE: 'REMOVE'
    });
});
