/* OFFCOMFRT WMS — Stock Counting screen (plan §7, the §6.5 scanner's first host).
 *
 * One screen, two fields, strictly ordered (§7.2): scan the shelf (LOC) before any
 * unit (OFC) can be counted. The reusable capture module (shoppers-wms-scanner.js)
 * decides scanner-vs-typing, routes by prefix, debounces and buffers offline; this
 * file only binds those reads to the counts API and renders the result table with
 * the plan's honesty rules:
 *   - blind mode hides System/Difference until the count leaves Open (§7.3)
 *   - ghost rows surface a counted shelf's uncounted SKUs as "0 (not found)"
 *   - recount sits beside counted and never rewrites the counter's work (§7.3)
 *   - a GoLive count can only be approved by a second person (§7.1)
 *
 * Pure helpers are exported so they are unit-tested without a DOM; mount() drives
 * a real (or fake) element. UMD so the hub and node --test both load it.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory(require('./shoppers-wms-scanner.js'));
    } else {
        root.WmsCounts = factory(root.WmsScanner);
    }
})(typeof self !== 'undefined' ? self : this, function (Scanner) {
    'use strict';

    // ── pure, testable logic ───────────────────────────────────────────────

    /** The number that decides anything (§7.3): recount when present, else counted. */
    function finalQty(line) {
        return line.recount != null ? line.recount : line.counted;
    }

    /**
     * System/Difference are suppressed while an Open, blind count is in progress
     * (§7.3). Once submitted (or when blind is off) they are revealed.
     */
    function revealsExpected(session) {
        return !session || session.state !== 'Open' || session.blind === false;
    }

    /**
     * Build the table rows: real lines plus ghost rows for Cycle counts. A ghost
     * is a SKU with a positive Sellable balance at a counted shelf that never
     * appeared — an omission made visible instead of silent (§7.3).
     */
    function buildRows(session, lines, ghosts) {
        var reveal = revealsExpected(session);
        var rows = (lines || []).map(function (line) {
            var row = {
                skuKey: line.skuKey,
                locationId: line.locationId,
                counted: line.counted,
                recount: line.recount == null ? null : line.recount,
                final: finalQty(line),
                ghost: false,
                missing: false
            };
            if (reveal) {
                row.expected = line.expected == null ? 0 : line.expected;
                row.difference = row.final - row.expected;
            }
            return row;
        });
        if (reveal && session && session.kind === 'Cycle') {
            (ghosts || []).forEach(function (g) {
                rows.push({
                    skuKey: g.skuKey, locationId: g.locationId,
                    counted: 0, recount: null, final: 0,
                    expected: g.expected, difference: -g.expected,
                    ghost: true, missing: true
                });
            });
        }
        return rows;
    }

    /**
     * Decide what a routed scanner read means for the count, given the two-panel
     * rule: nothing counts before a shelf is set (§7.2). Returns the API call to
     * make, or a refusal the UI shows as the acknowledgement banner.
     */
    function planScanRead(route, code, hasShelf) {
        if (route === Scanner.ROUTES.LOCATION) {
            return { kind: 'shelf', code: code };
        }
        if (route === Scanner.ROUTES.SKU) {
            if (!hasShelf) return { kind: 'refused', reason: 'Scan a shelf before scanning products.' };
            return { kind: 'unit', code: code };
        }
        return { kind: 'ignored' };
    }

    // ── the screen ─────────────────────────────────────────────────────────

    function mount(container, deps) {
        var api = deps.api;               // api(path, {method, body}) -> Promise
        var document = deps.document;
        var state = { session: null, hasShelf: false, canApprove: !!deps.canApprove };

        function el(tag, attrs, kids) {
            var node = document.createElement(tag);
            if (attrs) Object.keys(attrs).forEach(function (k) {
                if (k === 'text') node.textContent = attrs[k];
                else node.setAttribute(k, attrs[k]);
            });
            (kids || []).forEach(function (c) { node.appendChild(c); });
            return node;
        }

        function refresh() {
            return api('/counts/' + state.session.id).then(function (data) {
                state.session = data.session;
                render(data);
            });
        }

        function banner(text, kind) {
            var b = container.querySelector('[data-role="ack"]');
            if (b) { b.textContent = text; b.setAttribute('data-kind', kind || 'info'); }
        }

        function render(data) {
            var body = container.querySelector('[data-role="lines"]');
            if (!body) return;
            body.textContent = '';
            var rows = buildRows(data.session, data.lines, data.ghosts);
            var reveal = revealsExpected(data.session);
            rows.forEach(function (r) {
                var cells = [r.skuKey + (r.missing ? ' (not found)' : ''), String(r.counted)];
                if (reveal) cells.push(String(r.expected), String(r.difference));
                cells.forEach(function (text) { body.appendChild(el('span', { text: text })); });
            });
        }

        var scanner = Scanner.createScannerCapture({
            submit: function (code, meta) {
                var action = planScanRead(meta.route, code, state.hasShelf);
                if (action.kind === 'shelf') {
                    return api('/counts/' + state.session.id + '/shelf', { method: 'POST', body: { code: code } })
                        .then(function (res) { state.hasShelf = true; banner('Shelf set: ' + res.location.code, 'ok'); return refresh().then(function () { return res; }); });
                }
                if (action.kind === 'unit') {
                    return api('/counts/' + state.session.id + '/scan', { method: 'POST', body: { barcode: code, idempotencyKey: meta.idempotencyKey } })
                        .then(function (res) { banner('Counted ' + res.skuKey, 'ok'); return refresh().then(function () { return res; }); });
                }
                if (action.kind === 'refused') { banner(action.reason, 'warn'); return Promise.resolve({ refused: true, reason: action.reason }); }
                return Promise.resolve({ ignored: true });
            },
            onAck: function (e) {
                if (e.status === 'Debounced') banner('Same unit within 800 ms — debounced', 'warn');
                else if (e.status === 'Ignored') banner('Not an OFFCOMFRT code', 'warn');
            }
        });

        var shelfInput = el('input', { 'data-role': 'shelf', placeholder: 'Scan shelf (LOC…)' });
        var unitInput = el('input', { 'data-role': 'unit', placeholder: 'Scan every unit on this shelf', disabled: 'true' });
        var lines = el('div', { 'data-role': 'lines' });
        var ack = el('div', { 'data-role': 'ack', 'data-kind': 'info' });

        container.textContent = '';
        container.appendChild(el('h3', { text: 'Stock Count — ' + (deps.kind || 'Cycle') }));
        container.appendChild(ack);
        container.appendChild(shelfInput);
        container.appendChild(unitInput);
        container.appendChild(lines);

        if (typeof container.addEventListener === 'function') {
            container.addEventListener('keydown', function (e) { scanner.press(e.key, e.timeStamp); }, true);
            container.addEventListener('paste', function () { scanner.paste(); }, true);
        }

        return api('/counts', { method: 'POST', body: { kind: deps.kind || 'Cycle', blind: deps.blind !== false, scope: deps.scope || '' } })
            .then(function (created) {
                state.session = created.session;
                banner('Count ' + created.session.no + ' open', 'ok');
                return { session: created.session, scanner: scanner, refresh: refresh, buildRows: buildRows };
            });
    }

    return {
        finalQty: finalQty,
        revealsExpected: revealsExpected,
        buildRows: buildRows,
        planScanRead: planScanRead,
        mount: mount
    };
});
