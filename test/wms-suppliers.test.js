
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    SUPPLIER_TYPES,
    SUPPLIER_STATUSES,
    validateGstin,
    validateSupplier,
    createSupplier,
    updateSupplier,
    deactivateSupplier,
    canCreatePurchaseOrder
} = require('../src/services/wms/suppliers');

function validSupplier() {
    return {
        name: 'ABC Textiles',
        type: SUPPLIER_TYPES.BOTH,
        email: 'CONTACT@ABC.COM',
        phone: '+91 9876543210',
        gstin: '27AAPFU0939F1ZV',
        leadTimeDays: 7,
        paymentTermsDays: 30
    };
}

test('accepts a valid GSTIN', () => {
    assert.equal(
        validateGstin('27AAPFU0939F1ZV'),
        '27AAPFU0939F1ZV'
    );
});

test('normalizes GSTIN to uppercase', () => {
    assert.equal(
        validateGstin('27aapfu0939f1zv'),
        '27AAPFU0939F1ZV'
    );
});

test('allows an empty GSTIN', () => {
    assert.equal(validateGstin(''), null);
    assert.equal(validateGstin(null), null);
});

test('rejects an invalid GSTIN format', () => {
    assert.throws(() => validateGstin('INVALID'));
});

test('accepts a valid supplier', () => {
    const supplier = validateSupplier(validSupplier());

    assert.equal(supplier.name, 'ABC Textiles');
    assert.equal(supplier.type, 'Both');
    assert.equal(supplier.email, 'contact@abc.com');
    assert.equal(supplier.status, 'Active');
});

test('trims the supplier name', () => {
    const supplier = validateSupplier({
        ...validSupplier(),
        name: '  ABC Textiles  '
    });

    assert.equal(supplier.name, 'ABC Textiles');
});

test('rejects an empty supplier name', () => {
    assert.throws(() => validateSupplier({
        ...validSupplier(),
        name: '   '
    }));
});

test('rejects an invalid supplier type', () => {
    assert.throws(() => validateSupplier({
        ...validSupplier(),
        type: 'Retailer'
    }));
});

test('rejects an invalid supplier status', () => {
    assert.throws(() => validateSupplier({
        ...validSupplier(),
        status: 'Deleted'
    }));
});

test('rejects an invalid email address', () => {
    assert.throws(() => validateSupplier({
        ...validSupplier(),
        email: 'not-an-email'
    }));
});

test('rejects an invalid phone number', () => {
    assert.throws(() => validateSupplier({
        ...validSupplier(),
        phone: 'abc'
    }));
});

test('rejects negative lead time', () => {
    assert.throws(() => validateSupplier({
        ...validSupplier(),
        leadTimeDays: -1
    }));
});

test('rejects decimal payment terms', () => {
    assert.throws(() => validateSupplier({
        ...validSupplier(),
        paymentTermsDays: 2.5
    }));
});

test('creates a supplier with creator details', () => {
    const supplier = createSupplier(validSupplier(), 10);

    assert.equal(supplier.createdBy, 10);
    assert.equal(supplier.updatedBy, 10);
});

test('rejects an invalid creator ID', () => {
    assert.throws(() => createSupplier(validSupplier(), 0));
});

test('updates supplier details', () => {
    const existing = createSupplier(validSupplier(), 10);

    const updated = updateSupplier(existing, {
        name: 'ABC Textiles Pvt Ltd',
        leadTimeDays: 10
    }, 20);

    assert.equal(updated.name, 'ABC Textiles Pvt Ltd');
    assert.equal(updated.leadTimeDays, 10);
    assert.equal(updated.createdBy, 10);
    assert.equal(updated.updatedBy, 20);
});

test('prevents editing an inactive supplier', () => {
    const existing = {
        ...createSupplier(validSupplier(), 10),
        status: SUPPLIER_STATUSES.INACTIVE
    };

    assert.throws(
        () => updateSupplier(existing, { name: 'New Name' }, 20),
        { code: 'WMS_SUPPLIER_INACTIVE' }
    );
});

test('deactivates a supplier', () => {
    const existing = createSupplier(validSupplier(), 10);

    const updated = deactivateSupplier(existing, 20);

    assert.equal(updated.status, 'Inactive');
    assert.equal(updated.updatedBy, 20);
});

test('prevents deactivation with open purchase orders', () => {
    const existing = createSupplier(validSupplier(), 10);

    assert.throws(
        () => deactivateSupplier(existing, 20, true),
        { code: 'WMS_SUPPLIER_HAS_OPEN_ORDERS' }
    );
});

test('allows purchase orders for active suppliers', () => {
    const supplier = createSupplier(validSupplier(), 10);

    assert.equal(canCreatePurchaseOrder(supplier), true);
});

test('prevents purchase orders for inactive suppliers', () => {
    const supplier = {
        ...createSupplier(validSupplier(), 10),
        status: SUPPLIER_STATUSES.INACTIVE
    };

    assert.equal(canCreatePurchaseOrder(supplier), false);
});

test('prevents purchase orders for manufacturer-only records', () => {
    const supplier = createSupplier({
        ...validSupplier(),
        type: SUPPLIER_TYPES.MANUFACTURER
    }, 10);

    assert.equal(canCreatePurchaseOrder(supplier), false);
});

test('exposes the expected supplier types', () => {
    assert.deepEqual(SUPPLIER_TYPES, {
        SUPPLIER: 'Supplier',
        MANUFACTURER: 'Manufacturer',
        BOTH: 'Both'
    });
});

test('exposes the expected supplier statuses', () => {
    assert.deepEqual(SUPPLIER_STATUSES, {
        ACTIVE: 'Active',
        INACTIVE: 'Inactive'
    });
});
