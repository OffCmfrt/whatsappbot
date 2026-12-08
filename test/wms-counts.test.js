
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    COUNT_KINDS,
    COUNT_STATES,
    createCountSession,
    validateCountLine,
    addCountLine,
    removeOne,
    submitCount,
    addRecount,
    getFinalQuantity,
    approveCount,
    rejectCount
} = require('../src/services/wms/counts');

test('creates a Cycle count session', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.CYCLE,
        createdBy: 1
    });

    assert.equal(session.kind, 'Cycle');
    assert.equal(session.state, 'Open');
    assert.equal(session.blind, true);
    assert.deepEqual(session.lines, []);
});

test('creates a GoLive count when count mode is enabled', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.GO_LIVE,
        createdBy: 1,
        countMode: true
    });

    assert.equal(session.kind, 'GoLive');
});

test('rejects GoLive count when count mode is disabled', () => {
    assert.throws(
        () => createCountSession({
            kind: COUNT_KINDS.GO_LIVE,
            createdBy: 1,
            countMode: false
        }),
        { code: 'WMS_COUNT_MODE_REQUIRED' }
    );
});

test('rejects a second approved GoLive count', () => {
    assert.throws(
        () => createCountSession({
            kind: COUNT_KINDS.GO_LIVE,
            createdBy: 1,
            countMode: true,
            goLiveAlreadyApproved: true
        }),
        { code: 'WMS_GOLIVE_ALREADY_APPROVED' }
    );
});

test('rejects an invalid count kind', () => {
    assert.throws(() => createCountSession({
        kind: 'Unknown',
        createdBy: 1
    }));
});

test('rejects an invalid counter ID', () => {
    assert.throws(() => createCountSession({
        kind: COUNT_KINDS.CYCLE,
        createdBy: 0
    }));
});

test('creates a valid count line', () => {
    const line = validateCountLine({
        skuId: 10,
        locationId: 2,
        counted: 5
    });

    assert.deepEqual(line, {
        skuId: 10,
        locationId: 2,
        counted: 5,
        recount: null
    });
});

test('allows a zero count for a missing SKU', () => {
    const line = validateCountLine({
        skuId: 10,
        locationId: 2,
        counted: 0
    });

    assert.equal(line.counted, 0);
});

test('rejects negative or decimal counted quantities', () => {
    assert.throws(() => validateCountLine({
        skuId: 10,
        locationId: 2,
        counted: -1
    }));

    assert.throws(() => validateCountLine({
        skuId: 10,
        locationId: 2,
        counted: 1.5
    }));
});

test('adds a count line to an open session', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.CYCLE,
        createdBy: 1
    });

    const updated = addCountLine(session, {
        skuId: 10,
        locationId: 2,
        counted: 5
    });

    assert.equal(updated.lines.length, 1);
    assert.equal(updated.lines[0].counted, 5);
});

test('rejects a duplicate SKU and location count line', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.CYCLE,
        createdBy: 1
    });

    const updated = addCountLine(session, {
        skuId: 10,
        locationId: 2,
        counted: 5
    });

    assert.throws(
        () => addCountLine(updated, {
            skuId: 10,
            locationId: 2,
            counted: 3
        }),
        { code: 'WMS_DUPLICATE_COUNT_LINE' }
    );
});

test('removes one from an existing count line', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.CYCLE,
        createdBy: 1
    });

    const updated = addCountLine(session, {
        skuId: 10,
        locationId: 2,
        counted: 5
    });

    const corrected = removeOne(updated, 10, 2);

    assert.equal(corrected.lines[0].counted, 4);
});

test('rejects removing one when count is already zero', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.CYCLE,
        createdBy: 1
    });

    const updated = addCountLine(session, {
        skuId: 10,
        locationId: 2,
        counted: 0
    });

    assert.throws(() => removeOne(updated, 10, 2));
});

test('rejects submitting an empty count', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.CYCLE,
        createdBy: 1
    });

    assert.throws(
        () => submitCount(session),
        { code: 'WMS_EMPTY_COUNT' }
    );
});

test('submits a non-empty count', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.CYCLE,
        createdBy: 1
    });

    const updated = addCountLine(session, {
        skuId: 10,
        locationId: 2,
        counted: 5
    });

    const submitted = submitCount(
        updated,
        new Date('2026-12-02T10:00:00.000Z')
    );

    assert.equal(submitted.state, 'Submitted');
    assert.equal(submitted.submittedAt, '2026-12-02T10:00:00.000Z');
});

test('rejects adding lines after submission', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.CYCLE,
        createdBy: 1
    });

    const updated = addCountLine(session, {
        skuId: 10,
        locationId: 2,
        counted: 5
    });

    const submitted = submitCount(updated);

    assert.throws(
        () => addCountLine(submitted, {
            skuId: 11,
            locationId: 2,
            counted: 3
        }),
        { code: 'WMS_COUNT_NOT_OPEN' }
    );
});

test('allows an approver to add a recount after submission', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.CYCLE,
        createdBy: 1
    });

    const updated = addCountLine(session, {
        skuId: 10,
        locationId: 2,
        counted: 5
    });

    const submitted = submitCount(updated);

    const recounted = addRecount(submitted, {
        skuId: 10,
        locationId: 2,
        recount: 4,
        approverId: 2
    });

    assert.equal(recounted.lines[0].counted, 5);
    assert.equal(recounted.lines[0].recount, 4);
    assert.equal(recounted.lines[0].recountedBy, 2);
});

test('uses recount as final quantity when available', () => {
    assert.equal(getFinalQuantity({
        counted: 5,
        recount: 4
    }), 4);
});

test('uses original count when no recount exists', () => {
    assert.equal(getFinalQuantity({
        counted: 5,
        recount: null
    }), 5);
});

test('prevents GoLive self-approval', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.GO_LIVE,
        createdBy: 1,
        countMode: true
    });

    const updated = addCountLine(session, {
        skuId: 10,
        locationId: 2,
        counted: 5
    });

    const submitted = submitCount(updated);

    assert.throws(
        () => approveCount(submitted, 1),
        { code: 'WMS_GOLIVE_SELF_APPROVAL' }
    );
});

test('allows another person to approve a GoLive count', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.GO_LIVE,
        createdBy: 1,
        countMode: true
    });

    const updated = addCountLine(session, {
        skuId: 10,
        locationId: 2,
        counted: 5
    });

    const submitted = submitCount(updated);
    const approved = approveCount(submitted, 2);

    assert.equal(approved.state, 'Approved');
    assert.equal(approved.approvedBy, 2);
});

test('allows rejection with a reason', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.CYCLE,
        createdBy: 1
    });

    const updated = addCountLine(session, {
        skuId: 10,
        locationId: 2,
        counted: 5
    });

    const submitted = submitCount(updated);
    const rejected = rejectCount(submitted, 2, 'Please recount this shelf');

    assert.equal(rejected.state, 'Rejected');
    assert.equal(rejected.rejectionReason, 'Please recount this shelf');
});

test('rejects count rejection without a reason', () => {
    const session = createCountSession({
        kind: COUNT_KINDS.CYCLE,
        createdBy: 1
    });

    const updated = addCountLine(session, {
        skuId: 10,
        locationId: 2,
        counted: 5
    });

    const submitted = submitCount(updated);

    assert.throws(() => rejectCount(submitted, 2, '   '));
});

test('exposes the expected count states', () => {
    assert.deepEqual(COUNT_STATES, {
        OPEN: 'Open',
        SUBMITTED: 'Submitted',
        APPROVED: 'Approved',
        REJECTED: 'Rejected'
    });
});
