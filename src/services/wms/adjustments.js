
'use strict';

const { STOCK_BUCKETS, MOVEMENT_TYPES } = require('./constants');
const { createWmsError } = require('./ledger');

const ADJUSTMENT_DIRECTIONS = Object.freeze({
    ADD: 'ADD',
    REMOVE: 'REMOVE'
});

function validateAdjustment({
    skuId,
    locationId,
    bucket,
    direction,
    qty,
    reason
}) {
    if (!Number.isSafeInteger(skuId) || skuId <= 0) {
        throw new Error('A valid SKU ID is required.');
    }

    if (!Number.isSafeInteger(locationId) || locationId <= 0) {
        throw new Error('A valid location ID is required.');
    }

    if (!Object.values(STOCK_BUCKETS).includes(bucket)) {
        throw createWmsError(
            'WMS_INVALID_ADJUSTMENT_BUCKET',
            'Choose a valid stock bucket.'
        );
    }

    if (!Object.values(ADJUSTMENT_DIRECTIONS).includes(direction)) {
        throw createWmsError(
            'WMS_INVALID_ADJUSTMENT_DIRECTION',
            'Choose ADD or REMOVE.'
        );
    }

    if (!Number.isSafeInteger(qty) || qty <= 0) {
        throw new Error('Adjustment quantity must be a whole number above zero.');
    }

    const cleanReason = typeof reason === 'string'
        ? reason.trim()
        : '';

    if (!cleanReason) {
        throw createWmsError(
            'WMS_ADJUSTMENT_REASON_REQUIRED',
            'A reason is required for every stock adjustment.'
        );
    }

    return {
        type: MOVEMENT_TYPES.ADJUSTMENT,
        skuId,
        locationId,
        bucket,
        direction,
        qty,
        reason: cleanReason,
        fromBucket: direction === ADJUSTMENT_DIRECTIONS.REMOVE
            ? bucket
            : null,
        toBucket: direction === ADJUSTMENT_DIRECTIONS.ADD
            ? bucket
            : null
    };
}

function validateAdjustmentBalance({
    direction,
    qty,
    availableQty
}) {
    if (!Object.values(ADJUSTMENT_DIRECTIONS).includes(direction)) {
        throw new Error('Invalid adjustment direction.');
    }

    if (
        !Number.isSafeInteger(qty) ||
        qty <= 0 ||
        !Number.isSafeInteger(availableQty) ||
        availableQty < 0
    ) {
        throw new Error('Adjustment quantities must be valid whole numbers.');
    }

    if (
        direction === ADJUSTMENT_DIRECTIONS.REMOVE &&
        qty > availableQty
    ) {
        throw createWmsError(
            'WMS_SHORT_STOCK',
            `Only ${availableQty} unit(s) are available for removal.`,
            409
        );
    }

    return true;
}

module.exports = {
    ADJUSTMENT_DIRECTIONS,
    validateAdjustment,
    validateAdjustmentBalance
};
