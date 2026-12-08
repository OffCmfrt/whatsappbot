
'use strict';

const VALID_SIZES = Object.freeze([
    'XS',
    'S',
    'M',
    'L',
    'XL',
    'XXL',
    '3XL',
    'FREE'
]);

function validateProduct(product) {
    if (!product || typeof product !== 'object') {
        throw new Error('Product details are required.');
    }

    const name = typeof product.name === 'string'
        ? product.name.trim()
        : '';

    const stylePrefix = typeof product.stylePrefix === 'string'
        ? product.stylePrefix.trim().toUpperCase()
        : '';

    if (!name) {
        throw new Error('Product name is required.');
    }

    if (!/^[A-Z]{3}$/.test(stylePrefix)) {
        throw new Error('Style prefix must contain exactly 3 letters.');
    }

    return {
        ...product,
        name,
        stylePrefix
    };
}

function validateColour(colour) {
    if (!colour || typeof colour !== 'object') {
        throw new Error('Colour details are required.');
    }

    const code = typeof colour.code === 'string'
        ? colour.code.trim().toUpperCase()
        : '';

    const name = typeof colour.name === 'string'
        ? colour.name.trim()
        : '';

    if (!/^[A-Z]{2,4}$/.test(code)) {
        throw new Error('Colour code must contain 2 to 4 letters.');
    }

    if (!name) {
        throw new Error('Colour name is required.');
    }

    return {
        code,
        name
    };
}

function generateSkuKey(stylePrefix, sequenceNumber, colourCode, size) {
    const prefix = typeof stylePrefix === 'string'
        ? stylePrefix.trim().toUpperCase()
        : '';

    const colour = typeof colourCode === 'string'
        ? colourCode.trim().toUpperCase()
        : '';

    const normalizedSize = typeof size === 'string'
        ? size.trim().toUpperCase()
        : '';

    if (!/^[A-Z]{3}$/.test(prefix)) {
        throw new Error('Style prefix must contain exactly 3 letters.');
    }

    if (
        !Number.isSafeInteger(sequenceNumber) ||
        sequenceNumber < 1 ||
        sequenceNumber > 999
    ) {
        throw new Error('SKU sequence must be between 1 and 999.');
    }

    if (!/^[A-Z]{2,4}$/.test(colour)) {
        throw new Error('Invalid colour code.');
    }

    if (!VALID_SIZES.includes(normalizedSize)) {
        throw new Error('Invalid product size.');
    }

    const productNumber = String(sequenceNumber).padStart(3, '0');

    return `${prefix}${productNumber}-${colour}-${normalizedSize}`;
}


function validateSku(sku) {
    if (!sku || typeof sku !== 'object') {
        throw new Error('SKU details are required.');
    }

    const colourCode = typeof sku.colourCode === 'string'
        ? sku.colourCode.trim().toUpperCase()
        : '';

    const size = typeof sku.size === 'string'
        ? sku.size.trim().toUpperCase()
        : '';

    if (!/^[A-Z]{2,4}$/.test(colourCode)) {
        throw new Error('Invalid colour code.');
    }

    if (!VALID_SIZES.includes(size)) {
        throw new Error('Invalid product size.');
    }

    for (const field of ['cost', 'price', 'mrp']) {
        if (
            sku[field] === null ||
            sku[field] === undefined ||
            sku[field] === '' ||
            !Number.isFinite(Number(sku[field])) ||
            Number(sku[field]) < 0
        ) {
            throw new Error(
                'Cost, price and MRP must be valid non-negative numbers.'
            );
        }
    }

    const cost = Number(sku.cost);
    const price = Number(sku.price);
    const mrp = Number(sku.mrp);

    if (price > mrp) {
        throw new Error('Selling price cannot exceed MRP.');
    }

    return {
        ...sku,
        colourCode,
        size,
        cost,
        price,
        mrp
    };
}


module.exports = {
    VALID_SIZES,
    validateProduct,
    validateColour,
    generateSkuKey,
    validateSku
};
