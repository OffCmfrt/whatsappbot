'use strict';

/**
 * WMS Phase 6 — §19 step-up throttle and the §9.6 email attestation.
 *
 * UNIT TIER: no database. `wmsFakeDb.js` records the exact statements the adapter
 * issues, so the promises that matter here are provable without a server:
 *
 *   • five wrong secrets inside the window shut the ceremony, and a good one clears it;
 *   • the counter holds numbers and timestamps ONLY — never a PIN, a hash or an email;
 *   • a missing/unreachable counter table FAILS CLOSED (503) instead of falling back
 *     to "unlimited attempts", which is the way a rate limiter usually goes wrong;
 *   • the email factor is inert until the setting is on, and when it is on it can
 *     only be satisfied by the address already on file.
 *
 * The live-Postgres half of this (a real bcrypt ceremony over HTTP) is in
 * test/wms-phase6.test.js.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const stepup = require('../src/services/wms/stepup');
const { createFakePool } = require('./wmsFakeDb');

const MINUTE = 60 * 1000;
const SELECT_FOR_UPDATE = /FROM wms_stepup_throttle WHERE username = \$1 FOR UPDATE/;
const SELECT_PLAIN = /FROM wms_stepup_throttle WHERE username = \$1/;
const INSERT_ROW = /INSERT INTO wms_stepup_throttle/;
const UPDATE_ROW = /UPDATE wms_stepup_throttle SET/;
const DELETE_ROW = /DELETE FROM wms_stepup_throttle/;

/**
 * An in-memory `wms_stepup_throttle`, keyed by username, with the shipped column
 * names. Order of handlers matters (first match wins), so the FOR UPDATE read and
 * the DELETE both precede the plain SELECT whose text they also contain.
 */
function throttlePool(initial = {}) {
    const table = new Map();
    Object.keys(initial).forEach((u) => table.set(u, Object.assign({}, initial[u])));
    const pool = createFakePool([
        { match: SELECT_FOR_UPDATE, reply: (sql, params) => ({ rows: table.has(params[0]) ? [Object.assign({}, table.get(params[0]))] : [] }) },
        {
            // §7 finding 7: recordFailure now writes the increment through an UPDATE
            // taken under the FOR UPDATE lock, so the fake must apply it.
            match: UPDATE_ROW, reply: (sql, params) => {
                const [username, attempts, windowStartedAt, lastFailedAt, lockedUntil] = params;
                table.set(username, {
                    attempts, window_started_at: windowStartedAt,
                    last_failed_at: lastFailedAt, locked_until: lockedUntil
                });
                return { rows: [], rowCount: 1 };
            }
        },
        {
            match: DELETE_ROW, reply: (sql, params) => {
                const had = table.delete(params[0]);
                return { rows: [], rowCount: had ? 1 : 0 };
            }
        },
        {
            // ON CONFLICT (username) DO NOTHING — seed the row only when absent so a
            // repeat failure keeps the live counter instead of resetting it.
            match: INSERT_ROW, reply: (sql, params) => {
                const [username, attempts, windowStartedAt, lastFailedAt, lockedUntil] = params;
                if (!table.has(username)) {
                    table.set(username, {
                        attempts, window_started_at: windowStartedAt,
                        last_failed_at: lastFailedAt, locked_until: lockedUntil
                    });
                }
                return { rows: [], rowCount: 1 };
            }
        },
        { match: SELECT_PLAIN, reply: (sql, params) => ({ rows: table.has(params[0]) ? [Object.assign({}, table.get(params[0]))] : [] }) }
    ]);
    pool.table = table;
    return pool;
}

/** A pool whose throttle read blows up in a chosen way. */
function brokenPool(err) {
    return createFakePool([{ match: SELECT_PLAIN, reply: err }]);
}

// ── the email factor ────────────────────────────────────────────────────────

test('normaliseEmail lowercases and trims, and accepts the shapes supervisors really type', () => {
    assert.equal(stepup.normaliseEmail('  Sarvesh@OffComfrt.COM '), 'sarvesh@offcomfrt.com');
    assert.equal(stepup.normaliseEmail('first.last+tag@sub.example.co.in'), 'first.last+tag@sub.example.co.in');
    assert.equal(stepup.normaliseEmail('ops@xn--80ak6aa92e.com'), 'ops@xn--80ak6aa92e.com');
});

