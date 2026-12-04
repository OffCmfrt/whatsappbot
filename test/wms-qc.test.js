
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    QC_DECISIONS,
    validateQcDecision,
    validateQcQuantity,
    getQcMovement
} = require('../src/services/wms/qc');

test('QC Pass moves stock from QCHold to Sellable', () => {
    const result = getQcMovement(QC_DECISIONS.PASS);

    assert.equal(result.type, 'QC_PASS');
    assert.equal(result.fromBucket, 'QCHold');
    assert.equal(result.toBucket, 'Sellable');
});

test('QC Fail moves stock from QCHold to Damaged', () => {
    const result = getQcMovement(QC_DECISIONS.FAIL);

    assert.equal(result.type, 'QC_FAIL');
    assert.equal(result.fromBucket, 'QCHold');
    assert.equal(result.toBucket, 'Damaged');
});

test('rejects an invalid QC decision', () => {
    assert.throws(
        () => getQcMovement('Maybe'),
        { code: 'WMS_INVALID_QC_DECISION' }
    );
});

test('accepts a valid QC Pass decision', () => {
    const result = validateQcDecision({
        decision: 'Pass',
        skuId: 12,
        locationId: 4,
        qty: 5
    });

    assert.equal(result.movement.type, 'QC_PASS');
    assert.equal(result.qty, 5);
});

test('accepts QC Fail with explanatory notes', () => {
    const result = validateQcDecision({
        decision: 'Fail',
        skuId: 12,
        locationId: 4,
        qty: 2,
        notes: 'Product damaged'
    });

    assert.equal(result.movement.type, 'QC_FAIL');
    assert.equal(result.notes, 'Product damaged');
});

test('rejects QC Fail without notes', () => {
    assert.throws(
        () => validateQcDecision({
            decision: 'Fail',
            skuId: 12,
            locationId: 4,
            qty: 2
        }),
        { code: 'WMS_QC_NOTES_REQUIRED' }
    );
});

test('rejects an invalid SKU ID', () => {
    assert.throws(() => validateQcDecision({
        decision: 'Pass',
        skuId: 0,
        locationId: 4,
        qty: 2
    }));
});

test('rejects an invalid QC location', () => {
    assert.throws(() => validateQcDecision({
        decision: 'Pass',
        skuId: 12,
        locationId: 0,
        qty: 2
    }));
});

test('rejects zero or decimal QC quantity', () => {
    assert.throws(() => validateQcDecision({
        decision: 'Pass',
        skuId: 12,
        locationId: 4,
        qty: 0
    }));

    assert.throws(() => validateQcDecision({
        decision: 'Pass',
        skuId: 12,
        locationId: 4,
        qty: 1.5
    }));
});

test('accepts a valid QC quantity within available stock', () => {
    assert.equal(validateQcQuantity(5, 10), true);
});

test('rejects QC quantity greater than available stock', () => {
    assert.throws(
        () => validateQcQuantity(8, 5),
        { code: 'WMS_SHORT_STOCK' }
    );
});

test('rejects negative available QC stock', () => {
    assert.throws(() => validateQcQuantity(2, -1));
});
