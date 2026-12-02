
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    calculateCheckDigit,
    generateBarcode,
    validateBarcode
} = require('../src/services/wms/barcodes');

test('generates a 13-character barcode', () => {
    const barcode = generateBarcode(123);

    assert.equal(barcode.length, 13);
    assert.match(barcode, /^OFC\d{10}$/);
});

test('pads sequence numbers to 9 digits', () => {
    const barcode = generateBarcode(123);

    assert.equal(barcode.slice(3, 12), '000000123');
});

test('generates a valid check digit', () => {
    const barcode = generateBarcode(123);

    assert.equal(
        barcode[12],
        calculateCheckDigit('000000123')
    );
});

test('validates a generated barcode', () => {
    const barcode = generateBarcode(123);

    assert.equal(validateBarcode(barcode), true);
});

test('rejects a barcode with an incorrect check digit', () => {
    const barcode = generateBarcode(123);
    const wrongBarcode = barcode.slice(0, -1) +
        (barcode.endsWith('0') ? '1' : '0');

    assert.equal(validateBarcode(wrongBarcode), false);
});

test('rejects invalid barcode formats', () => {
    assert.equal(validateBarcode('ABC123'), false);
    assert.equal(validateBarcode('OFC123'), false);
    assert.equal(validateBarcode(null), false);
});

test('rejects invalid sequence numbers', () => {
    assert.throws(() => generateBarcode(0));
    assert.throws(() => generateBarcode(-1));
    assert.throws(() => generateBarcode(1000000000));
    assert.throws(() => generateBarcode(1.5));
});

test('rejects invalid check digit input', () => {
    assert.throws(() => calculateCheckDigit('123'));
});
