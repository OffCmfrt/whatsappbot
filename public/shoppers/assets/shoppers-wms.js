/* OFFCOMFRT WMS — shell, navigation and shared front-end primitives (plan §14–§16).
 *
 * Phase 4A builds ONLY the skeleton every later screen hangs off:
 *   • the 7 navigation groups / 24 routes and their permission gates (§14, §17)
 *   • the hash router with deep-link + refresh restore (§14)
 *   • the one shared api() helper every view must use (§15): 15 s timeout and a
 *     single retry that reuses the SAME idempotency key, so a network blip can
 *     never double-post a write (§19)
 *   • modal (focus trap + Esc), table, toast, badge, KPI grid, visibility-aware
 *     poll, global search and the full overlay (§16.4)
 *
 * Honesty rules the plan insists on and this file enforces structurally:
 *   • only screens that are implemented, tested AND permitted appear in the
 *     sidebar; a group whose screens are all hidden is dropped, never shown empty
 *   • a direct visit to an unimplemented route shows "not available yet", never
 *     fabricated data or a fake operational screen (plan §14 / Phase 4 brief G)
 *   • the client hides what the role cannot see, but that is rendering, not
 *     security — every route still re-checks server-side through wmsCan() (§17)
 *
 * Reuses the live /permissions/matrix capability data and the existing role
 * mapping; it never introduces a second auth or role system (Phase 4 brief D).
 *
 * UMD + dependency-injected so the hub loads it as window.Wms while node --test
 * drives it against a fake DOM/fetch — the same harness the counts screen uses.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.Wms = factory();
        // Browser auto-wire: default stays the legacy Control Tower; the toggle
        // boots the WMS shell only when an operator opts in (Phase 4 F).
        if (typeof document !== 'undefined') {
            var shell = root.Wms.createWms({});
            root.WmsShell = shell;
            var wireToggle = function () {
                var btn = document.getElementById('wmsToggle');
                if (btn && !shell._toggleWired) {
                    btn.addEventListener('click', function () {
                        shell.setMode(shell.state.mode === 'wms' ? 'legacy' : 'wms');
                    });
                    shell._toggleWired = true;
                }
            };
            if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wireToggle);
            else wireToggle();
        }
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var BASE = '/api/admin/wms';
    var TIMEOUT_MS = 15000;

    // ── the navigation contract (§14): 7 groups, 24 routes, in plan order ───
    // gate: a dotted permission, 'any' (every signed-in operator), or the plan's
    // alias 'catalog.view'. implemented: a Phase 4 screen exists and is tested.
    // Screens that belong to later phases are registered here (so deep links and
    // the route table stay complete) but flagged implemented:false.
    var ROUTES = [
        { id: 'dashboard', label: 'Dashboard', group: 'Overview', gate: 'reports.view', implemented: true },
        { id: 'products', label: 'Products and SKUs', group: 'Catalogue', gate: 'catalog.view', implemented: true },
        { id: 'labels', label: 'Barcode labels', group: 'Catalogue', gate: 'labels.print', implemented: true },
        { id: 'receiving', label: 'Receiving', group: 'Warehouse', gate: 'inward.receive', implemented: false },
        { id: 'qc', label: 'Returns QC', group: 'Warehouse', gate: 'qc.decide', implemented: false },
        { id: 'locations', label: 'Locations', group: 'Warehouse', gate: 'any', implemented: false },
        { id: 'transfers', label: 'Transfers', group: 'Warehouse', gate: 'stock.transfer', implemented: false },
        { id: 'counts', label: 'Stock counts', group: 'Warehouse', gate: 'count.run', implemented: true },
        { id: 'adjustments', label: 'Adjustments', group: 'Warehouse', gate: 'adjustment.request', implemented: false },
        { id: 'orders', label: 'Orders', group: 'Orders and packing', gate: 'any', implemented: true },
        { id: 'exchanges', label: 'Exchanges', group: 'Orders and packing', gate: 'any', implemented: true },
        { id: 'station', label: 'Packing station', group: 'Orders and packing', gate: 'pack.orders', implemented: false },
        { id: 'exceptions', label: 'Exceptions', group: 'Orders and packing', gate: 'pack.supervise', implemented: false },
        { id: 'videos', label: 'Packing videos', group: 'Orders and packing', gate: 'video.view', implemented: false },
        { id: 'forecast', label: 'Forecast and reorder', group: 'Planning', gate: 'forecast.edit', implemented: true },
        { id: 'purchase-orders', label: 'Purchase orders', group: 'Planning', gate: 'po.edit', implemented: false },
        { id: 'manufacturers', label: 'Manufacturers', group: 'Planning', gate: 'po.edit', implemented: false },
        { id: 'demand-events', label: 'Demand events', group: 'Planning', gate: 'forecast.edit', implemented: false },
        { id: 'reports', label: 'Reports', group: 'Insight', gate: 'reports.view', implemented: true },
        { id: 'performance', label: 'Packer performance', group: 'Insight', gate: 'reports.view', implemented: false },
        { id: 'audit', label: 'Audit log', group: 'Insight', gate: 'audit.view', implemented: false },
        { id: 'users', label: 'Users and roles', group: 'Admin', gate: 'users.manage', implemented: false },
        { id: 'config', label: 'Settings', group: 'Admin', gate: 'config.edit', implemented: true },
        { id: 'integrations', label: 'Integrations', group: 'Admin', gate: 'config.edit', implemented: false }
    ];

    // Group display order is fixed by the plan; never sorted alphabetically.
    var GROUP_ORDER = ['Overview', 'Catalogue', 'Warehouse', 'Orders and packing', 'Planning', 'Insight', 'Admin'];

    var ROUTE_BY_ID = {};
    ROUTES.forEach(function (r) { ROUTE_BY_ID[r.id] = r; });

    // ── pure permission logic (no DOM) ─────────────────────────────────────
    // caps = the flat array of dotted permissions the operator's role holds.
    // 'catalog.view' is NOT a real capability in the matrix: §14 makes it the
    // alias "holds any of catalog.edit, reports.view, labels.print" so a Receiver
    // can still look a SKU up. Everything else is a direct capability check.
    function can(caps, gate) {
        caps = caps || [];
        if (gate === 'any') return true;
        if (gate === 'catalog.view') {
            return caps.indexOf('catalog.view') !== -1
                || caps.indexOf('catalog.edit') !== -1
                || caps.indexOf('reports.view') !== -1
                || caps.indexOf('labels.print') !== -1;
        }
        return caps.indexOf(gate) !== -1;
    }

    function isPermitted(caps, route) { return can(caps, route.gate); }

    // A route reaches the sidebar only when it is BOTH permitted and implemented.
    function isShown(caps, route) { return route.implemented && isPermitted(caps, route); }

    // Sidebar model: groups in plan order, dropping any whose screens are all
    // hidden, so the operator never sees an empty heading (§14).
    function sidebarGroups(caps) {
        var out = [];
        GROUP_ORDER.forEach(function (groupName) {
            var routes = ROUTES.filter(function (r) {
                return r.group === groupName && isShown(caps, r);
            });
            if (routes.length) out.push({ group: groupName, routes: routes });
        });
        return out;
    }

    // The first sidebar-eligible route is where a bare visit lands. Falls back to
    // the first implemented route the role can open; a role with nothing sees [].
    function defaultRouteId(caps) {
        var groups = sidebarGroups(caps);
        for (var i = 0; i < groups.length; i += 1) {
            if (groups[i].routes.length) return groups[i].routes[0].id;
        }
        return null;
    }

    function parseHash(hash) {
        if (typeof hash !== 'string') return null;
        var m = hash.replace(/^[#\/]+/, '').split(/[?#]/)[0].trim();
        return m && ROUTE_BY_ID[m] ? m : null;
    }

    // Derive the flat capability list from the live /permissions/matrix payload
    // (roles → matrix rows list which roles hold each permission). No new auth.
    function capsFromMatrix(matrix, role) {
        if (!Array.isArray(matrix) || !role) return [];
        return matrix.filter(function (row) {
            return row && Array.isArray(row.granted) && row.granted.indexOf(role) !== -1;
        }).map(function (row) { return row.permission; });
    }

    // ── small shared utilities ─────────────────────────────────────────────
    function uuid() {
        var c = (typeof crypto !== 'undefined') ? crypto : null;
        if (c && typeof c.randomUUID === 'function') return c.randomUUID();
        var hex = [];
        for (var i = 0; i < 16; i += 1) {
            var b = (c && c.getRandomValues) ? (c.getRandomValues(new Uint8Array(1))[0] & 0xff) : Math.floor(Math.random() * 256);
            if (i === 6) b = (b & 0x0f) | 0x40;
            if (i === 8) b = (b & 0x3f) | 0x80;
            hex.push((b < 16 ? '0' : '') + b.toString(16));
        }
        var s = hex.join('');
        return s.slice(0, 8) + '-' + s.slice(8, 12) + '-' + s.slice(12, 16) + '-' + s.slice(16, 20) + '-' + s.slice(20);
    }

    // Every interpolated operator string is escaped at render (§16.4).
    function esc(v) {
        if (v === null || v === undefined) return '';
        return String(v)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function fmtDate(d) {
        var dt = d instanceof Date ? d : new Date(d);
        if (isNaN(dt.getTime())) return '—';
        return dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
    }
    function fmtMoney(n) {
        var num = Number(n) || 0;
        return '₹' + num.toLocaleString('en-IN', { maximumFractionDigits: 0 });
    }
    function fmtQty(n) {
        if (n === null || n === undefined) return '—';
        var num = Number(n);
        if (!isFinite(num)) return '—';
        return num.toLocaleString('en-IN');
    }
    function fmtAgo(d) {
        var dt = d instanceof Date ? d : new Date(d);
        if (isNaN(dt.getTime())) return '—';
        var s = Math.round((Date.now() - dt.getTime()) / 1000);
        if (s < 60) return s + 's ago';
        if (s < 3600) return Math.round(s / 60) + 'm ago';
        if (s < 86400) return Math.round(s / 3600) + 'h ago';
        return Math.round(s / 86400) + 'd ago';
    }

    // ── factory: bind the shell to an environment (browser globals or fakes) ─
    function createWms(env) {
        env = env || {};
        var doc = env.document || (typeof document !== 'undefined' ? document : null);
        var win = env.window || (typeof window !== 'undefined' ? window : {});
        var fetchImpl = env.fetch || (typeof fetch === 'function' ? fetch : null);
        var storage = env.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
        var location = env.location || (typeof location !== 'undefined' ? location : { hash: '' });

        var state = { caps: [], role: null, status: null, routeId: null, booted: false, badges: {} };

        function getToken() { return storage ? (storage.getItem('authToken') || '') : ''; }

        // ── the single shared api() (§15/§19) ──────────────────────────────
        // 15 s timeout; on a transient failure exactly ONE retry reuses the same
        // idempotency key so a write cannot be applied twice. Non-retryable on 4xx.
        function api(path, opts) {
            opts = opts || {};
            var method = (opts.method || 'GET').toUpperCase();
            var key = opts.idempotencyKey || (method !== 'GET' ? uuid() : null);
            var url = (opts.base || BASE) + path;

            function attempt() {
                var headers = { 'Content-Type': 'application/json' };
                var tok = getToken();
                if (tok) headers['Authorization'] = 'Bearer ' + tok;
                if (method !== 'GET' && key) headers['Idempotency-Key'] = key;
                var init = { method: method, headers: headers };
                if (opts.body !== undefined && method !== 'GET') init.body = JSON.stringify(opts.body);

                var controller = (env.AbortController || (typeof AbortController !== 'undefined' ? AbortController : null));
                var timer = null;
                if (controller) {
                    var ac = new controller();
                    init.signal = ac.signal;
                    timer = setTimeout(function () { ac.abort(); }, opts.timeout || TIMEOUT_MS);
                }
                return fetchImpl(url, init).then(function (resp) {
                    if (timer) clearTimeout(timer);
                    return resp;
                }, function (err) {
                    if (timer) clearTimeout(timer);
                    throw err;
                });
            }

            function handle(resp) {
                return resp.json().catch(function () { return {}; }).then(function (data) {
                    if (!resp.ok || data.success === false) {
                        throw makeApiError(resp.status, data);
                    }
                    return data;
                });
            }

            if (!fetchImpl) return Promise.reject(new Error('WMS api: no fetch implementation'));

            return attempt().then(handle, function (netErr) {
                // one retry, same key, on network error / timeout only
                return attempt().then(handle, function (secondErr) {
                    throw isTransient(secondErr) || secondErr === netErr ? netErr : secondErr;
                });
            });
        }

        function makeApiError(status, data) {
            var err = new Error((data && data.error) || 'WMS request failed');
            err.status = status;
            err.code = (data && data.code) || 'WMS_INTERNAL';
            err.details = data && data.details;
            return err;
        }
        function isTransient(err) {
            if (!err) return false;
            if (err.name === 'AbortError') return true;
            // a thrown API error carries a status → it was an HTTP response, not transient
            if (typeof err.status === 'number') return err.status >= 500 || err.status === 0;
            return true; // network-layer failure (fetch rejected)
        }

        // ── capability detection + boot ────────────────────────────────────
        function detectCaps() {
            return api('/permissions/matrix').then(function (data) {
                state.role = data.me ? data.me.wmsRole : null;
                state.caps = capsFromMatrix(data.matrix, state.role);
                return state.caps;
            }, function () {
                state.caps = [];
                return state.caps;
            });
        }

        // ── DOM rendering ──────────────────────────────────────────────────
        function h(tag, attrs, kids) {
            var node = doc.createElement(tag);
            if (attrs) Object.keys(attrs).forEach(function (k) {
                if (k === 'text') node.textContent = attrs[k];
                else if (k === 'html') node.innerHTML = attrs[k];
                else node.setAttribute(k, attrs[k]);
            });
            (kids || []).forEach(function (c) { node.appendChild(c); });
            return node;
        }

        function buildSidebar(caps) {
            var aside = doc.getElementById('wmsSidebar');
            if (!aside) return;
            aside.textContent = '';
            aside.appendChild(h('div', { class: 'wms-brand', text: 'Warehouse OS' }));
            var groups = sidebarGroups(caps);
            if (!groups.length) {
                aside.appendChild(h('p', { class: 'wms-nav-empty', text: 'No warehouse screens are available for your role yet.' }));
                return;
            }
            groups.forEach(function (g) {
                var sec = h('div', { class: 'wms-navgroup' });
                sec.appendChild(h('div', { class: 'wms-navgroup-title', text: g.group }));
                g.routes.forEach(function (r) {
                    var a = h('a', {
                        class: 'wms-navlink' + (state.routeId === r.id ? ' is-active' : ''),
                        href: '#/' + r.id, 'data-route': r.id
                    }, [h('span', { class: 'wms-navlink-label', text: r.label })]);
                    var badgeCount = state.badges[r.id];
                    if (badgeCount) a.appendChild(badge(badgeCount));
                    a.addEventListener('click', function (ev) { ev.preventDefault(); navigate(r.id); });
                    sec.appendChild(a);
                });
                aside.appendChild(sec);
            });
        }

        function renderUnavailable(container, route) {
            // Honesty (§14/Phase 4 G): never a fake operational screen or made-up
            // numbers — a clear statement of what this screen will be and why it is
            // not here yet.
            var title = route ? route.label : 'Screen';
            var msg = (route && route.note === 'phase2-ui-gap')
                ? 'Barcode labels: the label APIs are live, but the full three-tab screen is a Phase 2 UI closeout item and is not built yet.'
                : title + ' is scheduled for a later WMS phase. It is not available yet — no data is shown here rather than a placeholder.';
            container.textContent = '';
            container.appendChild(h('div', { class: 'ict-card wms-unavailable' }, [
                h('h3', { text: title }),
                h('p', { class: 'wms-muted', text: msg })
            ]));
        }

        function renderForbidden(container, route) {
            container.textContent = '';
            container.appendChild(h('div', { class: 'ict-card wms-unavailable' }, [
                h('h3', { text: (route && route.label) || 'Screen' }),
                h('p', { class: 'wms-muted', text: 'Your WMS role cannot open this screen. Ask an admin if you need it. (The route re-checks this server-side, not just in the menu.)' })
            ]));
        }

        function mountCounts(container) {
            // Reuse the existing Phase 3 screen + scanner module verbatim; inject the
            // shared api() so it obeys the same retry/timeout rules (Phase 4 F).
            var Counts = env.WmsCounts || (typeof window !== 'undefined' && window.WmsCounts);
            if (!Counts || typeof Counts.mount !== 'function') {
                renderUnavailable(container, ROUTE_BY_ID.counts);
                return;
            }
            Counts.mount(container, {
                api: api,
                document: doc,
                kind: 'Cycle',
                blind: true,
                canApprove: can(state.caps, 'count.approve')
            });
        }

        // Turn a snapshot tile ({value, unavailable, bad, warn, note}) into a
        // kpiGrid cell. An unavailable source reads "n/a · not yet supported",
        // never a fabricated zero (§H). Severity is by shape/word via CSS class.
        function kpiFrom(name, t) {
            if (!t || t.unavailable) {
                return { label: name + ' — not yet supported', value: 'n/a', severity: '' };
            }
            var sev = t.bad ? 'bad' : (t.warn ? 'warn' : '');
            return { label: name, value: fmtQty(t.value), severity: sev };
        }

        // §14.1 strip order, verbatim from the plan.
        var POSITION_ORDER = [
            ['uniqueSkus', 'Unique SKUs'], ['physicalUnits', 'Physical units'],
            ['sellable', 'Sellable'], ['availableToSell', 'Available to sell'],
            ['reserved', 'Reserved'], ['inPacking', 'In packing'],
            ['qcHold', 'QC hold'], ['damaged', 'Damaged'],
            ['inventoryValueAtCost', 'Inventory value at cost'], ['stockedOut', 'Stocked out'],
            ['lowStock', 'Low stock'], ['pendingInward', 'Pending inward']
        ];
        var FLOW_ORDER = [
            ['ordersAwaitingPacking', 'Orders awaiting packing'], ['packingNow', 'Packing now'],
            ['packedToday', 'Packed today'], ['wrongScansToday', 'Wrong scans today'],
            ['adjustmentsToday', 'Adjustments today'], ['adjustmentsAwaitingApproval', 'Adjustments awaiting approval'],
            ['openExceptions', 'Open exceptions'], ['shortOrders', 'Short orders']
        ];

        function openSkuDetail(skuKey) {
            return api('/skus/' + encodeURIComponent(skuKey)).then(function (d) {
                var body = h('div');
                var b = d.buckets || {};
                body.appendChild(h('p', { class: 'wms-muted', text: (d.productName || '') + ' · ' + (d.size || '') }));
                var facts = [
                    ['Physical', d.physical], ['Sellable', b.Sellable], ['Reserved', d.reserved],
                    ['Available', d.available], ['In packing', b.Packing], ['QC hold', b.QCHold],
                    ['Damaged', b.Damaged], ['Shopify (computed)', d.shopify], ['Legacy qty', d.legacyQuantity]
                ];
                body.appendChild(tbl([{ key: 'k', label: 'Figure' }, { key: 'v', label: 'Value', align: 'right', render: function (r) { return fmtQty(r.v); } }], facts.map(function (f) { return { k: f[0], v: f[1] }; }), { empty: 'No balances recorded.' }));
                if (d.locations && d.locations.length) {
                    body.appendChild(h('p', { class: 'wms-muted', text: 'By shelf' }));
                    body.appendChild(tbl([{ key: 'code', label: 'Location' }, { key: 'bucket', label: 'Bucket' }, { key: 'qty', label: 'Qty', align: 'right' }], d.locations, { empty: 'None.' }));
                }
                modal({ title: skuKey, body: body });
            }, function (err) { toast(err && err.message ? err.message : 'Could not load that SKU.', 'bad'); });
        }

        function mountDashboard(container) {
            var card = h('div', { class: 'ict-card' });
            var head = h('div', { class: 'wms-secttl' });
            head.appendChild(h('h3', { text: 'Warehouse dashboard' }));
            var stamp = h('span', { class: 'wms-muted', text: 'Loading live figures…' });
            head.appendChild(stamp);
            var posHost = h('div', { class: 'wms-strip' });
            var flowHost = h('div', { class: 'wms-strip' });
            var panelHost = h('div', { class: 'wms-panels' });
            card.appendChild(head); card.appendChild(posHost); card.appendChild(flowHost); card.appendChild(panelHost);
            container.appendChild(card);

            function load() {
                return api('/dashboard').then(function (d) {
                    posHost.textContent = ''; flowHost.textContent = ''; panelHost.textContent = '';
                    posHost.appendChild(h('div', { class: 'wms-strip-title', text: 'Position' }));
                    posHost.appendChild(kpiGrid(POSITION_ORDER.map(function (p) { return kpiFrom(p[1], d.position && d.position[p[0]]); })));
                    flowHost.appendChild(h('div', { class: 'wms-strip-title', text: 'Flow · today' }));
                    flowHost.appendChild(kpiGrid(FLOW_ORDER.map(function (p) { return kpiFrom(p[1], d.flow && d.flow[p[0]]); })));

                    var low = (d.panels && d.panels.lowAndOut) || [];
                    var lowCard = h('div', { class: 'ict-card' }, [
                        h('h4', { text: 'Low and out of stock' }),
                        tbl([
                            { key: 'skuKey', label: 'SKU' },
                            { key: 'available', label: 'Available', align: 'right', render: function (r) { return fmtQty(r.available); } },
                            { key: 'reorderLevel', label: 'Reorder at', align: 'right', render: function (r) { return fmtQty(r.reorderLevel); } }
                        ], low, { empty: 'Nothing below its reorder point.', click: function (r) { openSkuDetail(r.skuKey); } })
                    ]);
                    var lc = d.panels && d.panels.ledgerCheck;
                    var ledgerText, ledgerSev = '';
                    if (!lc || lc.available === false) { ledgerText = (lc && lc.note) || 'Reconciliation unavailable.'; }
                    else if (lc.clean) { ledgerText = 'Clean — every balance matches the movement ledger (' + fmtQty(lc.movements) + ' movements).'; }
                    else { ledgerText = lc.differences + ' mismatch(es) — see Reports → Ledger reconciliation.'; ledgerSev = 'is-bad'; }
                    var ledgerCard = h('div', { class: 'ict-card ' + ledgerSev }, [
                        h('h4', { text: 'Ledger check' }),
                        h('p', { text: ledgerText })
                    ]);
                    panelHost.appendChild(lowCard); panelHost.appendChild(ledgerCard);

                    stamp.textContent = 'Live · ' + fmtDate(d.generatedAt);
                }, function (err) {
                    stamp.textContent = 'Unavailable';
                    panelHost.textContent = '';
                    panelHost.appendChild(h('p', { class: 'wms-muted', text: (err && err.message) || 'Could not reach the warehouse data.' }));
                });
            }
            load();
            state._poll = poll(load, 30000, { whenVisible: true });
        }

        function mountProducts(container) {
            var card = h('div', { class: 'ict-card' });
            var bar = h('div', { class: 'wms-toolbar' });
            var input = h('input', { type: 'search', class: 'ict-input', placeholder: 'Search SKU or product…', 'aria-label': 'Search SKUs' });
            var go = h('button', { class: 'ict-btn', type: 'button', text: 'Search' });
            bar.appendChild(input); bar.appendChild(go);
            var tableHost = h('div');
            var moreHost = h('div', { class: 'wms-more' });
            card.appendChild(bar); card.appendChild(tableHost); card.appendChild(moreHost);
            container.appendChild(card);

            var cursor = null, acc = [], loading = false, term = '';
            var COLS = [
                { key: 'skuKey', label: 'SKU' },
                { key: 'productName', label: 'Product' },
                { key: 'size', label: 'Size' },
                { key: 'sellable', label: 'Sellable', align: 'right', render: function (r) { return fmtQty(r.buckets && r.buckets.Sellable); } },
                { key: 'reserved', label: 'Reserved', align: 'right', render: function (r) { return fmtQty(r.reserved); } },
                { key: 'available', label: 'Available', align: 'right', render: function (r) { return fmtQty(r.available); } },
                { key: 'packing', label: 'Packing', align: 'right', render: function (r) { return fmtQty(r.buckets && r.buckets.Packing); } },
                { key: 'qc', label: 'QC', align: 'right', render: function (r) { return fmtQty(r.buckets && r.buckets.QCHold); } },
                { key: 'damaged', label: 'Damaged', align: 'right', render: function (r) { return fmtQty(r.buckets && r.buckets.Damaged); } }
            ];
            function render() {
                tableHost.textContent = '';
                tableHost.appendChild(tbl(COLS, acc, { empty: 'No SKUs match that search.', click: function (r) { openSkuDetail(r.skuKey); } }));
            }
            function load(reset) {
                if (loading) return Promise.resolve();
                if (reset) { cursor = null; acc = []; }
                loading = true; moreHost.textContent = 'Loading…';
                var qs = '/skus?limit=50' + (term ? ('&search=' + encodeURIComponent(term)) : '') + (!reset && cursor ? ('&cursor=' + encodeURIComponent(cursor)) : '');
                return api(qs).then(function (d) {
                    acc = acc.concat(d.items || []);
                    cursor = d.nextCursor || null;
                    moreHost.textContent = '';
                    render();
                    if (cursor) {
                        var b = h('button', { class: 'ict-btn', type: 'button', text: 'Load more' });
                        b.addEventListener('click', function () { load(false); });
                        moreHost.appendChild(b);
                    }
                }, function (err) {
                    moreHost.textContent = '';
                    toast((err && err.message) || 'Could not load SKUs.', 'bad');
                }).finally(function () { loading = false; });
            }
            function runSearch() { term = (input.value || '').trim(); load(true); }
            go.addEventListener('click', runSearch);
            input.addEventListener('keydown', function (e) { if (e && e.key === 'Enter') runSearch(); });
            load(true);
        }

        // A reusable cursor-paginated list screen: a toolbar of controls, a table,
        // and a "Load more" that requests by opaque cursor (never OFFSET). Shared by
        // Orders and Exchanges so both honour the same pagination contract (§E).
        function mountCursorList(container, cfg) {
            var card = h('div', { class: 'ict-card' });
            var bar = h('div', { class: 'wms-toolbar' });
            var controls = [];
            if (cfg.search) {
                var input = h('input', { type: 'search', class: 'ict-input', placeholder: cfg.searchPlaceholder || 'Search…', 'aria-label': 'Search' });
                var go = h('button', { class: 'ict-btn', type: 'button', text: 'Search' });
                bar.appendChild(input); bar.appendChild(go); controls.push({ el: input, key: 'search' });
            }
            if (cfg.filters) {
                cfg.filters.forEach(function (f) {
                    var sel = h('select', { class: 'ict-input', 'aria-label': f.label });
                    sel.appendChild(h('option', { value: '', text: f.label + ': all' }));
                    (f.options || []).forEach(function (o) { sel.appendChild(h('option', { value: o.value, text: o.label })); });
                    bar.appendChild(sel); controls.push({ el: sel, key: f.key });
                });
            }
            var tableHost = h('div');
            var moreHost = h('div', { class: 'wms-more' });
            card.appendChild(bar); card.appendChild(tableHost); card.appendChild(moreHost);
            container.appendChild(card);

            var cursor = null, acc = [], loading = false;
            function queryState() {
                var q = 'limit=50';
                controls.forEach(function (c) {
                    var v = (c.el.value || '').trim();
                    if (v) q += '&' + c.key + '=' + encodeURIComponent(v);
                });
                return q;
            }
            function render() {
                tableHost.textContent = '';
                tableHost.appendChild(tbl(cfg.cols, acc, { empty: cfg.empty || 'Nothing to show.', click: cfg.click }));
            }
            function load(reset) {
                if (loading) return Promise.resolve();
                if (reset) { cursor = null; acc = []; }
                loading = true; moreHost.textContent = 'Loading…';
                var qs = queryState() + (!reset && cursor ? ('&cursor=' + encodeURIComponent(cursor)) : '');
                return api(cfg.path + '?' + qs).then(function (d) {
                    acc = acc.concat((cfg.map ? (d.rows || []).map(cfg.map) : (d.rows || [])));
                    cursor = d.nextCursor || null;
                    moreHost.textContent = '';
                    render();
                    if (cursor) {
                        var b = h('button', { class: 'ict-btn', type: 'button', text: 'Load more' });
                        b.addEventListener('click', function () { load(false); });
                        moreHost.appendChild(b);
                    }
                }, function (err) {
                    moreHost.textContent = '';
                    toast((err && err.message) || ('Could not load ' + cfg.path + '.'), 'bad');
                }).finally(function () { loading = false; });
            }
            var searchCtl = controls.filter(function (c) { return c.key === 'search'; })[0];
            if (searchCtl) {
                var run = function () { load(true); };
                go.addEventListener('click', run);
                searchCtl.el.addEventListener('keydown', function (e) { if (e && e.key === 'Enter') run(); });
            }
            controls.forEach(function (c) { if (c.el.tagName === 'select') c.el.addEventListener('change', function () { load(true); }); });
            load(true);
        }

        function mountOrders(container) {
            mountCursorList(container, {
                path: '/orders', empty: 'No orders match these filters.',
                search: true, searchPlaceholder: 'Order number or name…',
                filters: [{ key: 'status', label: 'Status', options: [
                    { value: 'pending', label: 'Pending' }, { value: 'confirmed', label: 'Confirmed' },
                    { value: 'cancelled', label: 'Cancelled' }
                ] }],
                cols: [
                    { key: 'orderId', label: 'Order' },
                    { key: 'name', label: 'Customer' },
                    { key: 'status', label: 'Status' },
                    { key: 'paymentMethod', label: 'Payment' },
                    { key: 'orderTotal', label: 'Total', align: 'right', render: function (r) { return r.orderTotal == null ? '—' : fmtMoney(r.orderTotal); } },
                    { key: 'createdAt', label: 'Placed', render: function (r) { return fmtDate(r.createdAt); } }
                ]
            });
        }

        function mountExchanges(container) {
            mountCursorList(container, {
                path: '/exchanges', empty: 'No exchange dispatches yet.',
                filters: [{ key: 'label', label: 'Label', options: [
                    { value: 'unchecked', label: 'Unchecked' }, { value: 'ready', label: 'Ready' }, { value: 'failed', label: 'Failed' }
                ] }],
                cols: [
                    { key: 'requestId', label: 'Request' },
                    { key: 'orderId', label: 'Order' },
                    { key: 'carrier', label: 'Carrier' },
                    { key: 'status', label: 'Status' },
                    { key: 'awb', label: 'AWB' },
                    { key: 'batch', label: 'Batch' },
                    { key: 'labelState', label: 'Label' }
                ]
            });
        }

        // ── Phase 4D: forecast / reports / settings ────────────────────────

        // CSV of exactly what is on screen (§I.10). Raw cell values, unformatted.
        function csvCell(v) {
            var s = (v === null || v === undefined) ? '' : String(v);
            return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
        }
        function buildCsv(cols, rows) {
            var head = (cols || []).map(function (c) { return csvCell(c.label || c.key); }).join(',');
            var body = (rows || []).map(function (r) {
                return (cols || []).map(function (c) { return csvCell(r[c.key]); }).join(',');
            }).join('\n');
            return body ? head + '\n' + body : head;
        }
        function downloadCsv(name, csv) {
            state._lastCsv = csv;
            if (typeof Blob === 'undefined' || !doc || !doc.createElement) return;
            try {
                var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
                var url = (typeof URL !== 'undefined' && URL.createObjectURL) ? URL.createObjectURL(blob) : '';
                var a = doc.createElement('a');
                a.setAttribute('href', url); a.setAttribute('download', name + '.csv');
                doc.body && doc.body.appendChild(a);
                if (typeof a.click === 'function') a.click();
                setTimeout(function () { a.parentNode && a.parentNode.removeChild(a); }, 0);
            } catch (e) { /* download unavailable in this context */ }
        }

        function mountForecast(container) {
            var card = h('div', { class: 'ict-card' });
            var banner = h('div');
            var tableHost = h('div');
            var moreHost = h('div', { class: 'wms-more' });
            card.appendChild(banner); card.appendChild(tableHost); card.appendChild(moreHost);
            container.appendChild(card);
            var cursor = null, acc = [], loading = false;
            // §11.1 14-column planner, condensed to the decision columns. Available/
            // Physical are real from the ledger; the planning cells read '—' until the
            // Phase 5 demand series exists (§H: never a fabricated suggestion).
            var cols = [
                { key: 'skuKey', label: 'SKU' },
                { key: 'productName', label: 'Product' },
                { key: 'available', label: 'Available', align: 'right', render: function (r) { return fmtQty(r.available); } },
                { key: 'physical', label: 'Physical', align: 'right', render: function (r) { return fmtQty(r.physical); } },
                { key: 'onOrder', label: 'On order', align: 'right', render: function (r) { return fmtQty(r.onOrder); } },
                { key: 'dailyDemand', label: 'Daily sales', align: 'right', render: function (r) { return fmtQty(r.dailyDemand); } },
                { key: 'suggested', label: 'Suggested', align: 'right', render: function (r) { return fmtQty(r.suggested); } },
                { key: 'flag', label: 'Flag', render: function (r) { return r.flag || '—'; } }
            ];
            function render() {
                tableHost.textContent = '';
                tableHost.appendChild(tbl(cols, acc, { empty: 'No SKUs in the catalogue yet.' }));
            }
            function load(reset) {
                if (loading) return Promise.resolve();
                if (reset) { cursor = null; acc = []; }
                loading = true; moreHost.textContent = 'Loading…';
                var qs = 'limit=50' + (!reset && cursor ? ('&cursor=' + encodeURIComponent(cursor)) : '');
                return api('/forecast?' + qs).then(function (d) {
                    acc = acc.concat(d.rows || []);
                    cursor = d.nextCursor || null;
                    var planning = d.planningAvailable !== false;
                    banner.textContent = '';
                    if (!planning && d.reason) banner.appendChild(h('div', { class: 'wms-note', text: 'Reorder planning pending — ' + d.reason }));
                    moreHost.textContent = '';
                    render();
                    if (cursor) {
                        var b = h('button', { class: 'ict-btn', type: 'button', text: 'Load more' });
                        b.addEventListener('click', function () { load(false); });
                        moreHost.appendChild(b);
                    }
                    state._forecast = { planning: planning, rows: acc, reason: d.reason || null };
                }, function (err) {
                    moreHost.textContent = '';
                    toast((err && err.message) || 'Could not load the forecast.', 'bad');
                }).finally(function () { loading = false; });
            }
            load(true);
        }

        function mountReports(container) {
            var card = h('div', { class: 'ict-card' });
            var picker = h('select', { class: 'ict-input', 'aria-label': 'Report' });
            var body = h('div');
            card.appendChild(h('div', { class: 'wms-toolbar' }, [h('label', { text: 'Report' }), picker]));
            card.appendChild(body);
            container.appendChild(card);

            function open(slug) {
                body.textContent = '';
                body.appendChild(h('div', { class: 'wms-empty', text: 'Building report…' }));
                api('/reports/' + encodeURIComponent(slug)).then(function (d) {
                    body.textContent = '';
                    if (d && d.available === false) {
                        // §H: an unbuilt data source reads as unavailable, not an empty table.
                        body.appendChild(h('div', { class: 'wms-unavailable' }, [
                            h('div', { class: 'wms-unavailable-title', text: 'Not yet supported' }),
                            h('p', { text: d.reason || 'This report needs data that lands in a later phase.' })
                        ]));
                        state._report = null;
                        return;
                    }
                    var cols = d.columns || [], rows = d.rows || [];
                    var csv = buildCsv(cols, rows);
                    var head = h('div', { class: 'wms-report-head' });
                    head.appendChild(h('div', { class: 'wms-report-title', text: d.name || slug }));
                    head.appendChild(h('div', { class: 'wms-report-meta', text: (d.totalRows != null ? d.totalRows : rows.length) + ' rows · generated ' + fmtDate(d.generatedAt) }));
                    var actions = h('div', { class: 'wms-report-actions' });
                    var exp = h('button', { class: 'ict-btn', type: 'button', text: 'Export CSV' });
                    exp.addEventListener('click', function () { downloadCsv(slug, csv); toast('Exported ' + rows.length + ' rows.', 'ok'); });
                    var pr = h('button', { class: 'ict-btn', type: 'button', text: 'Print' });
                    pr.addEventListener('click', function () { if (win.print) win.print(); else toast('Printing runs in the browser.', 'info'); });
                    actions.appendChild(exp); actions.appendChild(pr);
                    head.appendChild(actions);
                    body.appendChild(head);
                    body.appendChild(tbl(cols, rows, { empty: 'No rows in this range.' }));
                    state._report = { slug: slug, name: d.name || slug, columns: cols, rows: rows, csv: csv };
                }, function (err) {
                    body.textContent = '';
                    toast((err && err.message) || 'Could not build that report.', 'bad');
                });
            }
            picker.addEventListener('change', function () { open(picker.value); });
            api('/reports').then(function (d) {
                var list = d.reports || [];
                var groups = {};
                list.forEach(function (r) { (groups[r.group] = groups[r.group] || []).push(r); });
                Object.keys(groups).forEach(function (g) {
                    var og = h('optgroup', { label: g });
                    groups[g].forEach(function (r) { og.appendChild(h('option', { value: r.slug, text: r.available ? r.label : r.label + ' — later phase' })); });
                    picker.appendChild(og);
                });
                var first = list.filter(function (r) { return r.available; })[0];
                if (first) { picker.value = first.slug; open(first.slug); }
                else body.appendChild(h('div', { class: 'wms-empty', text: 'No reports are available for this installation yet.' }));
            }, function (err) {
                body.appendChild(h('div', { class: 'wms-empty', text: (err && err.message) || 'Could not load the report list.' }));
            });
        }

        // §18 operational values + the two production flags. Phase 4 is read side: the
        // configuration is DISPLAYED (live effective values), never written here, and
        // the enable flags are shown off — a Phase 4 screen cannot flip production (§H).
        function mountSettings(container) {
            var card = h('div', { class: 'ict-card' });
            var body = h('div');
            card.appendChild(h('div', { class: 'wms-section-title', text: 'Settings' }));
            card.appendChild(body);
            container.appendChild(card);
            body.appendChild(h('div', { class: 'wms-empty', text: 'Loading settings…' }));
            var VALUES = [
                ['default_buffer', 'Default Shopify buffer (units withheld per SKU)'],
                ['scan_debounce_ms', 'Duplicate-scan debounce (ms)'],
                ['idle_minutes', 'Session → idle (minutes)'],
                ['heartbeat_seconds', 'Station poll interval (seconds)'],
                ['retention_hours', 'Video retention (hours)'],
                ['lead_time_days', 'Default lead time (days)'],
                ['review_days', 'Review period (days)'],
                ['safety_z', 'Service-level z'],
                ['sigma_window_days', 'Demand window (days)']
            ];
            api('/settings').then(function (d) {
                body.textContent = '';
                var s = d.settings || {};
                var rows = VALUES.map(function (l) { return { label: l[1], key: l[0], value: s[l[0]] }; });
                body.appendChild(tbl([
                    { key: 'label', label: 'Setting' },
                    { key: 'value', label: 'Effective value', align: 'right', render: function (r) { return (r.value === undefined || r.value === null) ? '—' : String(r.value); } }
                ], rows, {}));
                body.appendChild(h('div', { class: 'wms-section-title', text: 'Production flags (read-only)' }));
                var flags = [
                    { label: 'WMS ledger enabled', value: s.wms_ledger_enabled ? 'Enabled' : 'Off' },
                    { label: 'Shadow mirror enabled', value: s.wms_mirror_enabled ? 'Enabled' : 'Off' }
                ];
                body.appendChild(tbl([{ key: 'label', label: 'Flag' }, { key: 'value', label: 'State' }], flags, {}));
                body.appendChild(h('p', { class: 'wms-note', text: 'These are the live effective values. Editing settings and managing stations is a Phase 5 write.' }));
                state._settings = s;
            }, function (err) {
                body.textContent = '';
                toast((err && err.message) || 'Could not load settings.', 'bad');
            });
        }

        // ── Barcode labels (§14 three tabs, plan §6) ───────────────────────
        // SKU labels · location labels · print log + reprint reason. Every call
        // goes through the shared api(); every print reuses the existing Phase 2
        // backend (POST /skus/:key/barcode, POST /labels/print) and records a
        // wms_label_prints row. No barcode minting logic is duplicated here and no
        // location is created (that is Phase 5 Locations management) — location
        // labels reuse an existing location's LOC- barcode only.
        function mountLabels(container) {
            var card = h('div', { class: 'ict-card' });
            var TABS = [{ id: 'sku', label: 'SKU labels' }, { id: 'location', label: 'Location labels' }, { id: 'history', label: 'Print log' }];
            var strip = h('div', { class: 'wms-tabs', role: 'tablist' });
            var panel = h('div', { class: 'wms-tabpanel' });
            var active = 'sku';
            var btns = [];
            function markActive() {
                btns.forEach(function (b) { b.btn.setAttribute('class', 'wms-tab' + (b.id === active ? ' is-active' : '')); b.btn.setAttribute('aria-selected', String(b.id === active)); });
            }
            TABS.forEach(function (t) {
                var b = h('button', { class: 'wms-tab', type: 'button', role: 'tab', text: t.label, 'data-tab': t.id });
                b.addEventListener('click', function () { active = t.id; markActive(); renderPanel(); });
                strip.appendChild(b); btns.push({ btn: b, id: t.id });
            });
            card.appendChild(strip);
            card.appendChild(panel);
            container.appendChild(card);

            function renderPanel() {
                panel.textContent = '';
                if (active === 'sku') return loadSkuTab();
                if (active === 'location') return loadLocationTab();
                return loadHistoryTab();
            }

            function field(labelText, input) {
                var wrap = h('div', { class: 'wms-field' });
                wrap.appendChild(h('label', { text: labelText }));
                wrap.appendChild(input);
                return wrap;
            }

            // ── tab 1: SKU labels ──
            function openSkuLabelModal(skuKey) {
                api('/skus/' + encodeURIComponent(skuKey) + '/barcode').then(function (d) {
                    var body = h('div');
                    body.appendChild(h('p', { class: 'wms-muted', text: d.active ? ('Active label: ' + d.active.value) : 'No active label yet — printing mints the next OFC code.' }));
                    if (d.history && d.history.length) body.appendChild(tbl([{ key: 'value', label: 'Barcode' }, { key: 'status', label: 'Status' }], d.history, { empty: 'None.' }));
                    var copies = h('input', { type: 'number', class: 'ict-input', value: '1', 'aria-label': 'Copies' });
                    var reason = h('input', { type: 'text', class: 'ict-input', placeholder: 'Reason (optional)', 'aria-label': 'Print reason' });
                    body.appendChild(field('Copies', copies));
                    body.appendChild(field('Reason', reason));
                    modal({ title: 'Print SKU label', body: body, submit: function () {
                        return api('/skus/' + encodeURIComponent(skuKey) + '/barcode', { method: 'POST', body: { copies: Number(copies.value) || 1, reason: (reason.value || '').trim() || null } }).then(function (r) {
                            state._labels = Object.assign({}, state._labels, { lastZpl: r.zpl, lastMinted: r.minted });
                            toast(r.minted ? 'New label minted and sent to the printer.' : 'Label sent to the printer.');
                        });
                    } });
                }, function (err) { toast((err && err.message) || 'Could not load that label.', 'bad'); });
            }
            function loadSkuTab() {
                var bar = h('div', { class: 'wms-toolbar' });
                var input = h('input', { type: 'search', class: 'ict-input', placeholder: 'Search SKU or product…', 'aria-label': 'Search SKUs' });
                var go = h('button', { class: 'ict-btn', type: 'button', text: 'Search' });
                bar.appendChild(input); bar.appendChild(go);
                var host = h('div');
                panel.appendChild(bar); panel.appendChild(host);
                var COLS = [
                    { key: 'skuKey', label: 'SKU' }, { key: 'productName', label: 'Product' }, { key: 'size', label: 'Size' },
                    { key: 'print', label: '', render: function (r) { var b = h('button', { class: 'ict-btn', type: 'button', text: 'Print' }); b.addEventListener('click', function () { openSkuLabelModal(r.skuKey); }); return b; } }
                ];
                function load(term) {
                    host.textContent = 'Loading…';
                    return api('/skus?limit=50' + (term ? ('&search=' + encodeURIComponent(term)) : '')).then(function (d) {
                        var items = d.items || [];
                        state._labels = { tab: 'sku', skus: items };
                        host.textContent = '';
                        host.appendChild(tbl(COLS, items, { empty: 'No SKUs match that search.' }));
                    }, function (err) { host.textContent = ''; toast((err && err.message) || 'Could not load SKUs.', 'bad'); });
                }
                go.addEventListener('click', function () { load((input.value || '').trim()); });
                input.addEventListener('keydown', function (e) { if (e && e.key === 'Enter') load((input.value || '').trim()); });
                return load('');
            }

            // ── tab 2: location labels (existing locations only) ──
            function openLocationLabelModal(loc) {
                var copies = h('input', { type: 'number', class: 'ict-input', value: '1', 'aria-label': 'Copies' });
                var reason = h('input', { type: 'text', class: 'ict-input', placeholder: 'Reason (optional)', 'aria-label': 'Print reason' });
                var body = h('div', {}, [h('p', { class: 'wms-muted', text: 'Location ' + loc.code + ' · ' + loc.barcode })]);
                body.appendChild(field('Copies', copies));
                body.appendChild(field('Reason', reason));
                modal({ title: 'Print location label', body: body, submit: function () {
                    return api('/labels/print', { method: 'POST', body: { kind: 'location', code: loc.code, barcodeValue: loc.barcode, copies: Number(copies.value) || 1, reason: (reason.value || '').trim() || null } }).then(function (r) {
                        state._labels = Object.assign({}, state._labels, { lastZpl: r.zpl });
                        toast('Location label sent to the printer.');
                    });
                } });
            }
            function loadLocationTab() {
                var host = h('div'); host.textContent = 'Loading…'; panel.appendChild(host);
                var COLS = [
                    { key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'kind', label: 'Type' },
                    { key: 'barcode', label: 'Location barcode', render: function (r) { return r.barcode || 'not minted'; } },
                    { key: 'print', label: '', render: function (r) {
                        if (!r.barcode) return h('span', { class: 'wms-muted', text: '—' });
                        var b = h('button', { class: 'ict-btn', type: 'button', text: 'Print' }); b.addEventListener('click', function () { openLocationLabelModal(r); }); return b;
                    } }
                ];
                return api('/locations?withStock=false&limit=500').then(function (d) {
                    var items = d.items || [];
                    state._labels = { tab: 'location', locations: items };
                    host.textContent = '';
                    host.appendChild(tbl(COLS, items, { empty: 'No locations exist yet. Create them under Warehouse → Locations (a later phase).' }));
                }, function (err) { host.textContent = ''; toast((err && err.message) || 'Could not load locations.', 'bad'); });
            }

            // ── tab 3: print log + reprint reason ──
            function reprint(p) {
                var reason = h('input', { type: 'text', class: 'ict-input', placeholder: 'Reprint reason', 'aria-label': 'Reprint reason' });
                var body = h('div', {}, [h('p', { class: 'wms-muted', text: 'Reprint ' + (p.barcode_value || p.barcodeValue) + ' (' + (p.kind || 'sku') + ').' })]);
                body.appendChild(field('Reason', reason));
                modal({ title: 'Reprint label', body: body, submit: function () {
                    var payload = { barcodeValue: p.barcode_value || p.barcodeValue, copies: 1, reason: (reason.value || '').trim() || 'reprint' };
                    if ((p.kind || 'sku') === 'location') { payload.kind = 'location'; payload.code = p.sku_key || ''; }
                    return api('/labels/print', { method: 'POST', body: payload }).then(function (r) {
                        state._labels = Object.assign({}, state._labels, { lastZpl: r.zpl });
                        toast('Label reprinted.');
                        loadHistoryTab();
                    });
                } });
            }
            function loadHistoryTab() {
                var host = h('div'); host.textContent = 'Loading…'; panel.appendChild(host);
                var COLS = [
                    { key: 'at', label: 'When', render: function (r) { return fmtAgo(r.at); } },
                    { key: 'actor', label: 'Who' },
                    { key: 'kind', label: 'Kind' },
                    { key: 'skuKey', label: 'SKU', render: function (r) { return r.sku_key || r.skuKey || '—'; } },
                    { key: 'barcode', label: 'Barcode', render: function (r) { return r.barcode_value || r.barcodeValue || '—'; } },
                    { key: 'copies', label: 'Copies', align: 'right' },
                    { key: 'reason', label: 'Reason', render: function (r) { return r.reason || '—'; } },
                    { key: 'reprint', label: '', render: function (r) { var b = h('button', { class: 'ict-btn', type: 'button', text: 'Reprint' }); b.addEventListener('click', function () { reprint(r); }); return b; } }
                ];
                return api('/labels/prints?limit=50').then(function (d) {
                    var prints = d.prints || [];
                    state._labels = { tab: 'history', prints: prints };
                    host.textContent = '';
                    host.appendChild(tbl(COLS, prints, { empty: 'No labels have been printed yet.' }));
                }, function (err) { host.textContent = ''; toast((err && err.message) || 'Could not load the print log.', 'bad'); });
            }

            markActive();
            return renderPanel();
        }

        var SCREENS = {
            counts: mountCounts,
            dashboard: mountDashboard,
            products: mountProducts,
            labels: mountLabels,
            orders: mountOrders,
            exchanges: mountExchanges,
            forecast: mountForecast,
            reports: mountReports,
            config: mountSettings
        };

        function renderRoute(id) {
            var container = doc.getElementById('wmsMain');
            if (!container) return;
            // Stop any live poll the previous screen started before re-rendering,
            // so navigating away cannot leave a timer refreshing detached DOM.
            if (state._poll && state._poll.stop) state._poll.stop();
            state._poll = null;
            var route = ROUTE_BY_ID[id];
            state.routeId = id;
            if (!route) { renderUnavailable(container, null); return; }
            if (!isPermitted(state.caps, route)) { renderForbidden(container, route); return; }
            if (!route.implemented || !SCREENS[id]) { renderUnavailable(container, route); return; }
            container.textContent = '';
            SCREENS[id](container);
        }

        function navigate(id) {
            if (location && ('hash' in location)) {
                var next = '#/' + id;
                if (location.hash !== next) { location.hash = next; }
            }
            buildSidebar(state.caps);
            renderRoute(id);
        }

        function onHashChange() {
            var id = parseHash(location.hash);
            if (!id) { id = defaultRouteId(state.caps); }
            if (id) { state.routeId = id; buildSidebar(state.caps); renderRoute(id); }
        }

        function boot(opts) {
            opts = opts || {};
            if (!doc) return Promise.resolve(state);
            return detectCaps().then(function () {
                state.booted = true;
                bindLegacyToggle();
                if (location && location.addEventListener) location.addEventListener('hashchange', onHashChange);
                var initial = opts.route || parseHash(location && location.hash) || defaultRouteId(state.caps);
                if (initial) navigate(initial);
                else buildSidebar(state.caps);
                return state;
            });
        }

        // ── legacy coexistence (Phase 4 brief F) ───────────────────────────
        // The eight Inventory Control tabs stay mounted and reachable through a
        // clearly labelled toggle. We never touch their DOM ids or handlers; we
        // only show/hide containers.
        var LEGACY_IDS = ['ictTabs', 'ictMain', 'ictStatusLine', 'ictFooter'];
        function setMode(mode) {
            var app = doc.getElementById('wmsApp');
            var legacy = LEGACY_IDS.map(function (i) { return doc.getElementById(i); }).filter(Boolean);
            var btn = doc.getElementById('wmsToggle');
            var wmsOn = mode === 'wms';
            if (app) app.hidden = !wmsOn;
            legacy.forEach(function (el) { el.style.display = wmsOn ? 'none' : ''; });
            if (btn) {
                btn.textContent = wmsOn ? 'Legacy Control Tower' : 'Warehouse (WMS)';
                btn.setAttribute('data-mode', wmsOn ? 'wms' : 'legacy');
            }
            state.mode = mode;
            if (wmsOn && !state.booted) boot();
            if (wmsOn && !state.routeId) onHashChange();
        }
        function bindLegacyToggle() {
            if (doc.getElementById('wmsToggle') && state._toggleBound) return;
            var btn = doc.getElementById('wmsToggle');
            if (btn && !state._toggleBound) {
                btn.addEventListener('click', function () {
                    setMode(state.mode === 'wms' ? 'legacy' : 'wms');
                });
                state._toggleBound = true;
            }
        }

        // ── shared primitives (§16.4) ──────────────────────────────────────
        function toast(msg, kind) {
            if (!doc) return null;
            var host = doc.getElementById('wmsToastHost') || (function () {
                var host = h('div', { id: 'wmsToastHost', class: 'wms-toasts', 'aria-live': 'polite' });
                doc.body && doc.body.appendChild(host);
                return host;
            })();
            var el = h('div', { class: 'wms-toast is-' + (kind || 'info'), text: msg });
            host.appendChild(el);
            var ttl = kind === 'bad' ? 6000 : 3200;
            setTimeout(function () { el.parentNode && el.parentNode.removeChild(el); }, ttl);
            return el;
        }

        function badge(count) {
            var n = Number(count) || 0;
            return h('span', { class: 'wms-badge', 'data-count': String(n), text: String(n) });
        }

        function tbl(cols, rows, options) {
            options = options || {};
            var wrap = h('div', { class: 'ict-tablewrap' });
            if ((!rows || !rows.length)) {
                wrap.appendChild(h('div', { class: 'wms-empty', text: options.empty || 'Nothing to show yet.' }));
                return wrap;
            }
            var table = h('table', { class: 'wms-table' });
            var thead = h('thead');
            var hrow = h('tr');
            cols.forEach(function (c) { hrow.appendChild(h('th', { text: c.label || c.key, class: (c.align === 'right' ? 'is-right' : '') })); });
            thead.appendChild(hrow);
            table.appendChild(thead);
            var tbody = h('tbody');
            rows.forEach(function (row) {
                var tr = h('tr');
                cols.forEach(function (c) {
                    var val = typeof c.render === 'function' ? c.render(row) : row[c.key];
                    var td = h('td', { class: (c.align === 'right' ? 'is-right' : '') });
                    if (val instanceof Object && val && val.nodeType) td.appendChild(val);
                    else td.textContent = (val === null || val === undefined) ? '—' : String(val);
                    tr.appendChild(td);
                });
                if (options.click) tr.addEventListener('click', function () { options.click(row); });
                tbody.appendChild(tr);
            });
            table.appendChild(tbody);
            wrap.appendChild(table);
            return wrap;
        }

        // Native <dialog> with a focus trap, Esc to dismiss, submit disabled while
        // the request is in flight (§16.4).
        function modal(opts) {
            opts = opts || {};
            if (!doc) return null;
            var dlg = h('dialog', { class: 'ict-dialog wms-dialog' });
            var body = h('div', { class: 'wms-dialog-body' });
            if (opts.body) body.appendChild(typeof opts.body === 'string' ? h('p', { text: opts.body }) : opts.body);
            var closeBtn = h('button', { class: 'ict-btn wms-close', type: 'button', 'aria-label': 'Close', text: '×' });
            var footer = h('div', { class: 'wms-dialog-foot' });
            var submitBtn = h('button', { class: 'ict-btn' + (opts.danger ? ' danger' : ' primary'), type: 'button', text: opts.submit ? 'Confirm' : 'OK' });
            var cancelBtn = h('button', { class: 'ict-btn', type: 'button', text: 'Cancel' });
            footer.appendChild(opts.submit ? submitBtn : cancelBtn);
            footer.appendChild(cancelBtn !== submitBtn ? (opts.submit ? cancelBtn : h('span')) : h('span'));
            dlg.appendChild(h('div', { class: 'wms-dialog-head' }, [h('h3', { text: opts.title || '' }), closeBtn]));
            dlg.appendChild(body);
            if (opts.submit) dlg.appendChild(footer);
            doc.body && doc.body.appendChild(dlg);

            function close() { if (dlg.close) dlg.close(); else dlg.removeAttribute('open'); dlg.parentNode && dlg.parentNode.removeChild(dlg); }
            closeBtn.addEventListener('click', close);
            cancelBtn.addEventListener('click', close);
            dlg.addEventListener('cancel', function (e) { /* Esc path */ });
            if (typeof dlg.addEventListener === 'function' && 'onkeydown' in dlg) {
                dlg.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
            }
            if (opts.submit) {
                submitBtn.addEventListener('click', function () {
                    submitBtn.disabled = true;
                    Promise.resolve(opts.submit()).then(function () { close(); }, function (err) {
                        submitBtn.disabled = false;
                        toast(err && err.message ? err.message : 'That did not work', 'bad');
                    });
                });
            }
            if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
            return { dialog: dlg, close: close };
        }

        function kpiGrid(tiles) {
            var grid = h('div', { class: 'ict-kpis' });
            (tiles || []).forEach(function (t) {
                var cell = h('div', { class: 'ict-kpi' + (t.severity ? ' is-' + t.severity : '') });
                cell.appendChild(h('div', { class: 'ict-kpi-value', text: t.value }));
                cell.appendChild(h('div', { class: 'ict-kpi-label', text: t.label }));
                grid.appendChild(cell);
            });
            return grid;
        }

        // Visibility-aware polling: pause when the tab is hidden (§15).
        function poll(fn, ms, opts) {
            opts = opts || {};
            var stopped = false, handle = null;
            function tick() {
                if (stopped) return;
                if (opts.whenVisible && typeof doc !== 'undefined' && doc.hidden) { return; }
                Promise.resolve(fn()).finally(function () { if (!stopped) handle = setTimeout(tick, ms || 15000); });
            }
            tick();
            return { stop: function () { stopped = true; if (handle) clearTimeout(handle); } };
        }

        function globalSearch(q) {
            var term = (q || '').trim();
            if (!term) return Promise.resolve([]);
            return api('/search?q=' + encodeURIComponent(term)).then(function (d) { return d.items || d.results || []; });
        }

        return {
            BASE: BASE, TIMEOUT_MS: TIMEOUT_MS,
            ROUTES: ROUTES, ROUTE_BY_ID: ROUTE_BY_ID, GROUP_ORDER: GROUP_ORDER,
            can: can, isPermitted: isPermitted, isShown: isShown,
            sidebarGroups: sidebarGroups, defaultRouteId: defaultRouteId,
            parseHash: parseHash, capsFromMatrix: capsFromMatrix,
            esc: esc, uuid: uuid, fmtDate: fmtDate, fmtMoney: fmtMoney,
            createWms: createWms,
            api: api, boot: boot, navigate: navigate, setMode: setMode,
            buildSidebar: buildSidebar, renderRoute: renderRoute, onHashChange: onHashChange,
            h: h, toast: toast, badge: badge, tbl: tbl, modal: modal,
            kpiGrid: kpiGrid, poll: poll, globalSearch: globalSearch,
            state: state
        };
    }

    // Module-level pure helpers so unit tests exercise them without an env, plus
    // the factory for a bound instance.
    return {
        BASE: BASE, TIMEOUT_MS: TIMEOUT_MS,
        ROUTES: ROUTES, ROUTE_BY_ID: ROUTE_BY_ID, GROUP_ORDER: GROUP_ORDER,
        can: can, isPermitted: isPermitted, isShown: isShown,
        sidebarGroups: sidebarGroups, defaultRouteId: defaultRouteId,
        parseHash: parseHash, capsFromMatrix: capsFromMatrix,
        esc: esc, uuid: uuid, fmtDate: fmtDate, fmtMoney: fmtMoney,
        createWms: createWms
    };
});