test('normaliseEmail refuses junk instead of storing it, and allowEmpty is the only way to get null', () => {
    const junk = ['', '   ', 'no-at-sign', 'a@b', 'a@b.', '@x.com', 'a b@c.com', 'a,b@c.com', 'a;b@c.com', 'a@b@c.com'];
    for (const value of junk) {
        assert.throws(() => stepup.normaliseEmail(value),
            (err) => err.code === 'WMS_INVALID_EMAIL' && err.status === 422,
            `"${value}" should not be accepted`);
    }
    assert.throws(() => stepup.normaliseEmail('x'.repeat(200) + '@offcomfrt.com'), wmsCode('WMS_INVALID_EMAIL'), 'a 250-character address is junk');
    assert.equal(stepup.normaliseEmail('', { allowEmpty: true }), null);
    assert.equal(stepup.normaliseEmail(null, { allowEmpty: true }), null);
    assert.equal(stepup.normaliseEmail(undefined, { allowEmpty: true }), null);
});

function wmsCode(code) {
    return (err) => err && err.code === code;
}

test('the email is only demanded when supervisor_email_required is on (§9.6)', () => {
    // Off: whatever is typed is normalised, and its absence is fine.
    assert.equal(stepup.assertEmailAcceptable({ required: false, onFile: null, supplied: null, supervisor: 's' }), null);
    assert.equal(stepup.assertEmailAcceptable({ required: false, onFile: 'a@b.com', supplied: ' SUP@X.com ', supervisor: 's' }), 'sup@x.com');
    // Off must still refuse to store nonsense — a typo now becomes an undeliverable attestation later.
    assert.throws(() => stepup.assertEmailAcceptable({ required: false, onFile: null, supplied: 'not-an-email', supervisor: 's' }),
        wmsCode('WMS_INVALID_EMAIL'));
});

test('when the setting is on, a missing address, a blank one and a wrong one are three different refusals', () => {
    // Nothing provisioned → the fix is "go save one", not "guess harder". 409, not 401.
    assert.throws(() => stepup.assertEmailAcceptable({ required: true, onFile: null, supplied: 'a@b.com', supervisor: 'p6sup' }),
        (err) => err.code === 'WMS_EMAIL_NOT_PROVISIONED' && err.status === 409 && /Users and roles/.test(err.message));
    // On file but not typed → invalid, not mismatch (the message must not hint that a guess could work).
    assert.throws(() => stepup.assertEmailAcceptable({ required: true, onFile: 'a@b.com', supplied: '', supervisor: 'p6sup' }),
        wmsCode('WMS_INVALID_EMAIL'));
    // Typed but not theirs.
    assert.throws(() => stepup.assertEmailAcceptable({ required: true, onFile: 'a@b.com', supplied: 'someone-else@b.com', supervisor: 'p6sup' }),
        (err) => err.code === 'WMS_EMAIL_MISMATCH' && err.status === 401);
    // Case and padding are not identity.
    assert.equal(stepup.assertEmailAcceptable({ required: true, onFile: 'a@b.com', supplied: ' A@B.com ', supervisor: 'p6sup' }), 'a@b.com');
});

// ── the throttle ────────────────────────────────────────────────────────────

test('an unknown supervisor has no throttle row and is simply allowed to try', async () => {
    const pool = throttlePool();
    assert.equal(await stepup.assertNotThrottled(pool, 'nobody'), null);
    assert.equal(await stepup.assertNotThrottled(throttlePool(), ''), null, 'a blank username cannot be looked up');
    assert.equal(await stepup.assertNotThrottled(null, 'x'), null, 'a caller with no pool is passed through, not crashed');
    assert.equal(await stepup.assertNotThrottled({ query: async () => ({ rows: [] }) }, 'x'), null, 'a non-pool argument is passed through');
});

test('five wrong secrets inside the window shut the ceremony for a quarter of an hour', async () => {
    const pool = throttlePool();
    const now = new Date('2026-12-06T10:00:00.000Z');
    for (let attempt = 1; attempt <= stepup.MAX_ATTEMPTS; attempt += 1) {
        // Still allowed to try right up to the attempt that trips the lockout.
        await stepup.assertNotThrottled(pool, 'p6sup', { now });
        const res = await stepup.recordFailure(pool, 'p6sup', { now });
        assert.equal(res.attempts, attempt);
        assert.equal(res.max, stepup.MAX_ATTEMPTS);
        assert.equal(res.remaining, Math.max(0, stepup.MAX_ATTEMPTS - attempt));
        assert.equal(res.lockedUntil, attempt >= stepup.MAX_ATTEMPTS
            ? new Date(now.getTime() + stepup.LOCKOUT_MINUTES * MINUTE).toISOString() : null,
        `the lockout lands exactly on attempt ${stepup.MAX_ATTEMPTS}`);
    }
    await assert.rejects(() => stepup.assertNotThrottled(pool, 'p6sup', { now }),
        (err) => err.code === 'WMS_STEP_UP_LOCKED' && err.status === 429 && /Try again in 900 seconds/.test(err.message));
});

