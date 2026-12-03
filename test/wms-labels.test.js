
'use strict';

/**
 * WMS Phase 2 — pure label rendering tests (plan §6.3).
 *
 * No database, no printer: these assert the ZPL geometry, the field order and the
 * injection guards that the print routes rely on. The live mint/resolve/replace
 * round-trip is covered by wms-db-live.test.js.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const labels = require('../src/services/wms/labels');
const { generateBarcode } = require('../src/services/wms/barcodes');

const VALID = generateBarcode(1);   // a real 13-char OFC code

// ── sanitizeField ───────────────────────────────────────────────────────────

test('sanitizeField strips the ZPL command characters', () => {
    assert.equal(labels.sanitizeField('A^B~C\\D'), 'ABCD');
});

test('sanitizeField collapses whitespace and trims', () => {
    assert.equal(labels.sanitizeField('  tee   black   m  '), 'tee black m');
});

test('sanitizeField caps length at MAX_FIELD_LEN', () => {
    const out = labels.sanitizeField('x'.repeat(80));
    assert.equal(out.length, labels.MAX_FIELD_LEN);
});

test('sanitizeField tolerates null/undefined', () => {
    assert.equal(labels.sanitizeField(null), '');
    assert.equal(labels.sanitizeField(undefined), '');
});

// ── buildHeading ──────────────────────────────────────────────────────────────

test('buildHeading joins name · colour · size', () => {
    assert.equal(
        labels.buildHeading({ productName: 'Tee', colour: 'Black', size: 'M' }),
        'Tee · Black · M'
    );
});

test('buildHeading drops empty pieces (no dangling separators)', () => {
    assert.equal(labels.buildHeading({ productName: 'Tee', size: 'M' }), 'Tee · M');
    assert.equal(labels.buildHeading({}), '');
});

test('buildHeading sanitises each field before joining', () => {
    assert.equal(
        labels.buildHeading({ productName: 'A^B', colour: 'Black' }),
        'AB · Black'
    );
});

// ── buildSkuLabelZpl ────────────────────────────────────────────────────────

test('sku label is a complete ZPL document with the locked geometry', () => {
    const zpl = labels.buildSkuLabelZpl({
        productName: 'Tee', colour: 'Black', size: 'M',
        skuKey: 'offcomfrt-tee-m', barcodeValue: VALID, copies: 3
    });
    assert.ok(zpl.startsWith('^XA'), 'opens with ^XA');
    assert.ok(zpl.trimEnd().endsWith('^XZ'), 'closes with ^XZ');
    assert.ok(zpl.includes('^CI28'), 'UTF-8 codepage');
    assert.ok(zpl.includes('^PW400'), 'label width 50mm @203dpi');
    assert.ok(zpl.includes('^LL200'), 'label length 25mm @203dpi');
    assert.ok(zpl.includes('^BY2,2,60^BCN,60,Y,N,N'), 'Code 128 module set');
    assert.ok(zpl.includes('^PQ3,0,1,Y'), 'honours the copies count');
});

test('sku label prints the human-readable code and brand line', () => {
    const zpl = labels.buildSkuLabelZpl({
        productName: 'Tee', skuKey: 'offcomfrt-tee-m', barcodeValue: VALID
    });
    // The barcode is encoded as its own ^FD field right after the bar-code command.
    assert.ok(zpl.includes(`^FD${VALID}^FS`), 'barcode value present as field data');
    assert.ok(zpl.includes(labels.BRAND_LINE), 'brand line present');
});

test('sku label rejects an invalid barcode with WMS_INVALID_BARCODE', () => {
    assert.throws(
        () => labels.buildSkuLabelZpl({ skuKey: 'k', barcodeValue: 'NOPE123' }),
        (err) => err.code === 'WMS_INVALID_BARCODE' && err.status === 422
    );
});

test('sku label rejects bad copy counts with WMS_INVALID_COPIES', () => {
    const base = { skuKey: 'k', barcodeValue: VALID };
    assert.throws(() => labels.buildSkuLabelZpl({ ...base, copies: 0 }), (e) => e.code === 'WMS_INVALID_COPIES');
    assert.throws(() => labels.buildSkuLabelZpl({ ...base, copies: -5 }), (e) => e.code === 'WMS_INVALID_COPIES');
    assert.throws(() => labels.buildSkuLabelZpl({ ...base, copies: labels.MAX_COPIES + 1 }), (e) => e.code === 'WMS_INVALID_COPIES');
});

test('sku label strips injected commands from a product name', () => {
    const zpl = labels.buildSkuLabelZpl({
        productName: 'Evil^XA^PW9999', skuKey: 'k', barcodeValue: VALID
    });
    assert.ok(!zpl.includes('Evil^XA'), 'command chars must not survive sanitisation');
    assert.ok(!zpl.includes('^PW9999'), 'injected width must not override geometry');
    assert.ok(zpl.includes('^PW400'), 'canonical geometry intact');
});

// ── buildLocationLabelZpl ─────────────────────────────────────────────────────

test('location label requires the LOC prefix', () => {
    assert.throws(
        () => labels.buildLocationLabelZpl({ code: 'A1', barcodeValue: 'OFC0000000001' }),
        (e) => e.code === 'WMS_INVALID_BARCODE' && err_is_422(e)
    );
    function err_is_422(e) { return e.status === 422; }
});

test('location label renders a LOC code with valid geometry', () => {
    const zpl = labels.buildLocationLabelZpl({ code: 'LOC-A1', barcodeValue: 'LOC-A1', copies: 2 });
    assert.ok(zpl.startsWith('^XA') && zpl.trimEnd().endsWith('^XZ'));
    assert.ok(zpl.includes('^PW400') && zpl.includes('^LL200'));
    assert.ok(zpl.includes('^BY2,2,60^BCN,60,Y,N,N'));
    assert.ok(zpl.includes('^PQ2,0,1,Y'));
    assert.ok(zpl.includes('^FDLOC-A1^FS'));
});
