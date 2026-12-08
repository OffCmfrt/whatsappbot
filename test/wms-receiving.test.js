
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    RECEIVING_TYPES,
    RECEIVING_STATES,
    getReceivingMovement,
    validateReceivingLine,
    validateReceivingSession,
    validateExcessApproval,
    canConfirmReceiving
} = require('../src/services/wms/receiving');

test('normal purchase receiving adds stock to Sellable', () => {
    const result = getReceivingMovement(RECEIVING_TYPES.PURCHASE);

    assert.equal(result.type, 'INWARD');
    assert.equal(result.fromBucket, null);
    assert.equal(result.toBucket, 'Sellable');
});

test('damaged receiving adds stock to Damaged', () => {
    const result = getReceivingMovement(RECEIVING_TYPES.DAMAGED);

    assert.equal(result.type, 'INWARD_DAMAGED');
    assert.equal(result.toBucket, 'Damaged');
});

test('customer returns enter QC hold', () => {
    const result = getReceivingMovement(RECEIVING_TYPES.RETURN);

    assert.equal(result.type, 'RETURN_IN');
    assert.equal(result.toBucket, 'QCHold');
});

test('rejects an unknown receiving type', () => {
    assert.throws(
        () => getReceivingMovement('Unknown'),
        { code: 'WMS_INVALID_RECEIVING_TYPE' }
    );
});

test('accepts a valid receiving line', () => {
    const line = validateReceivingLine({
        skuId: 12,
        qty: 5
    });

    assert.deepEqual(line, {
        skuId: 12,
        qty: 5,
        damaged: false
    });
});

test('marks a damaged receiving line', () => {
    const line = validateReceivingLine({
        skuId: 12,
        qty: 2,
        damaged: true
    });

    assert.equal(line.damaged, true);
});

test('rejects an invalid SKU ID', () => {
    assert.throws(() => validateReceivingLine({
        skuId: 0,
        qty: 5
    }));
});

test('rejects zero or decimal received quantity', () => {
    assert.throws(() => validateReceivingLine({
        skuId: 12,
        qty: 0
    }));

    assert.throws(() => validateReceivingLine({
        skuId: 12,
        qty: 1.5
    }));
});

test('accepts a purchase receipt at an Inward location', () => {
    const session = validateReceivingSession({
        type: RECEIVING_TYPES.PURCHASE,
        locationId: 3,
        locationType: 'Inward'
    });

    assert.equal(session.locationId, 3);
    assert.equal(session.movement.toBucket, 'Sellable');
});

test('rejects a purchase receipt at a non-Inward location', () => {
    assert.throws(() => validateReceivingSession({
        type: RECEIVING_TYPES.PURCHASE,
        locationId: 3,
        locationType: 'Storage'
    }));
});

test('accepts a customer return at a QC location', () => {
    const session = validateReceivingSession({
        type: RECEIVING_TYPES.RETURN,
        locationId: 4,
        locationType: 'QC'
    });

    assert.equal(session.movement.toBucket, 'QCHold');
});

test('rejects a customer return at a non-QC location', () => {
    assert.throws(() => validateReceivingSession({
        type: RECEIVING_TYPES.RETURN,
        locationId: 4,
        locationType: 'Storage'
    }));
});

test('requires approval when received quantity exceeds expected', () => {
    assert.throws(
        () => validateExcessApproval({
            expectedQty: 10,
            receivedQty: 12,
            approved: false
        }),
        { code: 'WMS_EXCESS_APPROVAL_REQUIRED' }
    );
});

test('accepts approved excess quantity', () => {
    const result = validateExcessApproval({
        expectedQty: 10,
        receivedQty: 12,
        approved: true
    });

    assert.equal(result.excessQty, 2);
    assert.equal(result.approved, true);
});

test('does not require approval when there is no excess', () => {
    const result = validateExcessApproval({
        expectedQty: 10,
        receivedQty: 8,
        approved: false
    });

    assert.equal(result.excessQty, 0);
    assert.equal(result.approved, true);
});

test('rejects negative receiving quantities', () => {
    assert.throws(() => validateExcessApproval({
        expectedQty: -1,
        receivedQty: 5,
        approved: true
    }));
});

test('allows confirmation of a non-empty open session', () => {
    assert.equal(canConfirmReceiving({
        state: RECEIVING_STATES.OPEN,
        lines: [{ skuId: 12, qty: 5 }],
        confirmedAt: null
    }), true);
});

test('prevents confirming an already confirmed session', () => {
    assert.equal(canConfirmReceiving({
        state: RECEIVING_STATES.CONFIRMED,
        lines: [{ skuId: 12, qty: 5 }],
        confirmedAt: new Date()
    }), false);
});

test('prevents confirming an empty session', () => {
    assert.equal(canConfirmReceiving({
        state: RECEIVING_STATES.OPEN,
        lines: [],
        confirmedAt: null
    }), false);
});

test('exposes the expected receiving states', () => {
    assert.deepEqual(RECEIVING_STATES, {
        OPEN: 'Open',
        CONFIRMED: 'Confirmed',
        CANCELLED: 'Cancelled'
    });
});
