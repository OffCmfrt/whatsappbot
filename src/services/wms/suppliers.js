
'use strict';

const { createWmsError } = require('./ledger');

const SUPPLIER_TYPES = Object.freeze({
    SUPPLIER: 'Supplier',
    MANUFACTURER: 'Manufacturer',
    BOTH: 'Both'
});

const SUPPLIER_STATUSES = Object.freeze({
    ACTIVE: 'Active',
    INACTIVE: 'Inactive'
});

function validateGstin(gstin) {
    if (gstin === null || gstin === undefined || gstin === '') {
        return null;
    }

    const normalized = String(gstin).trim().toUpperCase();

    if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(normalized)) {
        throw new Error('Enter a valid 15-character GSTIN.');
    }

    return normalized;
}

function validateSupplier(data) {
    if (!data || typeof data !== 'object') {
        throw new Error('Supplier details are required.');
    }

    const name = typeof data.name === 'string'
        ? data.name.trim()
        : '';

    const type = data.type;
    const status = data.status || SUPPLIER_STATUSES.ACTIVE;

    if (!name) {
        throw new Error('Supplier or manufacturer name is required.');
    }

    if (!Object.values(SUPPLIER_TYPES).includes(type)) {
        throw new Error('Choose Supplier, Manufacturer or Both.');
    }

    if (!Object.values(SUPPLIER_STATUSES).includes(status)) {
        throw new Error('Choose Active or Inactive status.');
    }

    const email = typeof data.email === 'string'
        ? data.email.trim().toLowerCase()
        : '';

    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error('Enter a valid email address.');
    }

    const phone = typeof data.phone === 'string'
        ? data.phone.trim()
        : '';

    if (phone && !/^\+?[0-9\s()-]{7,20}$/.test(phone)) {
        throw new Error('Enter a valid contact number.');
    }

    const leadTimeDays = data.leadTimeDays ?? 0;

    if (
        !Number.isSafeInteger(leadTimeDays) ||
        leadTimeDays < 0
    ) {
        throw new Error('Lead time must be a whole number zero or above.');
    }

    const paymentTermsDays = data.paymentTermsDays ?? 0;

    if (
        !Number.isSafeInteger(paymentTermsDays) ||
        paymentTermsDays < 0
    ) {
        throw new Error('Payment terms must be a whole number zero or above.');
    }

    const gstin = validateGstin(data.gstin);

    return {
        ...data,
        name,
        type,
        status,
        email: email || null,
        phone: phone || null,
        gstin,
        leadTimeDays,
        paymentTermsDays
    };
}

function createSupplier(data, createdBy) {
    if (!Number.isSafeInteger(createdBy) || createdBy <= 0) {
        throw new Error('A valid creator ID is required.');
    }

    return {
        ...validateSupplier(data),
        createdBy,
        updatedBy: createdBy
    };
}

function updateSupplier(existing, changes, updatedBy) {
    if (!existing || typeof existing !== 'object') {
        throw new Error('Supplier record was not found.');
    }

    if (!Number.isSafeInteger(updatedBy) || updatedBy <= 0) {
        throw new Error('A valid user ID is required.');
    }

    if (existing.status === SUPPLIER_STATUSES.INACTIVE) {
        throw createWmsError(
            'WMS_SUPPLIER_INACTIVE',
            'An inactive supplier cannot be edited.'
        );
    }

    return {
        ...validateSupplier({
            ...existing,
            ...changes
        }),
        createdBy: existing.createdBy,
        updatedBy
    };
}

function deactivateSupplier(existing, updatedBy, hasOpenPurchaseOrders = false) {
    if (!existing || typeof existing !== 'object') {
        throw new Error('Supplier record was not found.');
    }

    if (!Number.isSafeInteger(updatedBy) || updatedBy <= 0) {
        throw new Error('A valid user ID is required.');
    }

    if (existing.status === SUPPLIER_STATUSES.INACTIVE) {
        throw createWmsError(
            'WMS_SUPPLIER_INACTIVE',
            'This supplier is already inactive.'
        );
    }

    if (hasOpenPurchaseOrders) {
        throw createWmsError(
            'WMS_SUPPLIER_HAS_OPEN_ORDERS',
            'Resolve open purchase orders before deactivating this supplier.'
        );
    }

    return {
        ...existing,
        status: SUPPLIER_STATUSES.INACTIVE,
        updatedBy
    };
}

function canCreatePurchaseOrder(supplier) {
    return Boolean(
        supplier &&
        [
            SUPPLIER_TYPES.SUPPLIER,
            SUPPLIER_TYPES.BOTH
        ].includes(supplier.type) &&
        supplier.status === SUPPLIER_STATUSES.ACTIVE
    );
}

module.exports = {
    SUPPLIER_TYPES,
    SUPPLIER_STATUSES,
    validateGstin,
    validateSupplier,
    createSupplier,
    updateSupplier,
    deactivateSupplier,
    canCreatePurchaseOrder
};
