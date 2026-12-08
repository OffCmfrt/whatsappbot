
'use strict';

const LOCATION_TYPES = Object.freeze([
    'Storage',
    'Inward',
    'Packing',
    'QC',
    'Damaged',
    'Quarantine'
]);

const LOCATION_STATUS = Object.freeze([
    'Active',
    'Inactive'
]);

function generateShelfCode(rackNumber, shelfNumber) {
    if (
        !Number.isSafeInteger(rackNumber) ||
        rackNumber < 1 ||
        rackNumber > 99
    ) {
        throw new Error('Rack number must be between 1 and 99.');
    }

    if (
        !Number.isSafeInteger(shelfNumber) ||
        shelfNumber < 1 ||
        shelfNumber > 99
    ) {
        throw new Error('Shelf number must be between 1 and 99.');
    }

    const rack = String(rackNumber).padStart(2, '0');
    const shelf = String(shelfNumber).padStart(2, '0');

    return `R${rack}-S${shelf}`;
}

function generateLocationBarcode(locationCode) {
    if (
        typeof locationCode !== 'string' ||
        !/^(R\d{2}-S\d{2}|[A-Z][A-Z0-9-]*)$/.test(locationCode)
    ) {
        throw new Error('Invalid location code.');
    }

    return `LOC-${locationCode}`;
}

function validateLocation(location) {
    if (!location || typeof location !== 'object') {
        throw new Error('Location details are required.');
    }

    const code = typeof location.code === 'string'
        ? location.code.trim().toUpperCase()
        : '';

    const type = location.type;
    const status = location.status || 'Active';

    if (!/^(R\d{2}-S\d{2}|[A-Z][A-Z0-9-]*)$/.test(code)) {
        throw new Error('Invalid location code.');
    }

    if (!LOCATION_TYPES.includes(type)) {
        throw new Error('Invalid location type.');
    }

    if (!LOCATION_STATUS.includes(status)) {
        throw new Error('Invalid location status.');
    }

    if (
        code.startsWith('R') &&
        type !== 'Storage'
    ) {
        throw new Error('Rack and shelf locations must be Storage locations.');
    }

    return {
        ...location,
        code,
        type,
        status,
        barcodeValue: generateLocationBarcode(code)
    };
}

function generateRack(rackNumber, shelfCount) {
    if (
        !Number.isSafeInteger(shelfCount) ||
        shelfCount < 1 ||
        shelfCount > 99
    ) {
        throw new Error('Shelf count must be between 1 and 99.');
    }

    return Array.from(
        { length: shelfCount },
        (_, index) => {
            const code = generateShelfCode(
                rackNumber,
                index + 1
            );

            return {
                code,
                type: 'Storage',
                status: 'Active',
                barcodeValue: generateLocationBarcode(code)
            };
        }
    );
}

module.exports = {
    LOCATION_TYPES,
    LOCATION_STATUS,
    generateShelfCode,
    generateLocationBarcode,
    validateLocation,
    generateRack
};
