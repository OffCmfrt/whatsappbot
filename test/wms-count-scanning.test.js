
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    normalizeBarcode,
    selectCountLocation,
    recordCountScan,
    getCountDisplay
} = require('../src/services/wms/count-scanning');

const locations = [
    {
        id: 1,
        code: 'R01-S01',
        barcodeValue: 'LOC-R01-S01',
        status: 'Active'
    },
    {
        id: 2,
        code: 'R01-S02',
        barcodeValue: 'LOC-R01-S02',
        status: 'Inactive'
    }
];

const barcodes = [
    {
        skuId: 10,
        barcodeValue: 'OFC0000000010',
        status: 'Active'
    },
    {
        skuId: 11,
        barcodeValue: 'OFC0000000020',
        status: 'Retired',
        replacementCode: 'OFC0000000030'
    }
];

function openSession() {
    return {
        state: 'Open',
        lines: [],
        scans: []
    };
}

test('normalizes a barcode to uppercase', () => {
    assert.equal(normalizeBarcode('  loc-r01-s01 '), 'LOC-R01-S01');
});

test('accepts a shelf location code', () => {
    const result = selectCountLocation(locations, 'R01-S01');
    assert.equal(result.id, 1);
});

test('accepts a shelf location barcode', () => {
    const result = selectCountLocation(locations, 'LOC-R01-S01');
    assert.equal(result.id, 1);
});

test('rejects an unknown shelf location', () => {
    assert.throws(
        () => selectCountLocation(locations, 'LOC-UNKNOWN'),
        { code: 'WMS_LOCATION_NOT_FOUND' }
    );
});

test('rejects an inactive shelf location', () => {
    assert.throws(
        () => selectCountLocation(locations, 'R01-S02'),
        { code: 'WMS_LOCATION_INACTIVE' }
    );
});

test('requires a shelf before scanning a product', () => {
    assert.throws(
        () => recordCountScan({
            session: openSession(),
            currentLocationId: null,
            barcode: 'OFC0000000010',
            barcodes
        }),
        { code: 'WMS_LOCATION_REQUIRED' }
    );
});

test('records the first product scan', () => {
    const result = recordCountScan({
        session: openSession(),
        currentLocationId: 1,
        barcode: 'OFC0000000010',
        barcodes
    });

    assert.equal(result.lines.length, 1);
    assert.equal(result.lines[0].skuId, 10);
    assert.equal(result.lines[0].counted, 1);
});

test('increments quantity for another unit of the same SKU', () => {
    const first = recordCountScan({
        session: openSession(),
        currentLocationId: 1,
        barcode: 'OFC0000000010',
        barcodes
    });

    const second = recordCountScan({
        session: first,
        currentLocationId: 1,
        barcode: 'OFC0000000040',
        barcodes: [
            ...barcodes,
            {
                skuId: 10,
                barcodeValue: 'OFC0000000040',
                status: 'Active'
            }
        ]
    });

    assert.equal(second.lines[0].counted, 2);
});

test('rejects scanning the same physical barcode twice', () => {
    const first = recordCountScan({
        session: openSession(),
        currentLocationId: 1,
        barcode: 'OFC0000000010',
        barcodes
    });

    assert.throws(
        () => recordCountScan({
            session: first,
            currentLocationId: 1,
            barcode: 'OFC0000000010',
            barcodes
        }),
        { code: 'WMS_DUPLICATE_SCAN' }
    );
});

test('rejects an unknown product barcode', () => {
    assert.throws(
        () => recordCountScan({
            session: openSession(),
            currentLocationId: 1,
            barcode: 'UNKNOWN',
            barcodes
        }),
        { code: 'WMS_UNKNOWN_BARCODE' }
    );
});

test('rejects a retired barcode and identifies its replacement', () => {
    assert.throws(
        () => recordCountScan({
            session: openSession(),
            currentLocationId: 1,
            barcode: 'OFC0000000020',
            barcodes
        }),
        {
            code: 'WMS_RETIRED_BARCODE',
            message: /OFC0000000030/
        }
    );
});

test('rejects scanning into a submitted count', () => {
    assert.throws(
        () => recordCountScan({
            session: {
                state: 'Submitted',
                lines: [],
                scans: []
            },
            currentLocationId: 1,
            barcode: 'OFC0000000010',
            barcodes
        }),
        { code: 'WMS_COUNT_NOT_OPEN' }
    );
});

test('hides expected quantity while count is open', () => {
    const result = getCountDisplay({
        state: 'Open',
        lines: [{
            skuId: 10,
            locationId: 1,
            counted: 5,
            recount: null
        }]
    }, {
        '10|1': 8
    });

    assert.equal(result[0].counted, 5);
    assert.equal('expected' in result[0], false);
});

test('shows expected quantity and difference after submission', () => {
    const result = getCountDisplay({
        state: 'Submitted',
        lines: [{
            skuId: 10,
            locationId: 1,
            counted: 5,
            recount: null
        }]
    }, {
        '10|1': 8
    });

    assert.equal(result[0].expected, 8);
    assert.equal(result[0].difference, -3);
});

test('uses recount when calculating final difference', () => {
    const result = getCountDisplay({
        state: 'Submitted',
        lines: [{
            skuId: 10,
            locationId: 1,
            counted: 5,
            recount: 7
        }]
    }, {
        '10|1': 8
    });

    assert.equal(result[0].final, 7);
    assert.equal(result[0].difference, -1);
});

test('rejects an invalid count session for display', () => {
    assert.throws(() => getCountDisplay(null));
});
