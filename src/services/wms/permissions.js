
'use strict';

/**
 * WMS Phase 1 — role and permission matrix (pure, no database).
 *
 * The dotted WMS capability vocabulary comes from the build plan §8. It is
 * deliberately kept SEPARATE from the existing hub scopes (shipped,
 * ship_orders, edit_orders, export, read_inventory) that
 * src/middleware/auth.js → requirePermission checks:
 *
 *   requirePermission('inventory')  → may open the inventory area at all
 *   wmsCan('pack.orders')           → may perform this WMS verb
 *
 * The boundary is documented in src/routes/wmsRoutes.js. Grants live in code,
 * not in the database, exactly as the reference does — the Users screen prints
 * this matrix rather than editing it.
 */

const ROLES = Object.freeze([
    'admin',
    'warehouse_manager',
    'inventory_manager',
    'packing_head',
    'receiver',
    'packer',
    'viewer'
]);

const ROLE_LABELS = Object.freeze({
    admin: 'Admin',
    warehouse_manager: 'Warehouse Manager',
    inventory_manager: 'Inventory Manager',
    packing_head: 'Packing Head',
    receiver: 'Receiver',
    packer: 'Packer',
    viewer: 'Viewer'
});

const PERMISSIONS = Object.freeze({
    'catalog.view': 'See products, SKUs, combos and stock',
    'catalog.edit': 'Products, SKUs, combos, freebies, inserts',
    'labels.print': 'Print labels',
    'labels.reprint': 'Reprint with a recorded reason',
    'barcode.replace': 'Retire a barcode and issue another',
    'inward.receive': 'Receive stock, confirm inward',
    'inward.approve_excess': 'Approve excess inward',
    'qc.decide': 'QC pass or fail returns',
    'stock.transfer': 'Bin transfers',
    'locations.edit': 'Create and deactivate locations',
    'orders.create_manual': 'Non-Shopify orders and exchanges',
    'orders.label': 'Record labels and courier events',
    'pack.orders': 'Pack orders',
    'pack.supervise': 'Release locks, approve exceptions',
    'adjustment.request': 'Request a stock adjustment',
    'adjustment.approve': 'Approve a stock adjustment',
    'count.run': 'Run stock counts',
    'count.approve': 'Approve counts, toggle count mode',
    'video.view': 'View or download video, legal hold',
    'forecast.edit': 'Forecasts and demand events',
    'po.edit': 'Purchase orders and manufacturers',
    'reports.view': 'Dashboards and reports',
    'users.manage': 'Users and roles',
    'audit.view': 'Audit log',
    'config.edit': 'Settings and integrations',
    'ledger.move': 'Record a ledger movement directly (admin/supervisor only)'
});

// Y = granted. The reference grid is 7 roles wide; the same columns here.
const ROLE_PERMS = Object.freeze({
    admin: [
        'catalog.view', 'catalog.edit', 'labels.print', 'labels.reprint', 'barcode.replace',
        'inward.receive', 'inward.approve_excess', 'qc.decide', 'stock.transfer', 'locations.edit',
        'orders.create_manual', 'orders.label', 'pack.orders', 'pack.supervise',
        'adjustment.request', 'adjustment.approve', 'count.run', 'count.approve',
        'video.view', 'forecast.edit', 'po.edit', 'reports.view',
        'users.manage', 'audit.view', 'config.edit', 'ledger.move'
    ],
    warehouse_manager: [
        'catalog.view', 'catalog.edit', 'labels.print', 'labels.reprint', 'barcode.replace',
        'inward.receive', 'inward.approve_excess', 'qc.decide', 'stock.transfer', 'locations.edit',
        'orders.create_manual', 'orders.label', 'pack.orders', 'pack.supervise',
        'adjustment.request', 'adjustment.approve', 'count.run', 'count.approve',
        'video.view', 'forecast.edit', 'po.edit', 'reports.view', 'ledger.move'
    ],
    inventory_manager: [
        'catalog.view', 'catalog.edit', 'labels.print', 'labels.reprint', 'barcode.replace',
        'inward.receive', 'inward.approve_excess', 'qc.decide', 'stock.transfer', 'locations.edit',
        'orders.create_manual', 'orders.label',
        'adjustment.request', 'count.run',
        'video.view', 'forecast.edit', 'po.edit', 'reports.view', 'ledger.move'
    ],
    packing_head: [
        'catalog.view', 'labels.print', 'inward.receive', 'qc.decide', 'stock.transfer',
        'orders.label', 'pack.orders', 'pack.supervise',
        'adjustment.request', 'count.run', 'video.view', 'reports.view'
    ],
    receiver: [
        'catalog.view', 'labels.print', 'inward.receive', 'stock.transfer',
        'adjustment.request', 'count.run', 'reports.view'
    ],
    packer: [
        'catalog.view', 'pack.orders', 'adjustment.request', 'count.run', 'reports.view'
    ],
    viewer: [
        'catalog.view', 'reports.view'
    ]
});

