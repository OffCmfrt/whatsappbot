
'use strict';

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
