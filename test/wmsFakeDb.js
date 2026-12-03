'use strict';

/**
 * WMS Phase 1 — deterministic stand-in for a pg Pool.
 *
 * The point is not to pretend to be Postgres. It is to record the EXACT sequence
 * of statements the adapter issues, so a test can prove the things a fake
 * database is usually accused of hiding:
 *
 *   • one BEGIN … COMMIT per logical operation, on one connection
 *   • the advisory lock and the FOR UPDATE row lock taken before any read
 *   • the movement row appended before the balance delta is applied
 *   • ROLLBACK instead of COMMIT when anything throws
 *   • no statement anywhere touching manual_inventory.quantity
 *
 * Not a replacement for test/wms-db-live.test.js, which runs the same flows
 * against a real Postgres when WMS_TEST_DB_URL is set.
 *
 * Named without .test.js so `node --test test/wms-*.test.js` does not run it.
 */

function norm(sql) {
    return String(sql).replace(/\s+/g, ' ').trim();
}

/**
 * @param {Array<{match: RegExp, reply: object|Function}>} handlers first match wins
 */
function createFakePool(handlers = []) {
    const log = [];
    const state = { txDepth: 0, connects: 0, releases: 0, open: false };

    async function run(sql, params) {
        const clean = norm(sql);
        log.push({ sql: clean, params, txDepth: state.txDepth });

        const head = clean.toUpperCase();
        if (head === 'BEGIN') {
            if (state.txDepth !== 0) throw new Error(`BEGIN inside an open transaction (depth ${state.txDepth})`);
            state.txDepth = 1;
            return { rows: [], rowCount: 0 };
        }
        if (head === 'COMMIT') {
            if (state.txDepth !== 1) throw new Error('COMMIT without BEGIN');
            state.txDepth = 0;
            return { rows: [], rowCount: 0 };
        }
        if (head === 'ROLLBACK') {
            if (state.txDepth !== 1) throw new Error('ROLLBACK without BEGIN');
            state.txDepth = 0;
            return { rows: [], rowCount: 0 };
        }

        for (const h of handlers) {
            if (!h.match.test(clean)) continue;
            const reply = typeof h.reply === 'function' ? h.reply(clean, params, log) : h.reply;
            if (reply instanceof Error) throw reply;
            return { rows: (reply && reply.rows) || [], rowCount: reply && reply.rowCount };
        }
        // Unhandled statements return an empty set rather than throwing, so a test
        // only has to script the rows it actually asserts on.
        return { rows: [], rowCount: 0 };
    }

    const client = {
        query: (sql, params) => run(sql, params),
        release() {
            state.releases += 1;
            state.open = false;
        }
    };

    return {
        log,
        state,
        /** Statements that matched a predicate, in order. */
        containing(fragment) {
            const re = fragment instanceof RegExp ? fragment : new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            return log.filter((entry) => re.test(entry.sql));
        },
        issued(fragment) {
            return this.containing(fragment).length;
        },
        async connect() {
            if (state.open) throw new Error('fake pool exhausted: a second connection was requested while one was still open');
            if (state.txDepth !== 0) throw new Error('fake pool: connect() called inside an open transaction');
            state.connects += 1;
            state.open = true;
            return client;
        },
        query: (sql, params) => run(sql, params)
    };
}

/** Convenience: script a reply the first time and another the second time. */
function sequence(replies) {
    let i = 0;
    return () => (i < replies.length ? replies[i++] : { rows: [] });
}

const INV_ROW = { id: 4171, sku_key: 'o197-black-m', product_name: 'Everyday Tee', size: 'M', quantity: 12 };

/** The row lock every WMS write must take first. */
function inventoryHandlers(row = INV_ROW) {
    return { match: /FROM manual_inventory WHERE sku_key = \$1 FOR UPDATE/, reply: { rows: [row] } };
}

module.exports = { createFakePool, sequence, inventoryHandlers, INV_ROW, norm };
