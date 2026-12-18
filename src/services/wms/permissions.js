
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
    // §14: catalog.view is NOT a granted capability — it is DERIVED visibility
    // shorthand for "holds any of catalog.edit / reports.view / labels.print".
    // It stays in the vocabulary so the route gate and the Users screen can name
    // it, but no role array lists it; permissionsFor() appends it (see below).
    'catalog.view': 'See products, SKUs, combos and stock (derived from catalog.edit/reports.view/labels.print)',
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
    // §17 admin-only, internal escape hatch: the generic POST /ledger/move tool.
    // Ordinary stock changes go through their business routes (inward.receive,
    // qc.decide, stock.transfer, adjustment.approve, count.approve) which carry
    // their own permission; this verb is NOT spread to the manager roles.
    'ledger.move': 'Record a ledger movement directly via the generic endpoint (admin only)'
});

// §14 derived-visibility rule: a role "sees the catalogue" if it holds any of
// these. catalog.view is never granted directly — permissionsFor() computes it.
const CATALOG_VIEW_FROM = Object.freeze(['catalog.edit', 'reports.view', 'labels.print']);

// Y = granted. The reference grid (§17) is 7 roles wide; these arrays are
// verbatim to it. catalog.view is NOT listed anywhere — it is derived (§14).
// ledger.move stays admin-only (internal generic endpoint, §17 note).
const ROLE_PERMS = Object.freeze({
    admin: [
        'catalog.edit', 'labels.print', 'labels.reprint', 'barcode.replace',
        'inward.receive', 'inward.approve_excess', 'qc.decide', 'stock.transfer', 'locations.edit',
        'orders.create_manual', 'orders.label', 'pack.orders', 'pack.supervise',
        'adjustment.request', 'adjustment.approve', 'count.run', 'count.approve',
        'video.view', 'forecast.edit', 'po.edit', 'reports.view',
        'users.manage', 'audit.view', 'config.edit', 'ledger.move'
    ],
    // §17: all 24 except users.manage and config.edit (ledger.move is admin-only).
    warehouse_manager: [
        'catalog.edit', 'labels.print', 'labels.reprint', 'barcode.replace',
        'inward.receive', 'inward.approve_excess', 'qc.decide', 'stock.transfer', 'locations.edit',
        'orders.create_manual', 'orders.label', 'pack.orders', 'pack.supervise',
        'adjustment.request', 'adjustment.approve', 'count.run', 'count.approve',
        'video.view', 'forecast.edit', 'po.edit', 'reports.view', 'audit.view'
    ],
    // §17 explicit 15 (no barcode.replace, no video.view, no ledger.move).
    inventory_manager: [
        'catalog.edit', 'labels.print', 'labels.reprint',
        'inward.receive', 'inward.approve_excess', 'qc.decide', 'stock.transfer', 'locations.edit',
        'orders.create_manual', 'orders.label', 'adjustment.request', 'count.run',
        'forecast.edit', 'po.edit', 'reports.view'
    ],
    // §17 6 (no inward.receive, qc.decide, stock.transfer, orders.label, video.view).
    packing_head: [
        'labels.print', 'pack.orders', 'pack.supervise',
        'adjustment.request', 'count.run', 'reports.view'
    ],
    // §17 5 (gains qc.decide; not adjustment.request / reports.view).
    receiver: [
        'labels.print', 'inward.receive', 'qc.decide', 'stock.transfer', 'count.run'
    ],
    // §17 1 — pack.orders only, so Packer holds no derived catalog.view either.
    packer: [
        'pack.orders'
    ],
    // §17 1 — reports.view (catalog.view derives from it).
    viewer: [
        'reports.view'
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
    const base = [...(ROLE_PERMS[normalizeRole(role)] || [])];
    // §14: catalog.view is derived visibility, never a direct grant. Any role that
    // holds one of the deriving capabilities also "sees the catalogue".
    if (!base.includes('catalog.view')
        && CATALOG_VIEW_FROM.some((permission) => base.includes(permission))) {
        base.push('catalog.view');
    }
    return base;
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
        // Use roleHasPermission so the derived catalog.view row reflects its real
        // holders rather than an empty direct-grant list.
        granted: ROLES.filter((role) => roleHasPermission(role, permission))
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
