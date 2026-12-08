
'use strict';

const STOCK_BUCKETS = Object.freeze({
    SELLABLE: 'Sellable',
    PACKING: 'Packing',
    QC_HOLD: 'QCHold',
    DAMAGED: 'Damaged'
});

const MOVEMENT_TYPES = Object.freeze({
    INITIAL_STOCK: 'INITIAL_STOCK',
    INWARD: 'INWARD',
    INWARD_DAMAGED: 'INWARD_DAMAGED',
    PACK_START: 'PACK_START',
    PACK_COMPLETE: 'PACK_COMPLETE',
    PACK_ABORT: 'PACK_ABORT',
    RETURN_IN: 'RETURN_IN',
    QC_PASS: 'QC_PASS',
    QC_FAIL: 'QC_FAIL',
    DAMAGE_FOUND: 'DAMAGE_FOUND',
    WRITE_OFF: 'WRITE_OFF',
    RETURN_TO_MANUFACTURER: 'RETURN_TO_MANUFACTURER',
    TRANSFER: 'TRANSFER',
    ADJUSTMENT: 'ADJUSTMENT'
});

const ANY_BUCKET = '*';

const RULES = Object.freeze({
    INITIAL_STOCK: [{ from: null, to: STOCK_BUCKETS.SELLABLE }],
    INWARD: [{ from: null, to: STOCK_BUCKETS.SELLABLE }],
    INWARD_DAMAGED: [{ from: null, to: STOCK_BUCKETS.DAMAGED }],
    PACK_START: [{ from: STOCK_BUCKETS.SELLABLE, to: STOCK_BUCKETS.PACKING }],
    PACK_COMPLETE: [{ from: STOCK_BUCKETS.PACKING, to: null }],
    PACK_ABORT: [{ from: STOCK_BUCKETS.PACKING, to: STOCK_BUCKETS.SELLABLE }],
    RETURN_IN: [{ from: null, to: STOCK_BUCKETS.QC_HOLD }],
    QC_PASS: [{ from: STOCK_BUCKETS.QC_HOLD, to: STOCK_BUCKETS.SELLABLE }],
    QC_FAIL: [{ from: STOCK_BUCKETS.QC_HOLD, to: STOCK_BUCKETS.DAMAGED }],
    DAMAGE_FOUND: [{ from: STOCK_BUCKETS.SELLABLE, to: STOCK_BUCKETS.DAMAGED }],
    WRITE_OFF: [{ from: STOCK_BUCKETS.DAMAGED, to: null }],
    RETURN_TO_MANUFACTURER: [
        { from: STOCK_BUCKETS.DAMAGED, to: null },
        { from: STOCK_BUCKETS.SELLABLE, to: null }
    ],
    TRANSFER: [
        { from: STOCK_BUCKETS.SELLABLE, to: STOCK_BUCKETS.SELLABLE },
        { from: STOCK_BUCKETS.QC_HOLD, to: STOCK_BUCKETS.QC_HOLD },
        { from: STOCK_BUCKETS.DAMAGED, to: STOCK_BUCKETS.DAMAGED }
    ],
    ADJUSTMENT: [
        { from: null, to: ANY_BUCKET },
        { from: ANY_BUCKET, to: null }
    ]
});

function isLegalTransition(type, fromBucket, toBucket) {
    const rules = RULES[type];

    if (!rules) {
        return false;
    }

    return rules.some(rule => {
        const fromMatches =
            rule.from === ANY_BUCKET || rule.from === fromBucket;

        const toMatches =
            rule.to === ANY_BUCKET || rule.to === toBucket;

        return fromMatches && toMatches;
    });
}

const VALID_BUCKETS = Object.freeze(
    Object.values(STOCK_BUCKETS)
);

const VALID_MOVEMENT_TYPES = Object.freeze(
    Object.values(MOVEMENT_TYPES)
);

module.exports = {
    STOCK_BUCKETS,
    MOVEMENT_TYPES,
    VALID_BUCKETS,
    VALID_MOVEMENT_TYPES,
    RULES,
    isLegalTransition
};
