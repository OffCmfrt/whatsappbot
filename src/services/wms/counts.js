
'use strict';

const { createWmsError } = require('./ledger');

const COUNT_KINDS = Object.freeze({
    CYCLE: 'Cycle',
    GO_LIVE: 'GoLive'
});

const COUNT_STATES = Object.freeze({
    OPEN: 'Open',
    SUBMITTED: 'Submitted',
    APPROVED: 'Approved',
    REJECTED: 'Rejected'
});

function createCountSession({
    kind,
    createdBy,
    blind = true,
    scope = '',
    countMode = false,
    goLiveAlreadyApproved = false
}) {
    if (!Object.values(COUNT_KINDS).includes(kind)) {
        throw new Error('Choose Cycle or GoLive count.');
    }

    if (!Number.isSafeInteger(createdBy) || createdBy <= 0) {
        throw new Error('A valid counter ID is required.');
    }

    if (typeof blind !== 'boolean') {
        throw new Error('Blind mode must be true or false.');
    }

    if (kind === COUNT_KINDS.GO_LIVE) {
        if (!countMode) {
            throw createWmsError(
                'WMS_COUNT_MODE_REQUIRED',
                'Count mode must be enabled before a GoLive count.'
            );
        }

        if (goLiveAlreadyApproved) {
            throw createWmsError(
                'WMS_GOLIVE_ALREADY_APPROVED',
                'A GoLive count has already been approved.'
            );
        }
    }

    return {
        kind,
        createdBy,
        blind,
        scope: typeof scope === 'string' ? scope.trim() : '',
        state: COUNT_STATES.OPEN,
        lines: [],
        submittedAt: null,
        approvedAt: null
    };
}

function validateCountLine({ skuId, locationId, counted }) {
    if (!Number.isSafeInteger(skuId) || skuId <= 0) {
        throw new Error('A valid SKU ID is required.');
    }

    if (!Number.isSafeInteger(locationId) || locationId <= 0) {
        throw new Error('A valid location ID is required.');
    }

    if (!Number.isSafeInteger(counted) || counted < 0) {
        throw new Error('Counted quantity must be a whole number zero or above.');
    }

    return {
        skuId,
        locationId,
        counted,
        recount: null
    };
}

function addCountLine(session, line) {
    if (!session || session.state !== COUNT_STATES.OPEN) {
        throw createWmsError(
            'WMS_COUNT_NOT_OPEN',
            'Only an open count can be changed.'
        );
    }

    const validLine = validateCountLine(line);

    const duplicate = session.lines.some(existing =>
        existing.skuId === validLine.skuId &&
        existing.locationId === validLine.locationId
    );

    if (duplicate) {
        throw createWmsError(
            'WMS_DUPLICATE_COUNT_LINE',
            'This SKU has already been counted at this location.'
        );
    }

    return {
        ...session,
        lines: [...session.lines, validLine]
    };
}

function removeOne(session, skuId, locationId) {
    if (!session || session.state !== COUNT_STATES.OPEN) {
        throw createWmsError(
            'WMS_COUNT_NOT_OPEN',
            'Only an open count can be changed.'
        );
    }

    const lines = session.lines.map(line => {
        if (
            line.skuId === skuId &&
            line.locationId === locationId
        ) {
            if (line.counted <= 0) {
                throw new Error('Counted quantity is already zero.');
            }

            return { ...line, counted: line.counted - 1 };
        }

        return line;
    });

    if (lines.every((line, index) => line === session.lines[index])) {
        throw new Error('Count line was not found.');
    }

    return { ...session, lines };
}

function submitCount(session, submittedAt = new Date()) {
    if (!session || session.state !== COUNT_STATES.OPEN) {
        throw createWmsError(
            'WMS_COUNT_NOT_OPEN',
            'Only an open count can be submitted.'
        );
    }

    if (!Array.isArray(session.lines) || session.lines.length === 0) {
        throw createWmsError(
            'WMS_EMPTY_COUNT',
            'Nothing has been counted.'
        );
    }

    if (!(submittedAt instanceof Date) || Number.isNaN(submittedAt.getTime())) {
        throw new Error('A valid submission date is required.');
    }

    return {
        ...session,
        state: COUNT_STATES.SUBMITTED,
        submittedAt: submittedAt.toISOString()
    };
}

function addRecount(session, { skuId, locationId, recount, approverId }) {
    if (!session || session.state !== COUNT_STATES.SUBMITTED) {
        throw createWmsError(
            'WMS_COUNT_NOT_SUBMITTED',
            'Recounts are available only after submission.'
        );
    }

    if (!Number.isSafeInteger(approverId) || approverId <= 0) {
        throw new Error('A valid approver ID is required.');
    }

    if (!Number.isSafeInteger(recount) || recount < 0) {
        throw new Error('Recount must be a whole number zero or above.');
    }

    const index = session.lines.findIndex(line =>
        line.skuId === skuId &&
        line.locationId === locationId
    );

    if (index === -1) {
        throw new Error('Count line was not found.');
    }

    const lines = session.lines.map((line, lineIndex) =>
        lineIndex === index
            ? { ...line, recount, recountedBy: approverId }
            : line
    );

    return { ...session, lines };
}

function getFinalQuantity(line) {
    return line.recount ?? line.counted;
}

function approveCount(session, approverId) {
    if (!session || session.state !== COUNT_STATES.SUBMITTED) {
        throw createWmsError(
            'WMS_COUNT_NOT_SUBMITTED',
            'Only a submitted count can be approved.'
        );
    }

    if (!Number.isSafeInteger(approverId) || approverId <= 0) {
        throw new Error('A valid approver ID is required.');
    }

    if (
        session.kind === COUNT_KINDS.GO_LIVE &&
        approverId === session.createdBy
    ) {
        throw createWmsError(
            'WMS_GOLIVE_SELF_APPROVAL',
            'Someone other than the auditor approves the go-live count.'
        );
    }

    return {
        ...session,
        state: COUNT_STATES.APPROVED,
        approvedBy: approverId,
        approvedAt: new Date().toISOString()
    };
}

function rejectCount(session, approverId, reason) {
    if (!session || session.state !== COUNT_STATES.SUBMITTED) {
        throw createWmsError(
            'WMS_COUNT_NOT_SUBMITTED',
            'Only a submitted count can be rejected.'
        );
    }

    if (!Number.isSafeInteger(approverId) || approverId <= 0) {
        throw new Error('A valid approver ID is required.');
    }

    const cleanReason = typeof reason === 'string' ? reason.trim() : '';

    if (!cleanReason) {
        throw new Error('A rejection reason is required.');
    }

    return {
        ...session,
        state: COUNT_STATES.REJECTED,
        rejectedBy: approverId,
        rejectionReason: cleanReason
    };
}

module.exports = {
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
};
