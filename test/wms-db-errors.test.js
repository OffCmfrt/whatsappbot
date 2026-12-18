'use strict';

/**
 * §6 live-acceptance regression: isMissingTable must NOT mask a real SQL type bug.
 *
 * The blanket /does not exist/i check used to answer "true" for Postgres 42883
 * "operator does not exist" (a genuine query defect) and route it to a misleading
 * WMS_SCHEMA_MISSING 503. These assertions pin the narrowed behaviour: only an
 * uncreated migration object reads as a missing table.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const wmsDb = require('../src/services/wms/wmsDb');

test('a genuinely uncreated relation/column still reads as missing', () => {
    assert.equal(wmsDb.isMissingTable(Object.assign(new Error('relation "wms_movements" does not exist'), { code: '42P01' })), true);
    assert.equal(wmsDb.isMissingTable(Object.assign(new Error('column "foo" does not exist'), { code: '42703' })), true);
    // message-only fallback (driver that omits the code)
    assert.equal(wmsDb.isMissingTable(new Error('relation "wms_order_refs" does not exist')), true);
});

test('a SQL type bug ("operator does not exist") is NOT reported as a missing table', () => {
    const err = Object.assign(new Error('operator does not exist: character varying = integer'), { code: '42883' });
    assert.equal(wmsDb.isMissingTable(err), false,
        '42883 is a real query defect and must fall through to WMS_DB_ERROR, not WMS_SCHEMA_MISSING');
});

test('other "does not exist" nouns that are not migration objects are not missing tables', () => {
    assert.equal(wmsDb.isMissingTable(new Error('type "citext" does not exist')), false);
    assert.equal(wmsDb.isMissingTable(new Error('function foo(integer) does not exist')), false);
});

test('toWmsError keeps the misclassified type bug out of the 503 schema bucket', () => {
    const err = Object.assign(new Error('operator does not exist: character varying = integer'), { code: '42883' });
    const mapped = wmsDb.toWmsError(err, 'lookup failed');
    assert.equal(mapped.code, 'WMS_DB_ERROR');
    assert.equal(mapped.status, 500);
});
