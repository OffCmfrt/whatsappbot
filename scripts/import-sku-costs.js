#!/usr/bin/env node
/**
 * §3 inventory-cost importer — maps approved product cost into the SINGLE
 * canonical field `wms_sku_planning.cost` via the existing idempotent write path
 * (planningDb.upsertSkuPlanning). It never writes a competing cost column, never
 * invents a cost, and never substitutes a selling price.
 *
 * Safety:
 *   * Default is DRY-RUN: it reads the CSV, validates each row and prints the
 *     proposed mapping without touching the database.
 *   * Writes require --apply.
 *   * Connects to WMS_TEST_DB_URL (loopback) by default. If only a non-loopback
 *     URL is available it refuses unless --confirm-non-prod=true is passed.
 *   * sku_key must already exist in manual_inventory (SKU identity reuses it), so
 *     this can never mint a new catalogue row.
 *
 * Usage:
 *   node scripts/import-sku-costs.js <csv> [--apply] [--confirm-non-prod=true]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
require('dotenv').config();

const identity = require('../src/services/wms/identity');
const planningDb = require('../src/services/wms/planning-db');

function parseCsv(file) {
    const lines = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');
    const rows = [];
    let header = false;
    for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const [sku, cost] = line.split(',').map(s => (s || '').trim());
        if (!header) { header = true; if (/sku_key/i.test(sku)) continue; }
        rows.push({ sku, cost });
    }
    return rows;
}

function isLoopback(url) { return /127\.0\.0\.1|localhost/.test(url || ''); }

(async () => {
    const args = process.argv.slice(2);
    const file = args.find(a => !a.startsWith('--'));
    if (!file || !fs.existsSync(path.resolve(file))) {
        console.error('usage: node scripts/import-sku-costs.js <csv> [--apply] [--confirm-non-prod=true]');
        process.exit(2);
    }
    const apply = args.includes('--apply');
    const confirmNonProd = args.includes('--confirm-non-prod=true');
    const url = process.env.WMS_TEST_DB_URL || process.env.SUPABASE_DB_URL || '';
    if (!url) { console.error('No database URL (set WMS_TEST_DB_URL).'); process.exit(2); }
    if (!isLoopback(url) && !confirmNonProd) {
        console.error('REFUSED: target database is not loopback. Pass --confirm-non-prod=true only if you are certain this is a non-production database.');
        process.exit(3);
    }

    const pool = new Pool({ connectionString: url, max: 2, ssl: isLoopback(url) ? false : { rejectUnauthorized: false } });
    const rows = parseCsv(path.resolve(file));
    const report = { total: rows.length, valid: 0, skipped: [], applied: 0 };
    try {
        for (const { sku, cost } of rows) {
            const key = identity.normalizeSkuKey(sku);
            const num = Number(cost);
            if (!key || !Number.isFinite(num) || num < 0) { report.skipped.push({ sku, reason: 'cost must be a finite number >= 0' }); continue; }
            const exists = await pool.query('SELECT 1 FROM manual_inventory WHERE sku_key = $1', [key]);
            if (!exists.rowCount) { report.skipped.push({ sku: key, reason: 'sku_key not present in manual_inventory' }); continue; }
            const current = await pool.query('SELECT cost FROM wms_sku_planning WHERE sku_key = $1', [key]);
            const before = current.rowCount ? current.rows[0].cost : null;
            report.valid++;
            console.log(`${apply ? 'APPLY' : 'DRY  '} ${key}: ${before === null ? '(unset)' : before} -> ${num.toFixed(2)}`);
            if (apply) { await planningDb.upsertSkuPlanning(pool, { skuKey: key, cost: num }); report.applied++; }
        }
        console.log(`\n${apply ? 'APPLIED' : 'DRY-RUN'} total=${report.total} valid=${report.valid} applied=${report.applied} skipped=${report.skipped.length}`);
        if (report.skipped.length) console.log('skipped:', JSON.stringify(report.skipped));
        if (!apply) console.log('(no writes — rerun with --apply to commit)');
    } finally {
        await pool.end();
    }
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
