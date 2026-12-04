
'use strict';

const {
    VALID_BUCKETS,
    VALID_MOVEMENT_TYPES,
    isLegalTransition
} = require('./constants');

function createWmsError(code, message, status = 422) {
    const error = new Error(message);
    error.code = code;
    error.status = status;
    return error;
}

function validateMovement({
    type,
    qty,
    fromLoc = null,
    fromBucket = null,
    toLoc = null,
    toBucket = null
}) {
    // 1. Quantity must be a positive whole number.
    if (!Number.isSafeInteger(qty) || qty <= 0) {
        throw createWmsError(
            'WMS_INVALID_QTY',
            'Quantity must be a whole number above zero.'
        );
    }

    // 2. Movement type and bucket transition must be legal.
    if (!VALID_MOVEMENT_TYPES.includes(type)) {
        throw createWmsError(
            'WMS_ILLEGAL_MOVE',
            'Unknown stock movement type.'
        );
    }

    const fromExists = fromBucket !== null;
    const toExists = toBucket !== null;

    if (
    (fromExists && !VALID_BUCKETS.includes(fromBucket)) ||
    (toExists && !VALID_BUCKETS.includes(toBucket)) ||
    fromExists !== Boolean(fromLoc) ||
    toExists !== Boolean(toLoc) ||
    (type === 'ADJUSTMENT' && fromExists === toExists) ||
    !isLegalTransition(type, fromBucket, toBucket)
) {
        throw createWmsError(
            'WMS_ILLEGAL_MOVE',
            'This stock movement is not allowed.'
        );
    }

    // 3. A transfer must change location.
    if (type === 'TRANSFER' && fromLoc === toLoc) {
        throw createWmsError(
            'WMS_INVALID_TRANSFER',
            'Pick two different locations for a transfer.'
        );
    }

    return {
        type,
        qty,
        fromLoc,
        fromBucket,
        toLoc,
        toBucket
    };
}

function applyBalanceDeltas(balances, movement) {
    const next = { ...balances };

    if (movement.fromBucket !== null) {
        const key = `${movement.fromLoc}|${movement.fromBucket}`;
        const current = next[key] || 0;

        if (current < movement.qty) {
            throw createWmsError(
                'WMS_SHORT_STOCK',
                `${movement.fromLoc} has only ${current} unit(s) available.`,
                409
            );
        }

        next[key] = current - movement.qty;
    }

    if (movement.toBucket !== null) {
        const key = `${movement.toLoc}|${movement.toBucket}`;
        next[key] = (next[key] || 0) + movement.qty;
    }

    return next;
}

module.exports = {
    createWmsError,
    validateMovement,
    applyBalanceDeltas
};
