
'use strict';

/**
 * WMS Phase 1 — schema loader.
 *
 * ONE SOURCE OF TRUTH. The DDL lives entirely in
 * src/database/add_wms_ledger.sql. This module only reads that file, splits it
 * on the "-- @@WMS_STEP@@" markers and runs the steps. There is deliberately no
 * second copy of the CREATE TABLE statements here, because the failure mode this
 * project cannot afford is a boot schema that quietly disagrees with the
 * migration a DBA applied by hand.
 *
 * Every step is idempotent (CREATE … IF NOT EXISTS, ON CONFLICT DO NOTHING,
 * ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE FUNCTION + DROP TRIGGER first), so
 * this runs safely on every dyno boot and a partial failure self-heals next time.
 *
 * Boot must never be taken down by the WMS: a step that fails is logged loudly
 * and skipped. The route layer answers 503 WMS_SCHEMA_MISSING until the schema is
 * actually present, so "not installed" is visible instead of fatal.
 */

const fs = require('fs');
const path = require('path');

// Ordered: the Phase 1 ledger foundation first (it owns wms_locations,
// wms_movements and the append-only trigger), then Phase 5 warehouse tables
// that carry foreign keys into manual_inventory and wms_purchase_orders, then
// Phase 6 packing/video/exception tables that reference wms_locations and the
// Phase 5 receiving tables. Order matters only for foreign keys; every file is
// individually idempotent so a re-run of any one is harmless.
const SQL_FILES = [
    path.join(__dirname, 'add_wms_ledger.sql'),
    path.join(__dirname, 'add_wms_phase5.sql'),
    path.join(__dirname, 'add_wms_phase6.sql')
];
// Backwards-compatible single-file handle (the Phase 1 baseline document and a
// couple of tests reference the ledger file by name).
const SQL_FILE = SQL_FILES[0];
const STEP_MARKER = /^--\s*@@WMS_STEP@@\s*$/m;
// Only a *statement-level* transaction-control line (BEGIN; / COMMIT;) is
// stripped for the boot path. The trailing semicolon is load-bearing: the
// append-only trigger functions in add_wms_ledger.sql open their plpgsql body
// with a bare `BEGIN` on its own line. Stripping that leaves `RAISE` outside a
// block, Postgres answers "syntax error at or near RAISE", and the boot loader
// silently swallows it - so the append-only trigger never gets installed.
const TX_CONTROL = /^\s*(BEGIN|COMMIT)\s*;\s*$/i;

function readSql() {
    return SQL_FILES
        .filter((file) => fs.existsSync(file))
        .map((file) => fs.readFileSync(file, 'utf8'))
        .join('\n');
}

/**
 * Split the migration file into runnable steps.
 * psql gets the file as written (BEGIN/COMMIT included); the boot path gets the
 * same statements without the outer transaction, so one failing step cannot roll
 * back the ones that already succeeded.
 */
function splitSteps(sql) {
    const withoutTx = sql
        .split(/\r?\n/)
        .filter((line) => !TX_CONTROL.test(line))
        .join('\n');
    return withoutTx
        .split(STEP_MARKER)
        .map((chunk) => chunk.trim())
        // The first chunk is only the file header comment; it has no statements.
        .filter((chunk) => /[A-Za-z]{3}/.test(chunk.replace(/--[^\n]*/g, '')));
}

function steps() {
    return splitSteps(readSql());
}

/** Table names created here — used by the drift test. */
function createdTables() {
    const names = new Set();
    for (const step of steps()) {
        const re = /CREATE TABLE IF NOT EXISTS\s+([a-z_]+)/gi;
        let m;
        while ((m = re.exec(step))) names.add(m[1]);
    }
    return [...names].sort();
}

const REQUIRED_TABLES = [
    'wms_audit',
    'wms_locations',
    'wms_movements',
    'wms_order_refs',
    'wms_reservations',
    'wms_settings',
    'wms_stock_balances',
    'wms_stock_snapshot'
];

/**
 * Apply every step. Returns a per-step report; never throws.
 * @param {object} dbPool a pg Pool (or anything with .query)
 */
async function initializeWmsTables(dbPool, { onError = null } = {}) {
    const applied = [];
    let list;
    try {
        list = steps();
    } catch (err) {
        console.error('⚠️ WMS migration file unreadable, skipping WMS schema:', err.message);
        return { ok: false, reason: 'unreadable', steps: [] };
    }

    for (let i = 0; i < list.length; i++) {
        try {
            await dbPool.query(list[i]);
            applied.push({ step: i + 1, ok: true });
        } catch (err) {
            console.error(`⚠️ WMS schema step ${i + 1}/${list.length} failed: ${err.message}`);
            applied.push({ step: i + 1, ok: false, error: err.message });
            if (onError) {
                try { onError(err, i + 1); } catch (_) { /* the reporter must not break boot */ }
            }
        }
    }
    return { ok: applied.every((s) => s.ok), steps: applied };
}

/** Cheap presence check the route layer and the status endpoint can use. */
async function wmsSchemaReady(dbPool) {
    try {
        await dbPool.query('SELECT 1 FROM wms_settings LIMIT 1');
        await dbPool.query('SELECT 1 FROM wms_movements LIMIT 1');
        return true;
    } catch (err) {
        return false;
    }
}

module.exports = {
    SQL_FILE,
    SQL_FILES,
    REQUIRED_TABLES,
    readSql,
    splitSteps,
    steps,
    createdTables,
    initializeWmsTables,
    wmsSchemaReady
};
