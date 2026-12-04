
'use strict';

const { STOCK_BUCKETS } = require('./constants');

function calculateStock({
    sellable = 0,
    packing = 0,
    qcHold = 0,
    damaged = 0,
    reserved = 0,
    buffer = 0
}) {
    const values = {
        sellable,
        packing,
        qcHold,
        damaged,
        reserved,
        buffer
    };

    for (const [name, value] of Object.entries(values)) {
        if (!Number.isSafeInteger(value) || value < 0) {
            throw new Error(`${name} must be a non-negative integer`);
        }
    }
    const physical = sellable + packing + qcHold + damaged;
    const available = sellable - reserved;
    const shopify = Math.max(0, available - buffer);

    return {
        physical,
        reserved,
        available,
        shopify
    };
}

function calculateStockFromBuckets(balances, reserved = 0, buffer = 0) {
    return calculateStock({
        sellable: balances[STOCK_BUCKETS.SELLABLE] || 0,
        packing: balances[STOCK_BUCKETS.PACKING] || 0,
        qcHold: balances[STOCK_BUCKETS.QC_HOLD] || 0,
        damaged: balances[STOCK_BUCKETS.DAMAGED] || 0,
        reserved,
        buffer
    });
}

module.exports = {
    calculateStock,
    calculateStockFromBuckets
};
