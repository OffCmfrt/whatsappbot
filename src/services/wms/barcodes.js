
'use strict';

/**
 * WMS Phase 2 — barcode symbology (pure, no database).
 *
 * This is the junior module the build plan says we "already own" (§3.3, §6). It
 * is reused rather than rewritten: the Luhn algorithm and the OFC shape below are
 * carried over verbatim from the existing working implementation so a label that
 * was minted before the WMS existed still reads back identically after it.
 *
 * Shape (plan §6.1, §6.2, §6.6): `OFC` + 9 digits + 1 Luhn check digit = 13
 * characters. §6.1 commits Code 128 to "13 characters" and the hardware
 * acceptance in §6.6 counts "13 characters each", so the total length is the
 * load-bearing contract — the sequence occupies 9 digits and the check digit the
 * tenth. Minting itself (drawing the sequence) lives in barcodes-db.js; this
 * module is pure so it can be unit-tested without a server.
 */

// Calculate the Luhn check digit for a 9-digit sequence.
function calculateCheckDigit(sequence) {
    if (!/^\d{9}$/.test(sequence)) {
        throw new Error('Sequence must contain exactly 9 digits.');
    }

    let sum = 0;

    for (let i = sequence.length - 1; i >= 0; i--) {
        let digit = Number(sequence[i]);

        if ((sequence.length - 1 - i) % 2 === 1) {
            digit *= 2;

            if (digit > 9) {
                digit -= 9;
            }
        }

        sum += digit;
    }

    return String((10 - (sum % 10)) % 10);
}

// Generate a 13-character OFFCOMFRT barcode.
function generateBarcode(sequenceNumber) {
    if (
        !Number.isSafeInteger(sequenceNumber) ||
        sequenceNumber < 1 ||
        sequenceNumber > 999999999
    ) {
        throw new Error(
            'Sequence number must be between 1 and 999999999.'
        );
    }

    const sequence = String(sequenceNumber).padStart(9, '0');
    const checkDigit = calculateCheckDigit(sequence);

    return `OFC${sequence}${checkDigit}`;
}

// Validate an existing OFFCOMFRT barcode.
function validateBarcode(barcode) {
    if (typeof barcode !== 'string' || !/^OFC\d{10}$/.test(barcode)) {
        return false;
    }

    const sequence = barcode.slice(3, 12);
    const checkDigit = barcode.slice(12);

    return calculateCheckDigit(sequence) === checkDigit;
}

module.exports = {
    calculateCheckDigit,
    generateBarcode,
    validateBarcode
};
