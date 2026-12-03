'use strict';

/**
 * WMS Phase 1 — settings and the two production flags.
 *
 * The flags are the only thing standing between this code and live stock, so
 * the property that matters is not "does it read a row" but "does it fail
 * closed". Every failure mode here — missing table, unreachable database,
 * garbage in the value column — must resolve to `false`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const settings = require('../src/services/wms/settings');
const { createFakePool, sequence } = require('./wmsFakeDb');

const SELECT = /SELECT key, value, kind FROM wms_settings/;

function poolWith(rows, error) {
    return createFakePool([
        { match: SELECT, reply: error || { rows } }
    ]);
}

async function withEnv(name, value, fn) {
    const had = Object.prototype.hasOwnProperty.call(process.env, name);
    const previous = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    settings.invalidateSettingsCache();
    try {
        // Awaited inside the try: restoring the environment first would leave the
        // asynchronous read with nothing to override from.
        return await fn();
    } finally {
        if (had) process.env[name] = previous;
        else delete process.env[name];
        settings.invalidateSettingsCache();
    }
}

test('both flags default to off when the table is empty', async () => {
    settings.invalidateSettingsCache();
    const s = await settings.loadSettings(poolWith([]), { fresh: true });
    assert.equal(s.wms_ledger_enabled, false);
    assert.equal(s.wms_mirror_enabled, false);
});

test('a missing wms_settings table fails closed, not open', async () => {
    settings.invalidateSettingsCache();
    const boom = Object.assign(new Error('relation "wms_settings" does not exist'), { code: '42P01' });
    const s = await settings.loadSettings(poolWith([], boom), { fresh: true });
    assert.equal(s.wms_ledger_enabled, false, 'a broken schema must never switch the ledger on');
    assert.equal(s.default_buffer, 2, 'safe defaults still apply');
});

test('a pool that cannot connect at all still returns usable defaults', async () => {
    settings.invalidateSettingsCache();
    const dying = { async connect() { throw new Error('timeout exceeded when trying to connect'); } };
    const s = await settings.loadSettings(dying, { fresh: true });
    assert.equal(s.wms_ledger_enabled, false);
});

test('stored values are typed, and an unparseable value is ignored rather than trusted', async () => {
    settings.invalidateSettingsCache();
    const s = await settings.loadSettings(poolWith([
        { key: 'wms_ledger_enabled', value: 'true', kind: 'boolean' },
        { key: 'default_buffer', value: '5', kind: 'number' },
        { key: 'idle_minutes', value: 'not a number', kind: 'number' },
        { key: 'sigma_window_days', value: '{oops', kind: 'json' }
    ]), { fresh: true });

    assert.equal(s.wms_ledger_enabled, true);
    assert.equal(s.default_buffer, 5);
    assert.equal(s.idle_minutes, 10, 'a corrupt number falls back to the default');
    assert.equal(s.sigma_window_days, 60);
});

test('only the literal true reads as enabled', async () => {
    for (const [raw, expected] of [['true', true], ['TRUE', true], [' true ', true], ['1', false], ['yes', false], ['', false], ['false', false]]) {
        settings.invalidateSettingsCache();
        const s = await settings.loadSettings(poolWith([{ key: 'wms_ledger_enabled', value: raw, kind: 'boolean' }]), { fresh: true });
        assert.equal(s.wms_ledger_enabled, expected, `value "${raw}"`);
    }
});

test('mirroring cannot be switched on while the ledger is off', async () => {
    settings.invalidateSettingsCache();
    const pool = poolWith([
        { key: 'wms_mirror_enabled', value: 'true', kind: 'boolean' },
        { key: 'wms_ledger_enabled', value: 'false', kind: 'boolean' }
    ]);
    assert.equal(await settings.isMirrorEnabled(pool), false);
    assert.equal(await settings.isLedgerEnabled(pool), false);
});

test('mirroring is only real once the ledger is live too', async () => {
    settings.invalidateSettingsCache();
    const pool = poolWith([
        { key: 'wms_mirror_enabled', value: 'true', kind: 'boolean' },
        { key: 'wms_ledger_enabled', value: 'true', kind: 'boolean' }
    ]);
    assert.equal(await settings.isMirrorEnabled(pool), true);
});

test('an environment variable can pin a flag without a SQL edit', async () => {
    await withEnv('WMS_WMS_LEDGER_ENABLED', 'true', async () => {
        settings.invalidateSettingsCache();
        const pool = poolWith([{ key: 'wms_ledger_enabled', value: 'false', kind: 'boolean' }]);
        assert.equal(await settings.isLedgerEnabled(pool), true, 'the deploy-time pin wins over the row');
    });
});

test('an empty environment variable does not override anything', async () => {
    await withEnv('WMS_WMS_LEDGER_ENABLED', '', async () => {
        settings.invalidateSettingsCache();
        const pool = poolWith([{ key: 'wms_ledger_enabled', value: 'false', kind: 'boolean' }]);
        assert.equal(await settings.isLedgerEnabled(pool), false);
    });
});

test('settings are cached, so a polling screen does not query per request', async () => {
    settings.invalidateSettingsCache();
    const pool = poolWith([{ key: 'default_buffer', value: '3', kind: 'number' }]);
    await settings.loadSettings(pool);
    await settings.loadSettings(pool);
    await settings.loadSettings(pool);
    assert.equal(pool.issued(SELECT), 1, 'three reads, one query');
});

test('saving a setting invalidates the cache so the next read sees it', async () => {
    settings.invalidateSettingsCache();
    // The fake cannot apply an upsert, so the second read is scripted with the
    // saved value. What is under test is that the read happens again at all.
    const pool = createFakePool([
        { match: SELECT, reply: sequence([{ rows: [{ key: 'default_buffer', value: '2', kind: 'number' }] }, { rows: [{ key: 'default_buffer', value: '7', kind: 'number' }] }]) },
        { match: /INSERT INTO wms_settings/, reply: { rows: [{ key: 'default_buffer', value: '7', kind: 'number' }] } }
    ]);
    assert.equal((await settings.loadSettings(pool)).default_buffer, 2);

    await settings.setSetting(pool, { key: 'default_buffer', value: 7, actor: 'sarvesh' });
    // No `fresh` flag: the cache alone must have been dropped by the save.
    assert.equal((await settings.loadSettings(pool)).default_buffer, 7);
    assert.equal(pool.issued(SELECT), 2);
});

// ── validation on the write path ───────────────────────────────────────────

test('a negative setting is refused before it reaches SQL', async () => {
    const pool = createFakePool([]);
    await assert.rejects(
        () => settings.setSetting(pool, { key: 'default_buffer', value: -1, actor: 'root' }),
        (err) => err.code === 'WMS_INVALID_SETTING' && err.status === 422
    );
    assert.equal(pool.issued(/INSERT INTO wms_settings/), 0);
});

test('a demand window shorter than a week is refused, because sigma needs history', async () => {
    const pool = createFakePool([]);
    await assert.rejects(
        () => settings.setSetting(pool, { key: 'sigma_window_days', value: 3, actor: 'root' }),
        (err) => /at least 7 days/.test(err.message)
    );
});

test('a non-numeric value for a numeric setting is refused rather than stored as NaN', async () => {
    const pool = createFakePool([]);
    await assert.rejects(
        () => settings.setSetting(pool, { key: 'idle_minutes', value: 'soon', actor: 'root' }),
        (err) => err.code === 'WMS_INVALID_SETTING'
    );
});

test('an over-long or blank key is refused', async () => {
    const pool = createFakePool([]);
    for (const key of ['', '   ', 'x'.repeat(49)]) {
        await assert.rejects(
            () => settings.setSetting(pool, { key, value: '1', actor: 'root' }),
            (err) => err.code === 'WMS_INVALID_SETTING', `key "${key.slice(0, 8)}…"`
        );
    }
});

test('saving a setting is one transaction and writes an audit row naming the operator', async () => {
    const pool = createFakePool([
        { match: /INSERT INTO wms_settings/, reply: { rows: [{ key: 'default_buffer', value: '4', kind: 'number' }] } }
    ]);
    await settings.setSetting(pool, { key: 'default_buffer', value: 4, actor: 'sarvesh' });

    assert.equal(pool.state.connects, 1);
    assert.equal(pool.issued(/BEGIN/), 1);
    assert.equal(pool.issued(/COMMIT/), 1);
    const audit = pool.containing(/INSERT INTO wms_audit/)[0];
    assert.equal(audit.params[0], 'sarvesh');
    assert.match(audit.sql, /'wms\.setting\.update'/, 'the action is a literal, so it cannot be spoofed by the value');
    assert.equal(audit.params[1], 'default_buffer');
    assert.equal(audit.txDepth, 1, 'the audit row commits with the change');
});

test('the boolean flag is normalised to the strings the table CHECK allows', async () => {
    const pool = createFakePool([
        { match: /INSERT INTO wms_settings/, reply: { rows: [{ key: 'wms_ledger_enabled', value: 'true', kind: 'boolean' }] } }
    ]);
    await settings.setSetting(pool, { key: 'wms_ledger_enabled', value: true, actor: 'root' });
    const row = pool.containing(/INSERT INTO wms_settings/)[0].params;
    assert.deepEqual([row[1], row[2]], ['true', 'boolean']);
});

test('editing a setting never touches live stock', async () => {
    const pool = createFakePool([
        { match: /INSERT INTO wms_settings/, reply: { rows: [{ key: 'default_buffer', value: '4', kind: 'number' }] } }
    ]);
    await settings.setSetting(pool, { key: 'default_buffer', value: 4, actor: 'root' });
    assert.equal(pool.issued(/manual_inventory/i), 0);
    assert.equal(pool.issued(/wms_stock_balances/), 0);
});

test('toTyped is honest about what it cannot parse', () => {
    assert.equal(settings.toTyped('boolean', 'TRUE'), true);
    assert.equal(settings.toTyped('number', 'abc'), undefined);
    assert.equal(settings.toTyped('json', '{bad'), undefined);
    assert.equal(settings.toTyped('string', null), undefined);
    assert.deepEqual(settings.toTyped('json', '{"a":1}'), { a: 1 });
});
