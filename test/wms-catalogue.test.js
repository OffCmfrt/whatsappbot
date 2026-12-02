
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    VALID_SIZES,
    validateProduct,
    validateColour,
    generateSkuKey,
    validateSku
} = require('../src/services/wms/catalogue');

test('accepts a valid product', () => {
    const product = validateProduct({
        name: 'Classic Hoodie',
        stylePrefix: 'hen'
    });

    assert.equal(product.name, 'Classic Hoodie');
    assert.equal(product.stylePrefix, 'HEN');
});

test('rejects an empty product name', () => {
    assert.throws(() => validateProduct({
        name: '',
        stylePrefix: 'HEN'
    }));
});

test('rejects an invalid style prefix', () => {
    assert.throws(() => validateProduct({
        name: 'Classic Hoodie',
        stylePrefix: 'HENRY'
    }));
});

test('accepts and normalizes a valid colour', () => {
    const colour = validateColour({
        code: 'blk',
        name: 'Black'
    });

    assert.deepEqual(colour, {
        code: 'BLK',
        name: 'Black'
    });
});

test('rejects invalid colour codes', () => {
    assert.throws(() => validateColour({
        code: 'B',
        name: 'Black'
    }));
});

test('generates the correct SKU key', () => {
    assert.equal(
        generateSkuKey('hen', 1, 'blk', 'm'),
        'HEN001-BLK-M'
    );
});

test('rejects invalid SKU sequence numbers', () => {
    assert.throws(() => generateSkuKey('HEN', 0, 'BLK', 'M'));
    assert.throws(() => generateSkuKey('HEN', 1000, 'BLK', 'M'));
});

test('rejects invalid sizes', () => {
    assert.throws(() => generateSkuKey('HEN', 1, 'BLK', 'XXXL'));
});

test('contains exactly the approved sizes', () => {
    assert.deepEqual(VALID_SIZES, [
        'XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', 'FREE'
    ]);
});

test('accepts a valid SKU', () => {
    const sku = validateSku({
        colourCode: 'blk',
        size: 'm',
        cost: 500,
        price: 999,
        mrp: 1200
    });

    assert.equal(sku.colourCode, 'BLK');
    assert.equal(sku.size, 'M');
    assert.equal(sku.price, 999);
});

test('rejects invalid SKU colour codes', () => {
    assert.throws(() => validateSku({
        colourCode: 'B',
        size: 'M',
        cost: 500,
        price: 999,
        mrp: 1200
    }));
});

test('rejects invalid SKU sizes', () => {
    assert.throws(() => validateSku({
        colourCode: 'BLK',
        size: 'XXXL',
        cost: 500,
        price: 999,
        mrp: 1200
    }));
});

test('rejects negative prices', () => {
    assert.throws(() => validateSku({
        colourCode: 'BLK',
        size: 'M',
        cost: -10,
        price: 999,
        mrp: 1200
    }));
});

test('rejects selling price above MRP', () => {
    assert.throws(() => validateSku({
        colourCode: 'BLK',
        size: 'M',
        cost: 500,
        price: 1500,
        mrp: 1200
    }));
});
