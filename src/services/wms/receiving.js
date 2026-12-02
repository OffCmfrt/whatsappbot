
'use strict';

const { MOVEMENT_TYPES, STOCK_BUCKETS } = require('./constants');
const { createWmsError } = require('./ledger');

const RECEIVING_TYPES = Object.freeze({
    PURCHASE: 'Purchase',
    DAMAGED: 'Damaged',
    RETURN: 'Return'
});

const RECEIVING_STATES = Object.freeze({
    OPEN: 'Open',
    CONFIRMED: 'Confirmed',
    CANCELLED: 'Cancelled'
});

function getReceivingMovement(receivingType) {
    switch (receivingType) {
        case RECEIVING_TYPES.PURCHASE:
            return {
                type: MOVEMENT_TYPES.INWARD,
                fromBucket: null,
                toBucket: STOCK_BUCKETS.SELLABLE
            };

        case RECEIVING_TYPES.DAMAGED:
            return {
                type: MOVEMENT_TYPES.INWARD_DAMAGED,
                fromBucket: null,
                toBucket: STOCK_BUCKETS.DAMAGED
            };

        case RECEIVING_TYPES.RETURN:
            return {
                type: MOVEMENT_TYPES.RETURN_IN,
                fromBucket: null,
                toBucket: STOCK_BUCKETS.QC_HOLD
            };

        default:
            throw createWmsError(
                'WMS_INVALID_RECEIVING_TYPE',
                'Choose a valid receiving type.'
            );
    }
}

function validateReceivingLine(line) {
    if (!line || typeof line !== 'object') {
        throw new Error('Receiving line details are required.');
    }

    const skuId = line.skuId;
    const qty = line.qty;

    if (
        !Number.isSafeInteger(skuId) ||
        skuId <= 0
    ) {
        throw new Error('A valid SKU ID is required.');
    }

    if (
        !Number.isSafeInteger(qty) ||
        qty <= 0
    ) {
        throw new Error('Received quantity must be a whole number above zero.');
    }

    return {
        skuId,
        qty,
        damaged: Boolean(line.damaged)
    };
}

function validateReceivingSession(session) {
    if (!session || typeof session !== 'object') {
        throw new Error('Receiving session details are required.');
    }

    const movement = getReceivingMovement(session.type);

    const locationId = session.locationId;

    if (
        !Number.isSafeInteger(locationId) ||
        locationId <= 0
    ) {
        throw new Error('A valid receiving location is required.');
    }

    if (session.type === RECEIVING_TYPES.RETURN &&
        session.locationType !== 'QC') {
        throw new Error('Returns must be received at a QC location.');
    }

    if (session.type === RECEIVING_TYPES.PURCHASE &&
        session.locationType !== 'Inward') {
        throw new Error('Purchase receipts must use an Inward location.');
    }

    return {
        ...session,
        locationId,
        movement
    };
}

function validateExcessApproval({
    expectedQty,
    receivedQty,
    approved
}) {
    if (
        !Number.isSafeInteger(expectedQty) ||
        expectedQty < 0 ||
        !Number.isSafeInteger(receivedQty) ||
        receivedQty < 0
    ) {
        throw new Error('Expected and received quantities must be whole numbers.');
    }

    const excessQty = Math.max(0, receivedQty - expectedQty);

    if (excessQty > 0 && approved !== true) {
        throw createWmsError(
            'WMS_EXCESS_APPROVAL_REQUIRED',
            `An additional ${excessQty} unit(s) require approval.`,
            409
        );
    }

    return {
        expectedQty,
        receivedQty,
        excessQty,
        approved: excessQty === 0 || approved === true
    };
}

function canConfirmReceiving(session) {
    if (!session || typeof session !== 'object') {
        return false;
    }

    return (
        session.state === RECEIVING_STATES.OPEN &&
        Array.isArray(session.lines) &&
        session.lines.length > 0 &&
        session.confirmedAt == null
    );
}

module.exports = {
    RECEIVING_TYPES,
    RECEIVING_STATES,
    getReceivingMovement,
    validateReceivingLine,
    validateReceivingSession,
    validateExcessApproval,
    canConfirmReceiving
};
