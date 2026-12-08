
'use strict';

const { STOCK_BUCKETS, MOVEMENT_TYPES } = require('./constants');
const { createWmsError } = require('./ledger');

const TRANSFER_BUCKETS = Object.freeze([
    STOCK_BUCKETS.SELLABLE,
    STOCK_BUCKETS.QC_HOLD,
    STOCK_BUCKETS.DAMAGED
]);

function validateTransfer({
    skuId,
    qty,
    fromLocationId,
    toLocationId,
    bucket
}) {
    if (!Number.isSafeInteger(skuId) || skuId <= 0) {
        throw new Error('A valid SKU ID is required.');
    }

    if (!Number.isSafeInteger(qty) || qty <= 0) {
        throw new Error('Transfer quantity must be a whole number above zero.');
    }

    if (
        !Number.isSafeInteger(fromLocationId) ||
        fromLocationId <= 0 ||
        !Number.isSafeInteger(toLocationId) ||
        toLocationId <= 0
    ) {
        throw new Error('Valid source and destination locations are required.');
    }

    if (fromLocationId === toLocationId) {
        throw createWmsError(
            'WMS_INVALID_TRANSFER',
            'Source and destination locations must be different.'
        );
    }

    if (!TRANSFER_BUCKETS.includes(bucket)) {
        throw createWmsError(
            'WMS_INVALID_TRANSFER_BUCKET',
            'This stock bucket cannot be transferred.'
        );
    }

    return {
        type: MOVEMENT_TYPES.TRANSFER,
        skuId,
        qty,
        fromLocationId,
        toLocationId,
        fromBucket: bucket,
        toBucket: bucket
    };
}

function validateTransferQuantity(requestedQty, availableQty) {
    if (
        !Number.isSafeInteger(requestedQty) ||
        requestedQty <= 0 ||
        !Number.isSafeInteger(availableQty) ||
        availableQty < 0
    ) {
        throw new Error('Transfer quantities must be valid whole numbers.');
    }

    if (requestedQty > availableQty) {
        throw createWmsError(
            'WMS_SHORT_STOCK',
            `Only ${availableQty} unit(s) are available at the source location.`,
            409
        );
    }

    return true;
}

module.exports = {
    TRANSFER_BUCKETS,
    validateTransfer,
    validateTransferQuantity
};