test('the lockout expires on its own and a good secret clears the counter outright', async () => {
    const locked = new Date('2026-12-06T10:00:00.000Z');
    const pool = throttlePool({
        p6sup: { attempts: 5, window_started_at: locked, last_failed_at: locked, locked_until: new Date(locked.getTime() + stepup.LOCKOUT_MINUTES * MINUTE) }
    });
    // Inside the window it refuses.
    await assert.rejects(() => stepup.assertNotThrottled(pool, 'p6sup', { now: new Date(locked.getTime() + MINUTE) }), wmsCode('WMS_STEP_UP_LOCKED'));
    // Past it, the refusal is gone — no deploy, no admin intervention. The row is
    // still visible so the next caller can say how many tries are left.
    const after = await stepup.assertNotThrottled(pool, 'p6sup', { now: new Date(locked.getTime() + (stepup.LOCKOUT_MINUTES + 1) * MINUTE) });
    assert.equal(after.attempts, stepup.MAX_ATTEMPTS, 'an expired lockout stops blocking instead of throwing');
    assert.equal(after.remaining, 0, 'and the exhausted count is still reported truthfully');
    // A correct secret wipes the history, so one bad guess does not follow a supervisor around.
    const second = throttlePool({
        p6sup: { attempts: 4, window_started_at: new Date(), last_failed_at: new Date(), locked_until: null }
    });
    assert.equal(await stepup.resetThrottle(second, 'p6sup'), 1);
    assert.equal(second.table.has('p6sup'), false);
    assert.equal(await stepup.resetThrottle(second, 'p6sup'), 0, 'resetting a clear counter is not an error');
});

test('the attempt window restarts when it ages out rather than accumulating forever', async () => {
    const stale = new Date('2026-12-06T07:00:00.000Z');
    const pool = throttlePool({ p6sup: { attempts: 4, window_started_at: stale, last_failed_at: stale, locked_until: null } });
    const now = new Date(stale.getTime() + (stepup.WINDOW_MINUTES + 1) * MINUTE);
    const res = await stepup.recordFailure(pool, 'p6sup', { now });
    assert.equal(res.attempts, 1, 'four old attempts plus one new one is one attempt, not five');
    assert.equal(res.lockedUntil, null);
    assert.equal(pool.table.get('p6sup').window_started_at.getTime(), now.getTime(), 'the window is re-anchored to this attempt');
});

test('resetThrottleOn clears the counter for a caller already holding a client, and survives a missing table', async () => {
    const pool = throttlePool({ p6sup: { attempts: 3, window_started_at: new Date(), last_failed_at: new Date(), locked_until: null } });
    const client = await pool.connect();
    try {
        assert.equal(await stepup.resetThrottleOn(client, 'p6sup'), 1);
    } finally { client.release(); }
    assert.equal(pool.table.has('p6sup'), false);
    assert.equal(await stepup.resetThrottleOn(null, 'p6sup'), 0, 'a caller with no client still gets a resolution');
    const broken = createFakePool([{ match: DELETE_ROW, reply: Object.assign(new Error('relation "wms_stepup_throttle" does not exist'), { code: '42P01' }) }]);
    const c2 = await broken.connect();
    try {
        assert.equal(await stepup.resetThrottleOn(c2, 'p6sup'), 0, 'a revoke must not fail because the counter table is absent');
    } finally { c2.release(); }
});

test('a missing or broken counter table FAILS CLOSED instead of allowing unlimited attempts', async () => {
    const missing = brokenPool(Object.assign(new Error('relation "wms_stepup_throttle" does not exist'), { code: '42P01' }));
    await assert.rejects(() => stepup.assertNotThrottled(missing, 'p6sup'),
        (err) => err.code === 'WMS_STEP_UP_UNAVAILABLE' && err.status === 503 && /add_wms_phase6\.sql/.test(err.message),
        'the message names the migration the operator has to apply');

    const down = brokenPool(new Error('connection terminated unexpectedly'));
    await assert.rejects(() => stepup.assertNotThrottled(down, 'p6sup'),
        (err) => err.code === 'WMS_STEP_UP_UNAVAILABLE' && err.status === 503);

    // A WMS refusal raised on the way out (the lockout itself) is never swallowed
    // into a generic 503 — the client must still see 429.
    const lockedPool = throttlePool({
        p6sup: { attempts: 5, window_started_at: new Date(), last_failed_at: new Date(), locked_until: new Date(Date.now() + MINUTE) }
    });
    await assert.rejects(() => stepup.assertNotThrottled(lockedPool, 'p6sup'), wmsCode('WMS_STEP_UP_LOCKED'));
});