// Two rules the reference enforces that are easy to lose when porting.
const SELF_APPROVAL_EXEMPT = false;

function normalizeRole(role) {
    if (typeof role !== 'string') return 'viewer';
    const candidate = role.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (candidate === 'warehousemgr' || candidate === 'wm') return 'warehouse_manager';
    if (candidate === 'invmgr' || candidate === 'inventorymgr') return 'inventory_manager';
    if (candidate === 'packinghead') return 'packing_head';
    if (candidate === 'admin') return 'admin';
    return ROLES.includes(candidate) ? candidate : 'viewer';
}

function permissionsFor(role) {
    return [...(ROLE_PERMS[normalizeRole(role)] || [])];
}

function roleHasPermission(role, permission) {
    return permissionsFor(role).includes(permission);
}

/**
 * An approval must come from a different person than the requester.
 * Applied to adjustments, counts and exceptions.
 */
function assertNotSelfApproval({ requester, approver, what = 'request' }) {
    const a = typeof approver === 'string' ? approver.trim().toLowerCase() : '';
    const r = typeof requester === 'string' ? requester.trim().toLowerCase() : '';
    if (!a || !r) {
        const err = new Error(`Both the requester and the approver of this ${what} must be identified.`);
        err.code = 'WMS_IDENTITY_REQUIRED';
        err.status = 422;
        throw err;
    }
    if (SELF_APPROVAL_EXEMPT) return;
    if (a === r) {
        const err = new Error(`You cannot approve your own ${what}. Ask someone else to decide.`);
        err.code = 'WMS_SELF_APPROVAL_FORBIDDEN';
        err.status = 409;
        throw err;
    }
}

/** At least one active Admin must always remain. */
function assertLastAdminRemains({ operators, targetUsername, nextRole, nextStatus }) {
    if (!Array.isArray(operators) || !operators.length) {
        const err = new Error('Operator list is required.');
        err.code = 'WMS_IDENTITY_REQUIRED';
        err.status = 422;
        throw err;
    }
    const wouldLoseAdmin = (operator) => {
        const role = normalizeRole(operator.wms_role !== undefined ? operator.wms_role : nextRole);
        const status = String(operator.wms_status || 'Active');
        const demoted = nextRole !== undefined && normalizeRole(nextRole) !== 'admin';
        const disabled = nextStatus !== undefined && String(nextStatus) !== 'Active';
        return role === 'admin' && status === 'Active' && (demoted || disabled);
    };
    const remaining = operators.filter(
        (op) => String(op.username) !== String(targetUsername) || !wouldLoseAdmin(op)
    ).filter((op) => normalizeRole(op.wms_role) === 'admin' && String(op.wms_status || 'Active') === 'Active');

    if (remaining.length === 0) {
        const err = new Error('At least one active Admin must remain. Promote another admin first.');
        err.code = 'WMS_LAST_ADMIN';
        err.status = 409;
        throw err;
    }
}

/** The matrix the Users screen renders (printed, not editable). */
function permissionMatrix() {
    return Object.entries(PERMISSIONS).map(([permission, description]) => ({
        permission,
        description,
        granted: ROLES.filter((role) => ROLE_PERMS[role].includes(permission))
    }));
}

module.exports = {
    ROLES,
    ROLE_LABELS,
    PERMISSIONS,
    ROLE_PERMS,
    normalizeRole,
    permissionsFor,
    roleHasPermission,
    assertNotSelfApproval,
    assertLastAdminRemains,
    permissionMatrix
};
