
'use strict';

/**
 * WMS Phase 2 — label rendering (pure, no database).
 *
 * Plan §6.3: a 50 × 25 mm direct-thermal label at 203 dpi is
 *   ^PW400 ^LL200, Code 128 via ^BY2,2,60 ^BCN,60,Y,N,N, copies via ^PQ{n},0,1,Y,
 *   ^CI28 for UTF-8, and the field order is:
 *     product name · colour · size
 *     SKU key
 *     Code 128 (with the human-readable text under it)
 *     brand line
 *
 * Every free-text field is stripped of the ZPL command characters (^ ~ \) and
 * truncated to 32 characters before it reaches the printer, so an operator-typed
 * product name can never inject a command or blow the label geometry. The barcode
 * value itself is machine-generated (see barcodes.js) and validated separately.
 *
 * No scanner or printer is touched here; this returns the ZPL string that a route
 * hands to the print queue / a raw socket. A PDF sheet for an off-site print shop
 * is a later slice (§20 flags it, §6.3 mentions it) and reuses labelExportService.
 */

const { validateBarcode } = require('./barcodes');

const BRAND_LINE = 'OFFCOMFRT';
const MAX_FIELD_LEN = 32;
const MAX_COPIES = 1000;

/** Strip ZPL command characters and cap length (§6.3). */
function sanitizeField(value) {
    const text = String(value == null ? '' : value)
        .replace(/[\^~\\]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return text.slice(0, MAX_FIELD_LEN);
}

/**
 * Compose the "name · colour · size" heading. Empty pieces are dropped so a
 * one-size product does not print dangling separators.
 */
function buildHeading({ productName, colour, size } = {}) {
    return [productName, colour, size]
        .map(sanitizeField)
        .filter(Boolean)
        .join(' · ');
}

function assertBarcode(barcodeValue) {
    const value = String(barcodeValue || '').trim().toUpperCase();
    if (!validateBarcode(value)) {
        const err = new Error(`"${value}" is not a valid OFC barcode.`);
        err.code = 'WMS_INVALID_BARCODE';
        err.status = 422;
        throw err;
    }
    return value;
}

function normaliseCopies(copies) {
    const n = Number(copies);
    if (!Number.isSafeInteger(n) || n < 1) {
        const err = new Error('Copies must be a whole number of one or more.');
        err.code = 'WMS_INVALID_COPIES';
        err.status = 422;
        throw err;
    }
    if (n > MAX_COPIES) {
        const err = new Error(`A single ZPL job may print at most ${MAX_COPIES} copies.`);
        err.code = 'WMS_INVALID_COPIES';
        err.status = 422;
        throw err;
    }
    return n;
}

/**
 * @returns {string} a complete ZPL document for one SKU label, repeated by ^PQ.
 */
function buildSkuLabelZpl({
    productName = '',
    colour = '',
    size = '',
    skuKey = '',
    barcodeValue,
    copies = 1,
    brand = BRAND_LINE
} = {}) {
    const code = assertBarcode(barcodeValue);
    const heading = buildHeading({ productName, colour, size });
    const key = sanitizeField(skuKey);
    const brandLine = sanitizeField(brand) || BRAND_LINE;
    const q = normaliseCopies(copies);

    const lines = [
        '^XA',
        '^CI28',
        '^PW400',
        '^LL200',
        `^FO40,30^A0N,28,28^FD${heading}^FS`,
        `^FO40,70^A0N,24,24^FD${key}^FS`,
        '^FO40,105^BY2,2,60^BCN,60,Y,N,N',
        `^FD${code}^FS`,
        `^FO40,178^A0N,20,20^FD${brandLine}^FS`,
        `^PQ${q},0,1,Y`,
        '^XZ'
    ];

    return lines.join('\n');
}

/** A location label: LOC- code as the human text, its barcode beneath (§4.5). */
function buildLocationLabelZpl({ code, barcodeValue, copies = 1 } = {}) {
    const locCode = sanitizeField(code);
    const scanned = String(barcodeValue || '').trim().toUpperCase();
    const q = normaliseCopies(copies);

    if (!scanned.startsWith('LOC')) {
        const err = new Error('A location barcode must begin with the LOC prefix.');
        err.code = 'WMS_INVALID_BARCODE';
        err.status = 422;
        throw err;
    }

    const lines = [
        '^XA',
        '^CI28',
        '^PW400',
        '^LL200',
        `^FO40,30^A0N,30,30^FD${locCode}^FS`,
        '^FO40,105^BY2,2,60^BCN,60,Y,N,N',
        `^FD${scanned}^FS`,
        `^PQ${q},0,1,Y`,
        '^XZ'
    ];

    return lines.join('\n');
}

module.exports = {
    BRAND_LINE,
    MAX_FIELD_LEN,
    MAX_COPIES,
    sanitizeField,
    buildHeading,
    buildSkuLabelZpl,
    buildLocationLabelZpl
};
