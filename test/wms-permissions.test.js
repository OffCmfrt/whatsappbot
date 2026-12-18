'use strict';

/**
 * WMS Phase 1 — the role matrix.
 *
 * The matrix is a control, not documentation: src/routes/wmsRoutes.js asks this
 * module on every request. So the tests below are mostly about the mistakes a
 * hand-edited grid invites — a typo that grants nothing but silently blocks
 * everything, a role that can approve itself, a viewer who can write.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const perms = require('../src/services/wms/permissions');

const WRITE_VERBS = [
    'catalog.edit', 'inward.receive', 'qc.decide', 'stock.transfer', 'locations.edit',
    'pack.orders', 'adjustment.approve', 'count.approve', 'users.manage', 'config.edit',
    'ledger.move', 'orders.create_manual'
];

// ── shape of the matrix ────────────────────────────────────────────────────

test('every role has exactly one label and one grant list', () => {
    for (const role of perms.ROLES) {
        assert.ok(perms.ROLE_LABELS[role], `${role} has no display label`);
        assert.ok(Array.isArray(perms.ROLE_PERMS[role]), `${role} has no grant list`);
    }
    assert.deepEqual(Object.keys(perms.ROLE_PERMS).sort(), [...perms.ROLES].sort(),
        'a role in the matrix with no column in the grid is a silent bug');
});

test('no grant names a permission that does not exist', () => {
    for (const [role, list] of Object.entries(perms.ROLE_PERMS)) {
        for (const permission of list) {
            assert.ok(Object.prototype.hasOwnProperty.call(perms.PERMISSIONS, permission),
                `${role} grants the undeclared permission "${permission}"`);
        }
        assert.equal(new Set(list).size, list.length, `${role} lists a permission twice`);
    }
});

test('admin holds every declared permission, so the matrix has no orphan verbs', () => {
    for (const permission of Object.keys(perms.PERMISSIONS)) {
        assert.ok(perms.roleHasPermission('admin', permission), `admin is missing ${permission}`);
    }
});

test('the permission matrix renders one row per verb with its grantees', () => {
    const matrix = perms.permissionMatrix();
    assert.equal(matrix.length, Object.keys(perms.PERMISSIONS).length);
    const pack = matrix.find((row) => row.permission === 'pack.orders');
    assert.deepEqual(pack.granted, ['admin', 'warehouse_manager', 'packing_head', 'packer']);
});

// ── least privilege ────────────────────────────────────────────────────────

test('a viewer cannot perform a single write verb', () => {
    for (const verb of WRITE_VERBS) {
        assert.equal(perms.roleHasPermission('viewer', verb), false, `viewer was granted ${verb}`);
    }
    assert.deepEqual(perms.permissionsFor('viewer').sort(), ['catalog.view', 'reports.view']);
});

test('a packer cannot approve anything, so a pack cannot self-authorise', () => {
    for (const verb of ['adjustment.approve', 'count.approve', 'inward.approve_excess', 'pack.supervise', 'config.edit', 'users.manage', 'ledger.move']) {
        assert.equal(perms.roleHasPermission('packer', verb), false, `packer was granted ${verb}`);
    }
    assert.equal(perms.roleHasPermission('packer', 'pack.orders'), true, '…but may still pack');
});

test('a receiver cannot pack, a packer cannot receive, a packing head cannot receive', () => {
    assert.equal(perms.roleHasPermission('receiver', 'pack.orders'), false);
    assert.equal(perms.roleHasPermission('packer', 'inward.receive'), false);
    // §17: Packing Head supervises packs; receiving inward is not its capability.
    assert.equal(perms.roleHasPermission('packing_head', 'inward.receive'), false);
    assert.equal(perms.roleHasPermission('packing_head', 'pack.supervise'), true);
});

test('the generic ledger.move endpoint is admin-only (§17)', () => {
    assert.deepEqual(perms.ROLES.filter((r) => perms.roleHasPermission(r, 'ledger.move')),
        ['admin']);
});

test('requesting an adjustment and approving one are different grants', () => {
    // The reference requires a second pair of eyes on any stock change.
    assert.equal(perms.roleHasPermission('inventory_manager', 'adjustment.request'), true);
    assert.equal(perms.roleHasPermission('inventory_manager', 'adjustment.approve'), false);
    assert.equal(perms.roleHasPermission('warehouse_manager', 'adjustment.approve'), true);
});

// ── role normalisation ─────────────────────────────────────────────────────

test('role names survive the way operators actually type them', () => {
    const cases = [
        ['Warehouse Manager', 'warehouse_manager'],
        ['warehouse-manager', 'warehouse_manager'],
        ['WM', 'warehouse_manager'],
        ['WarehouseMgr', 'warehouse_manager'],
        ['InvMgr', 'inventory_manager'],
        ['PackingHead', 'packing_head'],
        ['  packing head ', 'packing_head'],
        ['packer', 'packer']
    ];
    for (const [input, expected] of cases) {
        assert.equal(perms.normalizeRole(input), expected, `"${input}"`);
    }
});

test('an unrecognised role degrades to the most restrictive one, never to admin', () => {
    for (const junk of ['ceo', 'superuser', 'root', '', null, undefined, 42, {}]) {
        const role = perms.normalizeRole(junk);
        assert.notEqual(role, 'admin', `"${junk}" escalated to admin`);
        assert.equal(role, 'viewer', `"${junk}" should fall back to viewer`);
    }
    assert.equal(perms.permissionsFor('nonsense').length, 2);
});

test('the granted list is a copy, so a screen cannot edit the matrix at runtime', () => {
    const list = perms.permissionsFor('packer');
    list.push('ledger.move');
    assert.equal(perms.roleHasPermission('packer', 'ledger.move'), false);
});

// ── the two hard rules ─────────────────────────────────────────────────────

test('nobody may approve their own request', () => {
    assert.throws(
        () => perms.assertNotSelfApproval({ requester: 'Sarvesh', approver: 'sarvesh', what: 'adjustment' }),
        (err) => err.code === 'WMS_SELF_APPROVAL_FORBIDDEN' && err.status === 409
    );
});

test('an unnamed requester or approver is rejected instead of defaulting to allowed', () => {
    for (const pair of [{ requester: '', approver: 'bob' }, { requester: 'bob', approver: '' }, { requester: null, approver: 'bob' }]) {
        assert.throws(
            () => perms.assertNotSelfApproval(Object.assign({ what: 'count' }, pair)),
            (err) => err.code === 'WMS_IDENTITY_REQUIRED' && err.status === 422,
            JSON.stringify(pair)
        );
    }
});

test('a genuine second pair of eyes passes', () => {
    assert.doesNotThrow(() => perms.assertNotSelfApproval({ requester: 'sarvesh', approver: 'priya', what: 'adjustment' }));
});

test('the last active admin cannot be demoted or disabled', () => {
    const onlyAdmin = [{ username: 'sarvesh', wms_role: 'admin', wms_status: 'Active' }];
    assert.throws(
        () => perms.assertLastAdminRemains({ operators: onlyAdmin, targetUsername: 'sarvesh', nextRole: 'viewer' }),
        (err) => err.code === 'WMS_LAST_ADMIN' && err.status === 409
    );
    assert.throws(
        () => perms.assertLastAdminRemains({ operators: onlyAdmin, targetUsername: 'sarvesh', nextStatus: 'Disabled' }),
        (err) => err.code === 'WMS_LAST_ADMIN'
    );
});

test('with two admins, demoting one is allowed', () => {
    const two = [
        { username: 'sarvesh', wms_role: 'admin', wms_status: 'Active' },
        { username: 'priya', wms_role: 'admin', wms_status: 'Active' }
    ];
    assert.doesNotThrow(() => perms.assertLastAdminRemains({ operators: two, targetUsername: 'sarvesh', nextRole: 'viewer' }));
});

test('an already-disabled admin does not count as cover', () => {
    const operators = [
        { username: 'sarvesh', wms_role: 'admin', wms_status: 'Active' },
        { username: 'priya', wms_role: 'admin', wms_status: 'Disabled' }
    ];
    assert.throws(
        () => perms.assertLastAdminRemains({ operators, targetUsername: 'sarvesh', nextRole: 'warehouse_manager' }),
        (err) => err.code === 'WMS_LAST_ADMIN'
    );
});

test('changing a non-admin is never blocked by the last-admin rule', () => {
    const operators = [
        { username: 'sarvesh', wms_role: 'admin', wms_status: 'Active' },
        { username: 'ravi', wms_role: 'packer', wms_status: 'Active' }
    ];
    assert.doesNotThrow(() => perms.assertLastAdminRemains({ operators, targetUsername: 'ravi', nextRole: 'viewer' }));
});

test('an empty operator list is an error, not a free pass', () => {
    assert.throws(
        () => perms.assertLastAdminRemains({ operators: [], targetUsername: 'sarvesh', nextRole: 'viewer' }),
        (err) => err.code === 'WMS_IDENTITY_REQUIRED'
    );
});

// ── §17 authoritative crosswalk ───────────────────────────────────────────
// The plan §17 grid is the source of truth: 24 dotted capabilities, catalog.view
// DERIVED (§14), ledger.move not a general write. These assertions lock the
// implementation to that grid exactly, so no role can silently gain authority.

const S17_BASE = {
    admin: ['catalog.edit', 'labels.print', 'labels.reprint', 'barcode.replace', 'inward.receive',
        'inward.approve_excess', 'qc.decide', 'stock.transfer', 'locations.edit', 'orders.create_manual',
        'orders.label', 'pack.orders', 'pack.supervise', 'adjustment.request', 'adjustment.approve',
        'count.run', 'count.approve', 'video.view', 'forecast.edit', 'po.edit', 'reports.view',
        'users.manage', 'audit.view', 'config.edit', 'ledger.move'],
    warehouse_manager: ['catalog.edit', 'labels.print', 'labels.reprint', 'barcode.replace', 'inward.receive',
        'inward.approve_excess', 'qc.decide', 'stock.transfer', 'locations.edit', 'orders.create_manual',
        'orders.label', 'pack.orders', 'pack.supervise', 'adjustment.request', 'adjustment.approve',
        'count.run', 'count.approve', 'video.view', 'forecast.edit', 'po.edit', 'reports.view', 'audit.view'],
    inventory_manager: ['catalog.edit', 'labels.print', 'labels.reprint', 'inward.receive',
        'inward.approve_excess', 'qc.decide', 'stock.transfer', 'locations.edit', 'orders.create_manual',
        'orders.label', 'adjustment.request', 'count.run', 'forecast.edit', 'po.edit', 'reports.view'],
    packing_head: ['labels.print', 'pack.orders', 'pack.supervise', 'adjustment.request', 'count.run', 'reports.view'],
    receiver: ['labels.print', 'inward.receive', 'qc.decide', 'stock.transfer', 'count.run'],
    packer: ['pack.orders'],
    viewer: ['reports.view'],
};
// Derived visibility per §14 (holds any of catalog.edit / reports.view / labels.print).
const DERIVES_VIEW = ['catalog.edit', 'reports.view', 'labels.print'];

test('§17: exactly 24 capabilities + catalog.view (derived) + ledger.move (admin)', () => {
    const verbs = Object.keys(perms.PERMISSIONS);
    // The 24 §17 capabilities are the vocabulary minus the two documented extras.
    const base24 = verbs.filter((v) => v !== 'catalog.view' && v !== 'ledger.move');
    assert.equal(base24.length, 24, `expected 24 base capabilities, found ${base24.length}`);
    assert.ok(verbs.includes('catalog.view'), 'catalog.view stays as a derived vocabulary entry');
    assert.ok(verbs.includes('ledger.move'), 'ledger.move stays as the admin-only generic verb');
});

test('§17: every role grant equals the original matrix (catalog.view derived, nothing extra)', () => {
    for (const role of perms.ROLES) {
        const base = [...S17_BASE[role]].sort();
        const expected = [...base];
        if (DERIVES_VIEW.some((p) => S17_BASE[role].includes(p))) expected.push('catalog.view');
        assert.deepEqual(perms.permissionsFor(role).sort(), expected.sort(),
            `${role} grant list diverges from §17`);
    }
});

test('§17: Packer holds no catalogue visibility (not even derived)', () => {
    assert.equal(perms.roleHasPermission('packer', 'catalog.view'), false);
    assert.equal(perms.roleHasPermission('packer', 'reports.view'), false);
    assert.deepEqual(perms.permissionsFor('packer'), ['pack.orders']);
});
