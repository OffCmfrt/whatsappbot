
'use strict';

const { createWmsError } = require('./ledger');

function normalizeBarcode(value) {
    return typeof value === 'string'
        ? value.trim().toUpperCase()
        : '';
}

function selectCountLocation(locations, scannedValue) {
    const barcode = normalizeBarcode(scannedValue);

    if (!barcode) {
        throw new Error('Scan or enter a shelf location.');
    }

    const location = locations.find(item =>
        item.code === barcode ||
        item.barcodeValue === barcode
    );

    if (!location) {
        throw createWmsError(
            'WMS_LOCATION_NOT_FOUND',
            `No location with barcode ${barcode}.`,
            404
        );
    }

    if (location.status !== 'Active') {
        throw createWmsError(
            'WMS_LOCATION_INACTIVE',
            'This location is inactive.'
        );
    }

    return location;
}

function recordCountScan({
    session,
    currentLocationId,
    barcode,
    barcodes
}) {
    if (!session || session.state !== 'Open') {
        throw createWmsError(
            'WMS_COUNT_NOT_OPEN',
            'Only an open count can accept scans.'
        );
    }

    if (!Number.isSafeInteger(currentLocationId) || currentLocationId <= 0) {
        throw createWmsError(
            'WMS_LOCATION_REQUIRED',
            'Scan a shelf before scanning products.'
        );
    }

    const scannedBarcode = normalizeBarcode(barcode);

    if (!scannedBarcode) {
        throw new Error('Scan a product barcode.');
    }

    const product = barcodes.find(item =>
        item.barcodeValue === scannedBarcode
    );

    if (!product) {
        throw createWmsError(
            'WMS_UNKNOWN_BARCODE',
            'Unknown barcode. Set this unit aside.'
        );
    }

    if (product.status === 'Retired') {
        throw createWmsError(
            'WMS_RETIRED_BARCODE',
            `This barcode has been retired. Use ${product.replacementCode || 'the replacement label'}.`
        );
    }

    if (product.status !== 'Active') {
        throw createWmsError(
            'WMS_UNKNOWN_BARCODE',
            'This barcode is not active.'
        );
    }

    const alreadyScanned = (session.scans || []).some(scan =>
        scan.barcodeValue === scannedBarcode
    );

    if (alreadyScanned) {
        throw createWmsError(
            'WMS_DUPLICATE_SCAN',
            'This unit has already been scanned.'
        );
    }

    const existingLine = session.lines.find(line =>
        line.skuId === product.skuId &&
        line.locationId === currentLocationId
    );

    const lines = existingLine
        ? session.lines.map(line =>
            line === existingLine
                ? { ...line, counted: line.counted + 1 }
                : line
        )
        : [
            ...session.lines,
            {
                skuId: product.skuId,
                locationId: currentLocationId,
                counted: 1,
                recount: null
            }
        ];

    const scans = [
        ...(session.scans || []),
        {
            barcodeValue: scannedBarcode,
            skuId: product.skuId,
            locationId: currentLocationId
        }
    ];

    return {
        ...session,
        lines,
        scans
    };
}

function getCountDisplay(session, expectedByKey = {}) {
    if (!session || !Array.isArray(session.lines)) {
        throw new Error('A valid count session is required.');
    }

    return session.lines.map(line => {
        const result = {
            skuId: line.skuId,
            locationId: line.locationId,
            counted: line.counted,
            final: line.recount ?? line.counted
        };

        if (session.state !== 'Open') {
            const key = `${line.skuId}|${line.locationId}`;
            const expected = expectedByKey[key] ?? 0;

            result.expected = expected;
            result.difference = result.final - expected;
        }

        return result;
    });
}

module.exports = {
    normalizeBarcode,
    selectCountLocation,
    recordCountScan,
    getCountDisplay
};