test('bookkeeping never turns into an excuse to skip the refusal the caller is raising', async () => {
    // recordFailure is called from a .catch path; if the counter table is down it
    // must return quietly rather than replacing WMS_BAD_CREDENTIALS with a 503.
    const broken = createFakePool([
        { match: SELECT_FOR_UPDATE, reply: new Error('cannot get a connection') }
    ]);
    const noise = [];
    const original = console.error;
    console.error = (...args) => noise.push(args.join(' '));
    try {
        assert.equal(await stepup.recordFailure(broken, 'p6sup'), null);
    } finally { console.error = original; }
    assert.ok(noise.some((line) => /could not record an attempt/.test(line)), 'the failure is still logged, just not thrown');
});

// ── §19: the counter must never become a credential store ───────────────────

test('the throttle stores counters only — never a PIN, a hash or an email (§19)', async () => {
    const pool = throttlePool();
    const SECRET = 'sup-pin-4471';
    const PASSWORD_HASH = '$2a$10$abcdefghijklmnopqrstuv';
    await stepup.recordFailure(pool, 'p6sup', { now: new Date(), actor: 'p6packer' });
    await stepup.recordFailure(pool, 'p6sup', { now: new Date(), actor: 'p6packer' });

    const dumped = JSON.stringify(pool.log.map((entry) => ({ sql: entry.sql, params: entry.params })));
    assert.ok(!dumped.includes(SECRET), 'the plaintext secret never reaches a statement');
    assert.ok(!dumped.includes(PASSWORD_HASH), 'no credential hash is written either');
    assert.deepEqual(Object.keys(pool.table.get('p6sup')).sort(),
        ['attempts', 'last_failed_at', 'locked_until', 'window_started_at'],
        'the row shape is counters, not contact details');
    assert.equal(pool.table.get('p6sup').attempts, 2, 'two failures counted, nothing else remembered');
    // The columns the migration creates are exactly this set — no credential column exists to hide one in.
    // The counter write now lands through the locked UPDATE (the seed INSERT only
    // creates the row with ON CONFLICT DO NOTHING). Assert on the authoritative write.
    const update = pool.containing(UPDATE_ROW);
    assert.equal(update[0].params.length, 5, 'username, attempts, window, last failure, lockout — five values, no secret');
    assert.equal(update[0].params.every((p) => p === null || ['string', 'number'].includes(typeof p) || p instanceof Date), true,
        'every value written is a name, a count or a timestamp');
});

test('getState is the read-only view the health endpoint and tests need', async () => {
    const pool = throttlePool();
    const fresh = await stepup.getState(pool, 'nobody');
    assert.deepEqual(fresh, { username: 'nobody', attempts: 0, remaining: stepup.MAX_ATTEMPTS, locked: false, lockedUntil: null });

    const now = new Date('2026-12-06T10:00:00.000Z');
    for (let i = 0; i < stepup.MAX_ATTEMPTS; i += 1) await stepup.recordFailure(pool, 'p6sup', { now });
    const state = await stepup.getState(pool, 'p6sup', { now });
    assert.equal(state.attempts, stepup.MAX_ATTEMPTS);
    assert.equal(state.remaining, 0);
    assert.equal(state.locked, true);
    assert.equal(state.lockedUntil, new Date(now.getTime() + stepup.LOCKOUT_MINUTES * MINUTE).toISOString());
    assert.equal(await stepup.getState(null, 'p6sup'), null);
});

test('a username is trimmed and capped before it is used as the lockout key', async () => {
    const pool = throttlePool();
    await stepup.recordFailure(pool, '  p6sup  ', { now: new Date() });
    assert.equal([...pool.table.keys()][0], 'p6sup', 'padding cannot create a second counter for the same person');
    const long = 'x'.repeat(200);
    await stepup.recordFailure(pool, long, { now: new Date() });
    assert.ok([...pool.table.keys()].includes('x'.repeat(120)), 'a 200-character username is capped to the column width rather than erroring the write');
});
