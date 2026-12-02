
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    LOCATION_TYPES,
    LOCATION_STATUS,
    generateShelfCode,
    generateLocationBarcode,
    validateLocation,
    generateRack
} = require('../src/services/wms/locations');

test('generates a valid shelf code', () => {
    assert.equal(generateShelfCode(1, 3), 'R01-S03');
});

test('pads rack and shelf numbers', () => {
    assert.equal(generateShelfCode(2, 5), 'R02-S05');
});

test('rejects invalid rack numbers', () => {
    assert.throws(() => generateShelfCode(0, 1));
    assert.throws(() => generateShelfCode(100, 1));
});

test('rejects invalid shelf numbers', () => {
    assert.throws(() => generateShelfCode(1, 0));
    assert.throws(() => generateShelfCode(1, 100));
});

test('generates location barcode', () => {
    assert.equal(
        generateLocationBarcode('R01-S03'),
        'LOC-R01-S03'
    );
});

test('generates barcode for a working area', () => {
    assert.equal(
        generateLocationBarcode('PACK-1'),
        'LOC-PACK-1'
    );
});

test('rejects invalid location codes', () => {
    assert.throws(() => generateLocationBarcode('invalid code'));
});

test('accepts a valid storage location', () => {
    const location = validateLocation({
        code: 'r01-s03',
        type: 'Storage'
    });

    assert.equal(location.code, 'R01-S03');
    assert.equal(location.status, 'Active');
    assert.equal(location.barcodeValue, 'LOC-R01-S03');
});

test('accepts a valid packing area', () => {
    const location = validateLocation({
        code: 'pack-1',
        type: 'Packing'
    });

    assert.equal(location.code, 'PACK-1');
    assert.equal(location.barcodeValue, 'LOC-PACK-1');
});

test('rejects invalid location types', () => {
    assert.throws(() => validateLocation({
        code: 'R01-S03',
        type: 'Unknown'
    }));
});

test('rejects invalid location status', () => {
    assert.throws(() => validateLocation({
        code: 'R01-S03',
        type: 'Storage',
        status: 'Deleted'
    }));
});

test('rejects rack codes with non-storage types', () => {
    assert.throws(() => validateLocation({
        code: 'R01-S03',
        type: 'Packing'
    }));
});

test('generates all shelves in a rack', () => {
    const shelves = generateRack(1, 3);

    assert.equal(shelves.length, 3);
    assert.deepEqual(
        shelves.map(shelf => shelf.code),
        ['R01-S01', 'R01-S02', 'R01-S03']
    );
});

test('generates barcode values for every shelf', () => {
    const shelves = generateRack(2, 2);

    assert.deepEqual(
        shelves.map(shelf => shelf.barcodeValue),
        ['LOC-R02-S01', 'LOC-R02-S02']
    );
});

test('rejects invalid rack shelf counts', () => {
    assert.throws(() => generateRack(1, 0));
    assert.throws(() => generateRack(1, 100));
});

test('exposes the approved location types and statuses', () => {
    assert.deepEqual(LOCATION_TYPES, [
        'Storage',
        'Inward',
        'Packing',
        'QC',
        'Damaged',
        'Quarantine'
    ]);

    assert.deepEqual(LOCATION_STATUS, [
        'Active',
        'Inactive'
    ]);
});
