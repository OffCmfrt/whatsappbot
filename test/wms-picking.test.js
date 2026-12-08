
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { allocatePicks } = require('../src/services/wms/picking');

test('picks from shelves with the most stock first', () => {
    const result = allocatePicks(7, [
        { locationId: 'SHELF-A', quantity: 2 },
        { locationId: 'SHELF-B', quantity: 5 },
        { locationId: 'SHELF-C', quantity: 4 }
    ]);

    assert.deepEqual(result, [
        { locationId: 'SHELF-B', qty: 5 },
        { locationId: 'SHELF-C', qty: 2 }
    ]);
});

test('rejects picking more than available stock', () => {
    assert.throws(
        () => allocatePicks(10, [
            { locationId: 'SHELF-A', quantity: 3 },
            { locationId: 'SHELF-B', quantity: 2 }
        ]),
        /Only 5 unit\(s\) available to reserve/
    );
});

test('rejects zero required quantity', () => {
    assert.throws(
        () => allocatePicks(0, []),
        /positive whole number/
    );
});

test('does not create picks from empty shelves', () => {
    const result = allocatePicks(2, [
        { locationId: 'SHELF-A', quantity: 0 },
        { locationId: 'SHELF-B', quantity: 3 }
    ]);

    assert.deepEqual(result, [
        { locationId: 'SHELF-B', qty: 2 }
    ]);
});
