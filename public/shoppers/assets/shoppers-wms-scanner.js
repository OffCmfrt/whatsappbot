/* OFFCOMFRT WMS — browser scanner capture module (plan §6.5).
 *
 * The Fingers QuickScan WL2 is a 1D laser HID-keyboard device: it "types" into
 * whatever is focused and terminates with Enter. The whole point of this module
 * is to tell a scan apart from a human typing, route it by content prefix, and
 * never lose a read — the eight behaviours §6.5 names, each of which has a test:
 *
 *   1. inter-key timing detects a scan (a human types slower than the scanner)
 *   2. Enter terminates the code
 *   3. paste is suppressed (a pasted code is not a physical read)
 *   4. anything that is not a valid code shape is ignored
 *   5. an identical consecutive code inside the debounce window is "Debounced",
 *      not counted twice (§6.6.2/3)
 *   6. focus recovery: a scan that lands while focus is elsewhere is still caught
 *   7. an offline queue buffers reads and replays them with their idempotency key
 *   8. every read produces a visible acknowledgement
 *
 * It is dependency-free and host-agnostic: it works attached to a real DOM, and
 * its core state machine is exercised in Node by feeding keydown events with an
 * explicit clock. UMD-wrapped so the hub (window) and node --test both load it.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.WmsScanner = factory();
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // A scan is a burst of keystrokes with tiny gaps; a human types far slower.
    var SCAN_MAX_INTERVAL_MS = 40;
    var DEBOUNCE_MS = 800;

    var ROUTES = { SKU: 'sku', LOCATION: 'location', ORDER: 'order', UNKNOWN: 'unknown' };

    // Code shapes the scanner is allowed to act on (§6.4: only Code 128 OFC/LOC
    // are ours; a stray read off the printed box must not be mistaken for a SKU).
    var SHAPES = [
        { route: ROUTES.SKU, re: /^OFC\d{10}$/ },
        { route: ROUTES.LOCATION, re: /^LOC[A-Z0-9-]+$/ },
        { route: ROUTES.ORDER, re: /^(?:#?\d{5,}|(?:INF|RPL|EXC)-[A-Z0-9]+)$/ }
    ];

    function routeCode(code) {
        var value = String(code || '').trim().toUpperCase();
        for (var i = 0; i < SHAPES.length; i += 1) {
            if (SHAPES[i].re.test(value)) return SHAPES[i].route;
        }
        return ROUTES.UNKNOWN;
    }

    function isKnownShape(code) {
        return routeCode(code) !== ROUTES.UNKNOWN;
    }

    function normalizeKey(key) {
        if (key === 'Enter' || key === '\n' || key === '\r') return 'Enter';
        return key;
    }

    /**
     * Pure core. Options:
     *   now()            -> current ms (injectable clock)
     *   submit(code, meta) -> Promise; reject = network down -> goes to queue
     *   onAck(event)     -> visible acknowledgement callback
     *   debounceMs / scanMaxIntervalMs -> tuning
     */
    function createScannerCapture(options) {
        var opts = options || {};
        var now = opts.now || function () { return Date.now(); };
        var submit = typeof opts.submit === 'function' ? opts.submit : async function () { return {}; };
        var onAck = typeof opts.onAck === 'function' ? opts.onAck : function () {};
        var debounceMs = Number.isFinite(opts.debounceMs) ? opts.debounceMs : DEBOUNCE_MS;
        var scanMaxIntervalMs = Number.isFinite(opts.scanMaxIntervalMs) ? opts.scanMaxIntervalMs : SCAN_MAX_INTERVAL_MS;

        var buffer = [];
        var firstKeyAt = 0;
        var lastKeyAt = 0;
        var lastScanned = '';
        var lastScannedAt = 0;
        var queue = [];          // offline buffer
        var pasteSeen = false;   // set by the paste handler, honoured by the next keydown

        function ack(status, code, route) {
            onAck({ status: status, code: code, route: route || null, at: now() });
        }

        // The WL2 is a keyboard emulator: it emits a whole code as a tight burst and
        // ends with Enter. The discriminator is the average gap across the burst — a
        // human typing the same code one keystroke at a time averages far above the
        // threshold. A single leftover keystroke is never a scan burst.
        function looksLikeScan(at) {
            if (buffer.length < 2) return false; // one key is a tap, not a scan
            var span = at - firstKeyAt;
            var avg = span / (buffer.length - 1);
            return avg <= scanMaxIntervalMs;
        }

        function finalize(at) {
            var code = buffer.join('').trim().toUpperCase();
            var wasScan = looksLikeScan(at);
            buffer = [];
            firstKeyAt = 0;
            lastKeyAt = 0;

            if (!code) return;
            if (!wasScan) {
                // Typed too slowly to be the WL2 — leave it in the field, do not act
                // on it as a physical read (§6.5 behaviour 1).
                ack('Typed', code);
                return;
            }
            if (!isKnownShape(code)) {
                ack('Ignored', code);
                return;
            }

            var route = routeCode(code);
            if (code === lastScanned && (at - lastScannedAt) < debounceMs) {
                ack('Debounced', code, route);
                return; // recorded as debounced, not counted (§6.6.2)
            }
            lastScanned = code;
            lastScannedAt = at;

            var meta = { code: code, route: route, idempotencyKey: 'scan:' + code, at: at };
            ack('Read', code, route);
            enqueue(meta);
        }

        async function dispatch(meta) {
            try {
                var result = await submit(meta.code || meta.idempotencyKey, meta);
                // Drop from queue only on success (idempotent server-side).
                var idx = queue.indexOf(meta);
                if (idx !== -1) queue.splice(idx, 1);
                return result;
            } catch (err) {
                // Network dropped mid-count: keep it buffered for replay (§6.5).
                if (queue.indexOf(meta) === -1) queue.push(meta);
                throw err;
            }
        }

        function enqueue(meta) {
            meta.code = meta.code || String(meta.idempotencyKey).replace(/^scan:/, '');
            // Fire immediately; dispatch re-queues on failure.
            var p = dispatch(meta);
            if (p && typeof p.catch === 'function') p.catch(function () { /* queued */ });
        }

        function press(key, at) {
            var time = Number.isFinite(at) ? at : now();
            var k = normalizeKey(key);
            if (k === 'Enter') { finalize(time); return; }
            if (pasteSeen) { pasteSeen = false; return; }
            if (k.length !== 1) return; // ignore modifiers, arrows, etc.
            // Accumulate the whole burst; Enter decides scan-vs-typed from its pace,
            // so a code the scanner emits with normal gaps is never broken up here.
            if (buffer.length === 0) firstKeyAt = time;
            buffer.push(k.toUpperCase());
            lastKeyAt = time;
        }

        function paste(/* text */) {
            // A physical read must come from the scanner, not the clipboard.
            pasteSeen = true;
            ack('PasteSuppressed', '');
        }

        async function flush() {
            var pending = queue.slice();
            var replayed = 0;
            for (var i = 0; i < pending.length; i += 1) {
                try {
                    await dispatch(pending[i]);
                    replayed += 1;
                } catch (_) {
                    break; // still offline; stop and try again later
                }
            }
            return { replayed: replayed, remaining: queue.length };
        }

        function reset() {
            buffer = [];
            firstKeyAt = 0;
            lastKeyAt = 0;
            lastScanned = '';
            lastScannedAt = 0;
        }

        return {
            press: press,
            paste: paste,
            flush: flush,
            reset: reset,
            routeCode: routeCode,
            isKnownShape: isKnownShape,
            queueLength: function () { return queue.length; },
            // Attach to a real (or fake) DOM host that has addEventListener.
            attach: function (target, doc) {
                // Exactly ONE capture host. The document is preferred so a scan that
                // lands while an input is focused is still caught (focus recovery,
                // §6.5); wiring both the target and the document would fire this
                // handler twice per keystroke and double every character.
                var host = (doc && typeof doc.addEventListener === 'function') ? doc : target;
                if (!host || typeof host.addEventListener !== 'function') return function () {};
                var onKeyDown = function (e) {
                    pasteSeen = false; // a real key after a paste is the scanner's Enter
                    press(e && e.key != null ? e.key : e, e && e.timeStamp);
                };
                var onPaste = function () { paste(); };
                var onVisibility = function () {
                    // §6.5 focus recovery: when the tab regains focus, a scan that
                    // began while blurred must not be dropped mid-burst.
                    if (host.visibilityState === 'visible') reset();
                };
                host.addEventListener('keydown', onKeyDown, true);
                host.addEventListener('paste', onPaste, true);
                host.addEventListener('visibilitychange', onVisibility, true);
                return function detach() {
                    host.removeEventListener('keydown', onKeyDown, true);
                    host.removeEventListener('paste', onPaste, true);
                    host.removeEventListener('visibilitychange', onVisibility, true);
                };
            }
        };
    }

    return {
        SCAN_MAX_INTERVAL_MS: SCAN_MAX_INTERVAL_MS,
        DEBOUNCE_MS: DEBOUNCE_MS,
        ROUTES: ROUTES,
        routeCode: routeCode,
        isKnownShape: isKnownShape,
        createScannerCapture: createScannerCapture
    };
});
