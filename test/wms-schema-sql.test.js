'use strict';

/**
 * WMS Phase 1 — the migration file is the schema, so it gets tested like code.
 *
 * These assertions are the mechanical version of the production-safety promise:
 * the Phase 1 migration must be additive, must ship both flags off, must use the
 * four canonical buckets, and must never touch existing stock rows. If someone
 * later edits add_wms_ledger.sql to "just" pre-seed quantities, this suite fails.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const wmsSchema = require('../src/database/wmsSchema');

test('the SQL file is the single source of truth and splits into steps', () => {
    const steps = wmsSchema.steps();
    assert.ok(steps.length >= 9, `expected at least 9 steps, got ${steps.length}`);
    for (const step of steps) {
        // The outer transaction control must be gone. Note the trigger bodies in
        // step 3 and step 8 legitimately contain a plpgsql BEGIN ... END block,
        // so only a statement-level BEGIN; counts here.
        assert.equal(/^\s*BEGIN\s*;/i.test(step), false, 'outer BEGIN must be stripped for the boot path');
        assert.equal(/^\s*COMMIT\s*;/im.test(step), false, 'outer COMMIT must be stripped for the boot path');
        assert.ok(step.trim().length > 20);
    }
});

test('every required WMS table is created', () => {
    const created = wmsSchema.createdTables();
    for (const table of wmsSchema.REQUIRED_TABLES) {
        assert.ok(created.includes(table), `${table} is not created by the migration`);
    }
});

test('the migration is additive: no data destruction and no legacy stock writes', () => {
    const sql = wmsSchema.readSql();
    const code = sql
        .split(/\r?\n/)
        .filter((line) => !/^\s*--/.test(line))
        .join('\n');

    assert.equal(/DROP\s+(TABLE|COLUMN|INDEX|SEQUENCE|FUNCTION)/i.test(code), false,
        'the executable part of the migration must not drop anything');
    // The one permitted DROP is the re-creatable trigger, which must always be
    // followed by its CREATE so the step stays idempotent.
    const drops = (code.match(/DROP\s+TRIGGER\s+IF\s+EXISTS\s+([a-z_]+)/gi) || []).map((s) => s.split(' ').pop());
    for (const name of drops) {
        assert.ok(new RegExp(`CREATE\\s+TRIGGER\\s+${name}`, 'i').test(code), `${name} dropped without being recreated`);
    }
    assert.ok(drops.length > 0, 'the append-only triggers are expected to use this pattern');
    assert.equal(/UPDATE\s+manual_inventory/i.test(code), false,
        'Phase 1 must not write manual_inventory.quantity');
    assert.equal(/DELETE\s+FROM\s+manual_inventory/i.test(code), false);
    assert.equal(/INSERT\s+INTO\s+manual_inventory/i.test(code), false);
    assert.equal(/TRUNCATE/i.test(code), false);
    assert.equal(/ALTER\s+TABLE\s+manual_inventory/i.test(code), false,
        'the existing catalogue table must not be altered');
});

test('all four buckets are persisted and the retired three-bucket design is absent', () => {
    const sql = wmsSchema.readSql();
    for (const bucket of ['Sellable', 'Packing', 'QCHold', 'Damaged']) {
        assert.ok(sql.includes(`'${bucket}'`), `bucket ${bucket} missing from the CHECK constraint`);
    }
    // The earlier draft used Available / InTransit / Hold. Those names must not
    // reappear as bucket values, or ledger.js and the database will disagree.
    for (const stale of ['Available', 'InTransit', 'In_Transit', 'Hold']) {
        assert.equal(new RegExp(`bucket[^\\n]*'${stale}'`).test(sql), false,
            `stale bucket "${stale}" leaked into the schema`);
    }
});

test('movement types in the CHECK match the shipped constants module', () => {
    const { VALID_MOVEMENT_TYPES } = require('../src/services/wms/constants');
    const sql = wmsSchema.readSql();
    const block = sql.match(/CHECK \(type IN \(([\s\S]*?)\)\)/);
    assert.ok(block, 'no movement type CHECK found');
    const inSql = [...block[1].matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]).sort();
    assert.deepEqual(inSql, [...VALID_MOVEMENT_TYPES].sort(),
        'the database and the rule table must accept the same movement types');
});

test('both production flags are seeded OFF', () => {
    const sql = wmsSchema.readSql();
    const ledger = sql.match(/\('wms_ledger_enabled',\s*'(\w+)'/);
    const mirror = sql.match(/\('wms_mirror_enabled',\s*'(\w+)'/);
    assert.ok(ledger && mirror, 'flag seeds missing');
    assert.equal(ledger[1], 'false');
    assert.equal(mirror[1], 'false');
});

test('the movement table is protected by an append-only trigger', () => {
    const sql = wmsSchema.readSql();
    assert.match(sql, /CREATE TRIGGER trg_wms_movements_append_only/);
    assert.match(sql, /BEFORE UPDATE OR DELETE ON wms_movements/);
    assert.match(sql, /RAISE EXCEPTION/);
});

test('idempotency is enforced by a partial unique index, matching the house pattern', () => {
    const sql = wmsSchema.readSql();
    assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS uq_wms_mov_idempotency\s+ON wms_movements \(idempotency_key\)\s+WHERE idempotency_key IS NOT NULL/);
    assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS uq_wms_res_open_line\s+ON wms_reservations \(order_id, sku_key\)\s+WHERE state = 'Active'/);
});

test('sku_key remains the canonical join key — no second catalogue is created', () => {
    const sql = wmsSchema.readSql();
    assert.equal(/CREATE TABLE IF NOT EXISTS wms_(products|skus|catalogue|items)\b/i.test(sql), false,
        'a WMS-owned product table would be a second catalogue');
    assert.match(sql, /sku_key\s+VARCHAR\(255\) NOT NULL REFERENCES manual_inventory\(sku_key\)/);
});

test('initializeWmsTables runs every step and survives a failing step', async () => {
    const seen = [];
    const pool = {
        async query(sql) {
            seen.push(sql);
            if (/CREATE TABLE IF NOT EXISTS wms_stock_snapshot/.test(sql)) {
                throw Object.assign(new Error('permission denied for relation'), { code: '42501' });
            }
            return { rows: [] };
        }
    };
    const result = await wmsSchema.initializeWmsTables(pool);

    assert.equal(seen.length, wmsSchema.steps().length, 'every step must be attempted');
    assert.equal(result.ok, false, 'a failed step must be reported');
    const failed = result.steps.filter((s) => !s.ok);
    assert.equal(failed.length, 1);
    assert.match(failed[0].error, /permission denied/);
});

test('initializeWmsTables is idempotent — a second boot issues the same steps', async () => {
    let calls = 0;
    const pool = { async query() { calls += 1; return { rows: [] }; } };
    await wmsSchema.initializeWmsTables(pool);
    const first = calls;
    await wmsSchema.initializeWmsTables(pool);
    assert.equal(calls, first * 2);
    assert.equal(wmsSchema.steps().length, first);
});

test('wmsSchemaReady reflects presence of the ledger tables', async () => {
    const ok = { async query() { return { rows: [1] }; } };
    assert.equal(await wmsSchema.wmsSchemaReady(ok), true);

    const missing = {
        async query(sql) {
            if (/wms_movements/.test(sql)) {
                throw Object.assign(new Error('relation "wms_movements" does not exist'), { code: '42P01' });
            }
            return { rows: [1] };
        }
    };
    assert.equal(await wmsSchema.wmsSchemaReady(missing), false);
});
