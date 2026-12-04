
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    validateMovement,
    applyBalanceDeltas
} = require('../src/services/wms/ledger');

test('validates a normal packing movement', () => {
    const result = validateMovement({
        type: 'PACK_START',
        qty: 2,
        fromLoc: 'R01-S01',
        fromBucket: 'Sellable',
        toLoc: 'PACK-1',
        toBucket: 'Packing'
    });

    assert.equal(result.qty, 2);
});

test('rejects zero quantity', () => {
    assert.throws(
        () => validateMovement({
            type: 'INWARD',
            qty: 0,
            toLoc: 'R01-S01',
            toBucket: 'Sellable'
        }),
        { code: 'WMS_INVALID_QTY' }
    );
});

test('rejects illegal bucket transitions', () => {
    assert.throws(
        () => validateMovement({
            type: 'PACK_START',
            qty: 1,
            fromLoc: 'DAMAGED',
            fromBucket: 'Damaged',
            toLoc: 'PACK-1',
            toBucket: 'Packing'
        }),
        { code: 'WMS_ILLEGAL_MOVE' }
    );
});

test('rejects transfers to the same location', () => {
    assert.throws(
        () => validateMovement({
            type: 'TRANSFER',
            qty: 1,
            fromLoc: 'R01-S01',
            fromBucket: 'Sellable',
            toLoc: 'R01-S01',
            toBucket: 'Sellable'
        }),
        { code: 'WMS_INVALID_TRANSFER' }
    );
});

test('moves stock between buckets without changing total quantity', () => {
    const balances = {
        'R01-S01|Sellable': 10,
        'PACK-1|Packing': 0
    };

    const movement = validateMovement({
        type: 'PACK_START',
        qty: 3,
        fromLoc: 'R01-S01',
        fromBucket: 'Sellable',
        toLoc: 'PACK-1',
        toBucket: 'Packing'
    });

    const result = applyBalanceDeltas(balances, movement);

    assert.equal(result['R01-S01|Sellable'], 7);
    assert.equal(result['PACK-1|Packing'], 3);
});

test('rejects movement when source stock is insufficient', () => {
    const movement = validateMovement({
        type: 'PACK_START',
        qty: 5,
        fromLoc: 'R01-S01',
        fromBucket: 'Sellable',
        toLoc: 'PACK-1',
        toBucket: 'Packing'
    });

    assert.throws(
        () => applyBalanceDeltas({
            'R01-S01|Sellable': 2,
            'PACK-1|Packing': 0
        }, movement),
        { code: 'WMS_SHORT_STOCK' }
    );
});
test('rejects an adjustment with no source and no destination', () => {
    assert.throws(
        () => validateMovement({
            type: 'ADJUSTMENT',
            qty: 1
        }),
        { code: 'WMS_ILLEGAL_MOVE' }
    );
});

test('allows an adjustment that adds stock to a bucket', () => {
    const result = validateMovement({
        type: 'ADJUSTMENT',
        qty: 5,
        toLoc: 'R01-S01',
        toBucket: 'Sellable'
    });

    assert.equal(result.qty, 5);
});