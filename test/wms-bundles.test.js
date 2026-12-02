
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { explode } = require('../src/services/wms/bundles');

test('explodes a combo into its component SKUs', () => {
    const result = explode('COMBO-01', 2, {
        'COMBO-01': [
            { componentSkuId: 'TSHIRT-01', componentQty: 2 },
            { componentSkuId: 'CAP-01', componentQty: 1 }
        ]
    });

    assert.deepEqual(result, [
        { skuId: 'TSHIRT-01', qty: 4 },
        { skuId: 'CAP-01', qty: 2 }
    ]);
});

test('keeps a normal SKU as a single order line', () => {
    assert.deepEqual(
        explode('TSHIRT-01', 3, {}),
        [{ skuId: 'TSHIRT-01', qty: 3 }]
    );
});

test('rejects zero quantity', () => {
    assert.throws(
        () => explode('COMBO-01', 0, {}),
        /positive whole number/
    );
});

test('rejects an empty combo', () => {
    assert.throws(
        () => explode('COMBO-01', 1, {
            'COMBO-01': []
        }),
        /at least one component/
    );
});

test('rejects a combo containing itself', () => {
    assert.throws(
        () => explode('COMBO-01', 1, {
            'COMBO-01': [
                { componentSkuId: 'COMBO-01', componentQty: 1 }
            ]
        }),
        /cannot contain itself/
    );
});
