'use strict';

/**
 * WMS §6.5 — the browser scanner capture module, unit-tested headless.
 *
 * The WL2 is a keyboard emulator, so the module's whole job is behavioural: tell a
 * scan from typing, route by prefix, debounce a re-read, suppress a paste and never
 * lose a read when the network is down. Each of §6.5's eight behaviours is one of
 * these tests, driven by feeding keydowns with an explicit clock so no real DOM or
 * timer is involved.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const Scanner = require('../public/shoppers/assets/shoppers-wms-scanner.js');

// 'OFC0000001234' = OFC + 10 digits, a valid §6.4 Code-128 SKU label.
const SKU_CODE = 'OFC0000001234';

function harness(opts = {}) {
    const acks = [];
    const submits = [];
    let clock = 0;
    const scanner = Scanner.createScannerCapture(Object.assign({
        now: () => clock,
        onAck: (e) => acks.push(e),
        submit: (code, meta) => {
            submits.push({ code, meta });
            return opts.submit
                ? opts.submit(code, meta)
                : Promise.resolve({ ok: true });
        }
    }, opts.options || {}));

    // Type a whole code as a scanner burst: `gap` ms between keys, Enter to end.
    function scan(code, startAt = clock, gap = 2) {
        let t = startAt;
        for (const ch of code) { scanner.press(ch, t); t += gap; }
        scanner.press('Enter', t);
        clock = t;
        return t;
    }
    const drain = () => new Promise((r) => setImmediate(r));
    return { scanner, acks, submits, scan, drain };
}

test('a fast burst ending with Enter is a scan and reaches submit', async () => {
    const h = harness();
    h.scan(SKU_CODE);
    await h.drain();
    assert.equal(h.submits.length, 1);
    assert.equal(h.submits[0].code, SKU_CODE);
    assert.equal(h.submits[0].meta.route, Scanner.ROUTES.SKU);
    assert.match(h.submits[0].meta.idempotencyKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'the read carries a unique event id (UUID) for retry safety (§6.5)');
    assert.deepEqual(h.acks.map((a) => a.status), ['Read']);
});

test('a slow human typing of the same code is "Typed", never submitted', async () => {
    const h = harness();
    h.scan(SKU_CODE, 0, 100); // 100 ms/key is far above the 40 ms scan threshold
    await h.drain();
    assert.equal(h.submits.length, 0, 'typing must not be mistaken for a scan');
    assert.deepEqual(h.acks.map((a) => a.status), ['Typed']);
});

test('nothing is submitted until Enter terminates the burst', async () => {
    const h = harness();
    let t = 0;
    for (const ch of SKU_CODE) { h.scanner.press(ch, t); t += 2; }
    await h.drain();
    assert.equal(h.submits.length, 0, 'the code is still open, no Enter yet');
    assert.equal(h.acks.length, 0, 'no acknowledgement before Enter');
});

test('an out-of-shape read is ignored, not counted', async () => {
    const h = harness();
    h.scan('XYZ999');
    await h.drain();
    assert.equal(h.submits.length, 0);
    assert.deepEqual(h.acks.map((a) => a.status), ['Ignored']);
});

test('the same unit twice inside the debounce window counts once', async () => {
    const h = harness();
    h.scan(SKU_CODE, 0);
    await h.drain();
    h.scan(SKU_CODE, 300); // a re-read well inside the 800 ms window
    await h.drain();
    assert.equal(h.submits.length, 1, 'the duplicate was debounced, not submitted (§6.6.2)');
    assert.deepEqual(h.acks.map((a) => a.status), ['Read', 'Debounced']);
});

test('the same unit after the debounce window is counted again', async () => {
    const h = harness();
    h.scan(SKU_CODE, 0);
    await h.drain();
    h.scan(SKU_CODE, 5000);
    await h.drain();
    assert.equal(h.submits.length, 2, 'outside the window it is a genuine second unit');
    assert.notEqual(h.submits[0].meta.idempotencyKey, h.submits[1].meta.idempotencyKey, 'two accepted reads get two distinct event ids, so each counts a unit (§7.2)');
});

test('paste is suppressed and never treated as a physical read', async () => {
    const h = harness();
    h.scanner.paste();
    await h.drain();
    assert.equal(h.submits.length, 0);
    assert.deepEqual(h.acks.map((a) => a.status), ['PasteSuppressed']);
});

test('codes route by content prefix, and a foreign EAN never reads as a SKU', () => {
    assert.equal(Scanner.routeCode(SKU_CODE), Scanner.ROUTES.SKU);
    assert.equal(Scanner.routeCode('LOC-A1'), Scanner.ROUTES.LOCATION);
    assert.equal(Scanner.routeCode('INF-ABC123'), Scanner.ROUTES.ORDER);
    assert.equal(Scanner.routeCode('RPL-9'), Scanner.ROUTES.ORDER);
    assert.equal(Scanner.routeCode('hello world'), Scanner.ROUTES.UNKNOWN);
    assert.notEqual(Scanner.routeCode('9780306406157'), Scanner.ROUTES.SKU,
        'a stranger EAN off a product box must not resolve to an OFFCOMFRT SKU (§6.4)');
});

test('an offline read is buffered and replayed on flush with its key', async () => {
    let online = false;
    const h = harness({ submit: () => (online ? Promise.resolve({}) : Promise.reject(new Error('offline'))) });
    h.scan(SKU_CODE);
    await h.drain();
    assert.equal(h.scanner.queueLength(), 1, 'the failed read stays queued, not lost');
    online = true;
    const res = await h.scanner.flush();
    assert.equal(res.replayed, 1);
    assert.equal(h.scanner.queueLength(), 0);
    assert.equal(h.submits.length, 2, 'the offline read was attempted, queued then replayed');
    assert.equal(h.submits[0].meta.idempotencyKey, h.submits[1].meta.idempotencyKey, 'the retry reuses the exact same event id, so the server cannot double-count it (§6.5)');
});

test('reset drops a half-entered burst', async () => {
    const h = harness();
    let t = 0;
    for (const ch of SKU_CODE) { h.scanner.press(ch, t); t += 2; }
    h.scanner.reset();
    h.scanner.press('Enter', t);
    await h.drain();
    assert.equal(h.submits.length, 0, 'a cleared buffer cannot fire on a stray Enter');
});

test('attach wires one document capture handler and detaches cleanly', async () => {
    const handlers = {};
    const doc = {
        addEventListener: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); },
        removeEventListener: (ev, fn) => { handlers[ev] = (handlers[ev] || []).filter((f) => f !== fn); }
    };
    const h = harness();
    const detach = h.scanner.attach(null, doc);
    assert.equal((handlers['keydown'] || []).length, 1, 'exactly one keydown capture — never two');
    const fire = (key, ts) => (handlers['keydown'] || []).forEach((fn) => fn({ key, timeStamp: ts }));
    let t = 0;
    for (const ch of SKU_CODE) { fire(ch, t); t += 2; }
    fire('Enter', t);
    await h.drain();
    assert.equal(h.submits.length, 1, 'a scan captured through the DOM handler reaches submit');
    detach();
    assert.equal((handlers['keydown'] || []).length, 0, 'detach removes every handler');
});
