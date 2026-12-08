
'use strict';

const { STOCK_BUCKETS, MOVEMENT_TYPES } = require('./constants');
const { createWmsError } = require('./ledger');

const QC_DECISIONS = Object.freeze({
    PASS: 'Pass',
    FAIL: 'Fail'
});

function validateQcDecision({
    decision,
    skuId,
    locationId,
    qty,
    notes = ''
}) {
    if (!Object.values(QC_DECISIONS).includes(decision)) {
        throw createWmsError(
            'WMS_INVALID_QC_DECISION',
            'Choose Pass or Fail.'
        );
    }

    if (!Number.isSafeInteger(skuId) || skuId <= 0) {
        throw new Error('A valid SKU ID is required.');
    }

    if (!Number.isSafeInteger(locationId) || locationId <= 0) {
        throw new Error('A valid QC location is required.');
    }

    if (!Number.isSafeInteger(qty) || qty <= 0) {
        throw new Error('QC quantity must be a whole number above zero.');
    }

    const cleanNotes = typeof notes === 'string'
        ? notes.trim()
        : '';

    if (decision === QC_DECISIONS.FAIL && !cleanNotes) {
        throw createWmsError(
            'WMS_QC_NOTES_REQUIRED',
            'Notes are required when QC fails.'
        );
    }

    return {
        decision,
        skuId,
        locationId,
        qty,
        notes: cleanNotes,
        movement: decision === QC_DECISIONS.PASS
            ? {
                type: MOVEMENT_TYPES.QC_PASS,
                fromBucket: STOCK_BUCKETS.QC_HOLD,
                toBucket: STOCK_BUCKETS.SELLABLE
            }
            : {
                type: MOVEMENT_TYPES.QC_FAIL,
                fromBucket: STOCK_BUCKETS.QC_HOLD,
                toBucket: STOCK_BUCKETS.DAMAGED
            }
    };
}

function validateQcQuantity(requestedQty, availableQty) {
    if (
        !Number.isSafeInteger(requestedQty) ||
        requestedQty <= 0 ||
        !Number.isSafeInteger(availableQty) ||
        availableQty < 0
    ) {
        throw new Error('QC quantities must be valid whole numbers.');
    }

    if (requestedQty > availableQty) {
        throw createWmsError(
            'WMS_SHORT_STOCK',
            `Only ${availableQty} unit(s) are available in QC hold.`,
            409
        );
    }

    return true;
}

function getQcMovement(decision) {
    if (decision === QC_DECISIONS.PASS) {
        return {
            type: MOVEMENT_TYPES.QC_PASS,
            fromBucket: STOCK_BUCKETS.QC_HOLD,
            toBucket: STOCK_BUCKETS.SELLABLE
        };
    }

    if (decision === QC_DECISIONS.FAIL) {
        return {
            type: MOVEMENT_TYPES.QC_FAIL,
            fromBucket: STOCK_BUCKETS.QC_HOLD,
            toBucket: STOCK_BUCKETS.DAMAGED
        };
    }

    throw createWmsError(
        'WMS_INVALID_QC_DECISION',
        'Choose Pass or Fail.'
    );
}

module.exports = {
    QC_DECISIONS,
    validateQcDecision,
    validateQcQuantity,
    getQcMovement
};
