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
                // §2 Refresh: a reload of a WMS deep link returns to the Warehouse OS
                // instead of the legacy tower. Restored only when a session token
                // exists, so the shell never boots (and never calls the API) pre-login.
                try {
                    if (btn && typeof localStorage !== 'undefined'
                        && localStorage.getItem('wmsMode') === 'wms'
                        && localStorage.getItem('authToken')
                        && shell.state.mode !== 'wms') {
                        shell.setMode('wms');
                    }
                } catch (e) {}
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
    // alias 'catalog.view'. implemented: a screen exists AND is tested. Phase 6
    // completed the last six (station, exceptions, videos, performance, users,
    // integrations), so all 24 routes are now live; the flag still guards the
    // rule that a registered route never renders fabricated data (§14/G).
    var ROUTES = [
        { id: 'dashboard', label: 'Dashboard', group: 'Overview', gate: 'reports.view', implemented: true },
        { id: 'products', label: 'Products and SKUs', group: 'Catalogue', gate: 'catalog.view', implemented: true },
        { id: 'labels', label: 'Barcode labels', group: 'Catalogue', gate: 'labels.print', implemented: true },
        { id: 'receiving', label: 'Receiving', group: 'Warehouse', gate: 'inward.receive', implemented: true },
        { id: 'qc', label: 'Returns QC', group: 'Warehouse', gate: 'qc.decide', implemented: true },
        { id: 'locations', label: 'Locations', group: 'Warehouse', gate: 'any', implemented: true },
        { id: 'transfers', label: 'Transfers', group: 'Warehouse', gate: 'stock.transfer', implemented: true },
        { id: 'counts', label: 'Stock counts', group: 'Warehouse', gate: 'count.run', implemented: true },
        { id: 'adjustments', label: 'Adjustments', group: 'Warehouse', gate: 'adjustment.request', implemented: true },
        { id: 'orders', label: 'Orders', group: 'Orders and packing', gate: 'any', implemented: true },
        { id: 'exchanges', label: 'Exchanges', group: 'Orders and packing', gate: 'any', implemented: true },
        { id: 'station', label: 'Packing station', group: 'Orders and packing', gate: 'pack.orders', implemented: true },
        { id: 'exceptions', label: 'Exceptions', group: 'Orders and packing', gate: 'pack.supervise', implemented: true },
        { id: 'videos', label: 'Packing videos', group: 'Orders and packing', gate: 'video.view', implemented: true },
        { id: 'forecast', label: 'Forecast and reorder', group: 'Planning', gate: 'forecast.edit', implemented: true },
        { id: 'purchase-orders', label: 'Purchase orders', group: 'Planning', gate: 'po.edit', implemented: true },
        { id: 'manufacturers', label: 'Manufacturers', group: 'Planning', gate: 'po.edit', implemented: true },
        { id: 'demand-events', label: 'Demand events', group: 'Planning', gate: 'forecast.edit', implemented: true },
        { id: 'reports', label: 'Reports', group: 'Insight', gate: 'reports.view', implemented: true },
        { id: 'performance', label: 'Packer performance', group: 'Insight', gate: 'reports.view', implemented: true },
        { id: 'audit', label: 'Audit log', group: 'Insight', gate: 'audit.view', implemented: true },
        { id: 'users', label: 'Users and roles', group: 'Admin', gate: 'users.manage', implemented: true },
        { id: 'config', label: 'Settings', group: 'Admin', gate: 'config.edit', implemented: true },
        { id: 'integrations', label: 'Integrations', group: 'Admin', gate: 'config.edit', implemented: true }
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

    // The query half of a '#/route?k=v&k2=v2' hash. parseHash keeps only the
    // route id (so sidebar highlighting never breaks); this supplies the
    // dashboard drill-down filter the target screen applies on mount (§2).
    function parseHashQuery(hash) {
        if (typeof hash !== 'string') return {};
        var qi = hash.indexOf('?');
        if (qi === -1) return {};
        var out = {};
        hash.slice(qi + 1).split('&').forEach(function (pair) {
            if (!pair) return;
            var p = pair.split('=');
            try { out[decodeURIComponent(p[0])] = decodeURIComponent((p[1] || '').replace(/\+/g, ' ')); }
            catch (e) { out[p[0]] = p[1] || ''; }
        });
        return out;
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
        // A local `var location` shadows the browser global of the same name: inside
        // this initialiser `typeof location` sees the hoisted local (undefined), so the
        // old `typeof location !== 'undefined'` test fell through to a throwaway
        // `{ hash: '' }`. navigate() then wrote the hash to that dead object — in a real
        // browser the URL never changed, hashchange was never bound, and deep-link /
        // Back / Forward / Refresh were all dead (§2). Resolve the real Location via
        // `win` (which has no such self-reference); env.location still wins for tests.
        var location = env.location || (win && win.location) || { hash: '' };

        var state = { caps: [], role: null, status: null, routeId: null, routeQuery: {}, booted: false, badges: {} };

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
            aside.appendChild(h('div', { class: 'wms-brand', text: 'OFFCOMFRT Warehouse OS' }));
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
            // not here yet. Every §14 route is now implemented, so this renders only
            // for a route a role cannot reach or one that was never registered.
            var title = route ? route.label : 'Screen';
            container.textContent = '';
            container.appendChild(h('div', { class: 'ict-card wms-unavailable' }, [
                h('h3', { text: title }),
                h('p', { class: 'wms-muted', text: title + ' is not available yet on this build — no data is shown here rather than a placeholder.' })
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
        function kpiFrom(name, t, key) {
            var link = key ? DASH_LINKS[key] : null;
            if (!t || t.unavailable) {
                return { label: name + ' — not yet supported', value: 'n/a', severity: '', unavailable: true, link: null };
            }
            var sev = t.bad ? 'bad' : (t.warn ? 'warn' : '');
            return { label: name, value: fmtQty(t.value), severity: sev, unavailable: false, link: link };
        }

        // §14.1 strip order, verbatim from the plan.
        var POSITION_ORDER = [
            ['uniqueSkus', 'Unique SKUs'], ['physicalUnits', 'Physical units'],
            ['sellable', 'Sellable'], ['availableToSell', 'Available to sell'],
            ['reserved', 'Reserved'], ['inPacking', 'In packing'],
            ['qcHold', 'QC Hold'], ['damaged', 'Damaged'],
            ['inventoryValueAtCost', 'Inventory value at cost'], ['stockedOut', 'Stocked out'],
            ['lowStock', 'Low stock'], ['pendingInward', 'Pending inward']
        ];
        var FLOW_ORDER = [
            ['ordersAwaitingPacking', 'Orders awaiting packing'], ['packingNow', 'Packing now'],
            ['packedToday', 'Packed today'], ['wrongScansToday', 'Wrong scans today'],
            ['adjustmentsToday', 'Adjustments today'], ['adjustmentsAwaitingApproval', 'Adjustments awaiting approval'],
            ['openExceptions', 'Open exceptions'], ['shortOrders', 'Short orders']
        ];

        // §2/§14.1 drill-down targets. Only routes that exist, and only the filters
        // the backend list endpoints actually honour (orders.status, adjustments.state,
        // exceptions.status, products.search). Metrics without a clean destination
        // (inventory value, packed today, short orders) are deliberately left out so a
        // click never implies a filter that does not exist (§H: no fabrication).
        var DASH_LINKS = {
            uniqueSkus: { route: 'products' },
            physicalUnits: { route: 'products' },
            sellable: { route: 'products' },
            availableToSell: { route: 'products' },
            stockedOut: { route: 'products' },
            lowStock: { route: 'products' },
            reserved: { route: 'orders' },
            inPacking: { route: 'station' },
            qcHold: { route: 'qc' },
            damaged: { route: 'qc' },
            pendingInward: { route: 'purchase-orders' },
            ordersAwaitingPacking: { route: 'orders', query: { status: 'pending' } },
            packingNow: { route: 'station' },
            wrongScansToday: { route: 'performance' },
            adjustmentsToday: { route: 'adjustments' },
            adjustmentsAwaitingApproval: { route: 'adjustments', query: { state: 'Pending' } },
            openExceptions: { route: 'exceptions' }
        };

        function openSkuDetail(skuKey) {
            return api('/skus/' + encodeURIComponent(skuKey)).then(function (d) {
                var body = h('div');
                var b = d.buckets || {};
                body.appendChild(h('p', { class: 'wms-muted', text: (d.productName || '') + ' · ' + (d.size || '') }));
                var facts = [
                    ['Physical', d.physical], ['Sellable', b.Sellable], ['Reserved', d.reserved],
                    ['Available', d.available], ['In packing', b.Packing], ['QC Hold', b.QCHold],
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
            var bucketHost = h('div', { class: 'wms-buckets' });
            var posHost = h('div', { class: 'wms-strip' });
            var flowHost = h('div', { class: 'wms-strip' });
            var panelHost = h('div', { class: 'wms-panels' });
            card.appendChild(head); card.appendChild(bucketHost); card.appendChild(posHost); card.appendChild(flowHost); card.appendChild(panelHost);
            container.appendChild(card);

            function load() {
                return api('/dashboard').then(function (d) {
                    posHost.textContent = ''; flowHost.textContent = ''; panelHost.textContent = ''; bucketHost.textContent = '';
                    // The four approved buckets, surfaced as prominent cards (§2). These
                    // are the SAME figures already in the Position strip — re-presented
                    // clearly, not new metrics. Physical/Reserved/Available beneath come
                    // from the existing aggregate tiles; nothing is recomputed here.
                    var pos = d.position || {};
                    var bucketDefs = [
                        { key: 'sellable', label: 'Sellable', t: pos.sellable, hint: 'On the shelf, ready to sell' },
                        { key: 'inPacking', label: 'Packing', t: pos.inPacking, hint: 'Committed to open pack sessions' },
                        { key: 'qcHold', label: 'QC Hold', t: pos.qcHold, hint: 'Awaiting a quality decision' },
                        { key: 'damaged', label: 'Damaged', t: pos.damaged, hint: 'Quarantined, never sold' }
                    ];
                    bucketHost.appendChild(h('div', { class: 'wms-strip-title', text: 'Stock buckets' }));
                    var bgrid = h('div', { class: 'wms-bucket-grid' });
                    bucketDefs.forEach(function (bk) {
                        var sev = bk.t && bk.t.bad ? ' is-bad' : '';
                        // §2 buckets must be clickable into the correct existing screen.
                        var link = DASH_LINKS[bk.key];
                        var nav = !!(link && bk.t && !bk.t.unavailable && isPermitted(state.caps, ROUTE_BY_ID[link.route]));
                        var cell = h('div', { class: 'wms-bucket-card' + sev + (nav ? ' is-link' : '') });
                        if (nav) { cell.setAttribute('role', 'button'); cell.setAttribute('tabindex', '0'); cell.setAttribute('data-nav', link.route); }
                        cell.appendChild(h('div', { class: 'wms-bucket-name', text: bk.label }));
                        cell.appendChild(h('div', { class: 'wms-bucket-value', text: kpiFrom(bk.label, bk.t).value }));
                        cell.appendChild(h('div', { class: 'wms-bucket-hint', text: bk.hint }));
                        if (nav) {
                            (function (target) {
                                var go = function () { navigate(target.route, target.query || null); };
                                cell.addEventListener('click', go);
                                cell.addEventListener('keydown', function (e) { if (e && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); go(); } });
                            })(link);
                        }
                        bgrid.appendChild(cell);
                    });
                    bucketHost.appendChild(bgrid);
                    bucketHost.appendChild(h('div', { class: 'wms-bucket-derived' }, [
                        h('span', { text: 'Physical ' + (kpiFrom('', pos.physicalUnits).value) }),
                        h('span', { class: 'wms-bucket-sep', text: '·' }),
                        h('span', { text: 'Available ' + (kpiFrom('', pos.availableToSell).value) }),
                        h('span', { class: 'wms-bucket-sep', text: '·' }),
                        h('span', { text: 'Reserved ' + (kpiFrom('', pos.reserved).value) })
                    ]));
                    posHost.appendChild(h('div', { class: 'wms-strip-title', text: 'Position' }));
                    posHost.appendChild(kpiGrid(POSITION_ORDER.map(function (p) { return kpiFrom(p[1], d.position && d.position[p[0]], p[0]); })));
                    flowHost.appendChild(h('div', { class: 'wms-strip-title', text: 'Flow · today' }));
                    flowHost.appendChild(kpiGrid(FLOW_ORDER.map(function (p) { return kpiFrom(p[1], d.flow && d.flow[p[0]], p[0]); })));

                    var low = (d.panels && d.panels.lowAndOut) || [];
                    var lowCard = h('div', { class: 'ict-card' }, [
                        h('h4', { text: 'Low and out of stock' }),
                        tbl([
                            { key: 'skuKey', label: 'SKU' },
                            { key: 'available', label: 'Available', align: 'right', render: function (r) { return fmtQty(r.available); } },
                            { key: 'reorderLevel', label: 'Reorder at', align: 'right', render: function (r) { return fmtQty(r.reorderLevel); } }
                        ], low, { empty: 'Nothing below its reorder point.', click: function (r) { navigate('products', { search: r.skuKey }); } })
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
                    // Third §14.1 panel. No producer assigns a "Short" order status yet,
                    // so it renders the honest unavailable note rather than an empty
                    // table pretending the feed exists (§14/§H).
                    var so = d.panels && d.panels.shortOrders;
                    var soRows = so && (so.rows || so.items);
                    var shortCard = h('div', { class: 'ict-card' }, [h('h4', { text: 'Short orders' })]);
                    if (Array.isArray(soRows)) {
                        shortCard.appendChild(tbl([
                            { key: 'orderId', label: 'Order' },
                            { key: 'name', label: 'Customer' },
                            { key: 'shortQty', label: 'Short by', align: 'right', render: function (r) { return fmtQty(r.shortQty); } }
                        ], soRows, { empty: 'No short orders.', click: function (r) { navigate('orders'); } }));
                    } else {
                        shortCard.appendChild(h('p', { class: 'wms-muted', text: (so && so.note) || 'Short orders are not tracked yet.' }));
                    }
                    panelHost.appendChild(lowCard); panelHost.appendChild(shortCard); panelHost.appendChild(ledgerCard);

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

            var cursor = null, acc = [], loading = false;
            // A dashboard drill-down can seed a search filter via the hash (§2).
            var rq = state.routeQuery || {};
            var term = (rq.search || '').trim();
            if (term) input.value = term;
            var COLS = [
                { key: 'skuKey', label: 'SKU' },
                { key: 'productName', label: 'Product' },
                { key: 'size', label: 'Size' },
                { key: 'sellable', label: 'Sellable', align: 'right', render: function (r) { return fmtQty(r.buckets && r.buckets.Sellable); } },
                { key: 'reserved', label: 'Reserved', align: 'right', render: function (r) { return fmtQty(r.reserved); } },
                { key: 'available', label: 'Available', align: 'right', render: function (r) { return fmtQty(r.available); } },
                { key: 'packing', label: 'Packing', align: 'right', render: function (r) { return fmtQty(r.buckets && r.buckets.Packing); } },
                { key: 'qc', label: 'QC Hold', align: 'right', render: function (r) { return fmtQty(r.buckets && r.buckets.QCHold); } },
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
            // Optional toolbar buttons (e.g. 'New session') appended after filters.
            (cfg.actions || []).forEach(function (a) { if (a) bar.appendChild(a); });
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
            // A dashboard drill-down carries its filter through the hash (§2); seed the
            // matching control before the first load so the listed records match the metric.
            var rq = state.routeQuery || {};
            controls.forEach(function (c) { if (rq[c.key] != null && rq[c.key] !== '') { c.el.value = rq[c.key]; } });
            load(true);
            // Expose a refresh handle so a write action can re-pull without remount.
            return { reload: function () { return load(true); } };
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
                    // Mirroring needs the ledger too; a mirror of an empty ledger is noise.
                    { label: 'Shadow mirror enabled', value: (s.wms_mirror_enabled && s.wms_ledger_enabled) ? 'Enabled' : 'Off' },
                    { label: 'Packing video required', value: s.require_video ? 'Required' : 'Optional' },
                    { label: 'Count mode (defers reservations)', value: s.count_mode ? 'On' : 'Off' },
                    { label: 'Supervisor email alongside PIN', value: s.supervisor_email_required ? 'Required' : 'Optional' }
                ];
                body.appendChild(tbl([{ key: 'label', label: 'Flag' }, { key: 'value', label: 'State' }], flags, {}));
                body.appendChild(h('p', { class: 'wms-note', text: 'Live effective values, including anything pinned by an environment variable. The two production flags are only ever turned on deliberately — this screen displays them, it does not flip them.' }));
                state._settings = s;
                mountJobsSection(body);
                mountHealthSection(body);
            }, function (err) {
                body.textContent = '';
                toast((err && err.message) || 'Could not load settings.', 'bad');
            });
        }

        // §22 jobs: what is scheduled, what it last found, and a Run button for the
        // ones a person may run by hand. video_purge has no button and the API
        // refuses it too — §10.3 forbids destroying footage on demand.
        function mountJobsSection(host) {
            host.appendChild(h('div', { class: 'wms-section-title', text: 'Scheduled jobs' }));
            var box = h('div');
            host.appendChild(box);
            box.appendChild(h('div', { class: 'wms-empty', text: 'Loading job ledger…' }));

            function load() {
                api('/jobs').then(function (d) {
                    box.textContent = '';
                    box.appendChild(tbl([
                        { key: 'title', label: 'Job', render: function (r) { return h('div', {}, [h('div', { text: r.title }), h('div', { class: 'wms-muted', text: r.cadence })]); } },
                        { key: 'lastStatus', label: 'Last run', render: function (r) { return h('div', {}, [h('div', { text: r.lastStatus }), h('div', { class: 'wms-muted', text: r.lastRunAt ? fmtAgo(r.lastRunAt) + ' · ' + r.runs + ' run(s)' : 'has not run yet' })]); } },
                        { key: 'lastDetail', label: 'What it found', render: function (r) { return h('span', { class: 'wms-muted', text: r.lastError || r.lastDetail || '—' }); } },
                        { key: 'act', label: '', align: 'right', render: function (r) { return runJobButton(r, load); } }
                    ], d.jobs || [], { empty: 'No jobs reported yet — the schedule records its first run within a few minutes of boot.' }));
                }, function (err) {
                    box.textContent = '';
                    box.appendChild(h('div', { class: 'wms-empty', text: (err && err.message) || 'Job ledger unavailable.' }));
                });
            }
            load();
        }

        function runJobButton(job, reload) {
            var btn = h('button', { class: 'ict-btn', type: 'button', text: 'Run now' });
            if (job.manuallyRunnable === false) {
                btn.disabled = true;
                btn.textContent = 'Schedule only';
                btn.title = 'Deleting footage may never be triggered by a person (§10.3).';
                return btn;
            }
            btn.addEventListener('click', function () {
                btn.disabled = true;
                btn.textContent = 'Running…';
                api('/jobs/' + encodeURIComponent(job.job) + '/run', { method: 'POST', body: {} }).then(function (res) {
                    var out = res.job || {};
                    toast(out.title + ': ' + (out.detail || out.status), out.status === 'error' ? 'bad' : 'ok');
                    reload();
                }, function (err) {
                    btn.disabled = false;
                    btn.textContent = 'Run now';
                    toast((err && err.message) || 'Job failed.', 'bad');
                });
            });
            return btn;
        }

        // §22 health payload, read from the same place /wms/health answers so the
        // hub and a curl against the endpoint can never disagree. R2 honesty first:
        // on the mock backend it says so, it never claims a real bucket verified.
        function mountHealthSection(host) {
            host.appendChild(h('div', { class: 'wms-section-title', text: 'System health' }));
            var box = h('div');
            host.appendChild(box);
            box.appendChild(h('div', { class: 'wms-empty', text: 'Checking…' }));
            api('/health').then(function (d) {
                var rows = [
                    { label: 'Database', value: d.db },
                    { label: 'Video storage (R2)', value: d.r2 + (d.storage && d.storage.backend === 'mock' ? ' — mock backend, not verified against real bytes' : '') },
                    { label: 'Settings cache', value: d.cache },
                    { label: 'Last reconcile', value: d.lastReconcile ? fmtAgo(d.lastReconcile) + ' (' + (d.reconcileStatus || '—') + ')' : 'never run' },
                    { label: 'Balance imbalances', value: String(d.imbalances) },
                    { label: 'Stalled uploads', value: String(d.failedUploads) },
                    { label: 'Idle sessions', value: String(d.idleSessions) },
                    { label: 'Overdue POs', value: String(d.overduePos) },
                    { label: 'Label reprint queue', value: String(d.labelQueue) },
                    { label: 'Overall', value: d.ok ? 'ok' : (d.failingJobs || []).length ? 'jobs failing: ' + d.failingJobs.join(', ') : 'attention' }
                ];
                box.textContent = '';
                box.appendChild(tbl([{ key: 'label', label: 'Check' }, { key: 'value', label: 'Status' }], rows, {}));
            }, function (err) {
                box.textContent = '';
                box.appendChild(h('div', { class: 'wms-empty', text: (err && err.message) || 'Health check failed.' }));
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

        // ── Phase 5 warehouse-write screens ────────────────────────────────
        // Every screen renders only real fields the API returns (§H), routes every
        // write through the shared api() (idempotency + one retry, §15/§19) and the
        // governed ledger endpoints, and shows a write control only when the role
        // holds the verb. Ledger-gated writes surface the server's 503 verbatim,
        // because production keeps the WMS flags off — the UI never fakes success.
        var LOCATION_TYPES_UI = ['Storage', 'Inward', 'Packing', 'QC', 'Damaged', 'Quarantine'];
        var RCV_STATES_UI = ['Open', 'Paused', 'Confirmed', 'Cancelled'];
        var INWARD_TYPES_UI = ['Purchase', 'Manufacturer', 'CustomerReturn', 'RTO', 'ExchangeReturn', 'Other'];
        var PO_STATES_UI = ['Draft', 'Placed', 'Confirmed', 'InProduction', 'Dispatched', 'PartiallyReceived', 'Closed', 'Cancelled'];
        var TRANSFER_BUCKETS_UI = [{ value: 'Sellable', label: 'Sellable' }, { value: 'QCHold', label: 'QC hold' }, { value: 'Damaged', label: 'Damaged' }];

        function mkField(labelText, input) {
            var wrap = h('div', { class: 'wms-field' });
            wrap.appendChild(h('label', { text: labelText }));
            wrap.appendChild(input);
            return wrap;
        }
        // A small form dialog reused by every Phase 5 write. Reads .value off each
        // control; a submit function returning a rejected promise keeps the dialog
        // open and toasts the server message (modal() already does this).
        function formModal(opts) {
            var inputs = {};
            var body = h('div');
            opts.fields.forEach(function (f) {
                var input;
                if (f.type === 'select') {
                    input = h('select', { class: 'ict-input', 'aria-label': f.label });
                    input.appendChild(h('option', { value: '', text: f.placeholder || 'Select…' }));
                    (f.options || []).forEach(function (o) { input.appendChild(h('option', { value: o.value, text: o.label })); });
                    if (f.value != null) { input.setAttribute('value', f.value); input.value = f.value; }
                } else {
                    input = h('input', { class: 'ict-input', type: f.type || 'text', 'aria-label': f.label });
                    if (f.placeholder) input.setAttribute('placeholder', f.placeholder);
                    if (f.value != null) { input.setAttribute('value', f.value); input.value = f.value; }
                }
                if (f.hint) body.appendChild(h('p', { class: 'wms-muted', text: f.hint }));
                body.appendChild(mkField(f.label, input));
                inputs[f.key] = input;
            });
            modal({ title: opts.title, body: body, danger: opts.danger, submit: function () {
                var values = {}; var missing = null;
                opts.fields.forEach(function (f) {
                    var v = (inputs[f.key].value == null ? '' : String(inputs[f.key].value).trim());
                    values[f.key] = v;
                    if (f.required && !v) missing = f.label;
                });
                if (missing) return Promise.reject(new Error(missing + ' is required.'));
                return opts.submit(values);
            } });
        }
        // Active location codes for a dropdown (reuses the read side, no new call).
        function loadActiveLocations(cb) {
            api('/locations?withStock=false').then(function (d) {
                cb((d.items || []).filter(function (l) { return l.status === 'Active'; })
                    .map(function (l) { return { value: l.code, label: l.code + (l.kind ? (' · ' + l.kind) : '') }; }));
            }, function () { cb([]); });
        }
        function btn(text, fn) { var b = h('button', { class: 'ict-btn', type: 'button', text: text }); b.addEventListener('click', fn); return b; }

        // ── Locations (§8) ──
        function mountLocations(container) {
            var canEdit = can(state.caps, 'locations.edit');
            var card = h('div', { class: 'ict-card' });
            var bar = h('div', { class: 'wms-toolbar' });
            var fStatus = h('select', { class: 'ict-input', 'aria-label': 'Status' });
            fStatus.appendChild(h('option', { value: '', text: 'Status: all' }));
            ['Active', 'Inactive'].forEach(function (s) { fStatus.appendChild(h('option', { value: s, text: s })); });
            var fKind = h('select', { class: 'ict-input', 'aria-label': 'Type' });
            fKind.appendChild(h('option', { value: '', text: 'Type: all' }));
            LOCATION_TYPES_UI.forEach(function (k) { fKind.appendChild(h('option', { value: k, text: k })); });
            bar.appendChild(fStatus); bar.appendChild(fKind);
            if (canEdit) { bar.appendChild(btn('New location', newLocation)); bar.appendChild(btn('New rack', newRack)); }
            var host = h('div');
            card.appendChild(bar); card.appendChild(host); container.appendChild(card);
            function load() {
                host.textContent = 'Loading…';
                var qs = '/locations?withStock=true' + (fStatus.value ? ('&status=' + encodeURIComponent(fStatus.value)) : '') + (fKind.value ? ('&kind=' + encodeURIComponent(fKind.value)) : '');
                api(qs).then(function (d) {
                    var items = d.items || []; state._locations = items; host.textContent = '';
                    host.appendChild(tbl([
                        { key: 'code', label: 'Code' },
                        { key: 'name', label: 'Name', render: function (r) { return r.name || '—'; } },
                        { key: 'kind', label: 'Type' },
                        { key: 'units', label: 'Units', align: 'right', render: function (r) { return fmtQty(r.units); } },
                        { key: 'barcode', label: 'Barcode', render: function (r) { return r.barcode || 'not minted'; } },
                        { key: 'status', label: 'Status' },
                        { key: 'a', label: '', render: function (r) { return locActions(r, load); } }
                    ], items, { empty: 'No locations exist yet.' }));
                }, function (err) { host.textContent = ''; toast((err && err.message) || 'Could not load locations.', 'bad'); });
            }
            function locActions(r, refresh) {
                var wrap = h('span');
                wrap.appendChild(btn('Bin', function () { openBin(r); }));
                if (r.barcode) wrap.appendChild(btn('Print', function () { printLocation(r); }));
                if (canEdit) wrap.appendChild(btn(r.status === 'Active' ? 'Deactivate' : 'Activate', function () { toggleLocation(r, refresh); }));
                return wrap;
            }
            function openBin(r) {
                api('/locations/' + encodeURIComponent(r.code) + '/stock').then(function (d) {
                    var body = h('div');
                    body.appendChild(h('p', { class: 'wms-muted', text: r.code + ' · ' + (r.kind || '') + ' · ' + fmtQty(r.units) + ' units' }));
                    body.appendChild(tbl([
                        { key: 'skuKey', label: 'SKU' }, { key: 'productName', label: 'Product' },
                        { key: 'bucket', label: 'Bucket' }, { key: 'qty', label: 'Qty', align: 'right', render: function (x) { return fmtQty(x.qty); } }
                    ], d.items || [], { empty: 'This bin holds nothing.' }));
                    modal({ title: 'Bin ' + r.code, body: body });
                }, function (err) { toast((err && err.message) || 'Could not load that bin.', 'bad'); });
            }
            function printLocation(r) {
                formModal({ title: 'Print location label', fields: [{ key: 'copies', label: 'Copies', type: 'number', value: '1' }, { key: 'reason', label: 'Reason', placeholder: 'optional' }], submit: function (v) {
                    return api('/labels/print', { method: 'POST', body: { kind: 'location', code: r.code, barcodeValue: r.barcode, copies: Number(v.copies) || 1, reason: v.reason || null } }).then(function () { toast('Location label sent to the printer.'); });
                } });
            }
            function toggleLocation(r, refresh) {
                api('/locations/' + encodeURIComponent(r.code) + '/status', { method: 'PATCH', body: { status: r.status === 'Active' ? 'Inactive' : 'Active' } }).then(function (res) {
                    toast((res.location && res.location.status) || 'Status updated.'); refresh();
                }, function (err) { toast((err && err.message) || 'Could not change that status.', 'bad'); });
            }
            function newLocation() {
                formModal({ title: 'New location', fields: [
                    { key: 'code', label: 'Code', required: true },
                    { key: 'name', label: 'Name' },
                    { key: 'kind', label: 'Type', type: 'select', options: LOCATION_TYPES_UI.map(function (k) { return { value: k, label: k }; }), value: 'Storage' },
                    { key: 'rack', label: 'Rack' }, { key: 'shelf', label: 'Shelf' }
                ], submit: function (v) {
                    return api('/locations', { method: 'POST', body: { code: v.code, name: v.name || null, kind: v.kind || 'Storage', rack: v.rack || null, shelf: v.shelf || null } }).then(function (res) {
                        toast(res.created ? ('Created ' + res.location.code) : ('Location ' + res.location.code + ' already exists.')); load();
                    });
                } });
            }
            // Bulk rack creation (plan §816): one rack number + shelf count lands
            // R0n-S01 … R0n-Snn atomically through the same POST /locations verb.
            function newRack() {
                formModal({ title: 'Bulk create rack', fields: [
                    { key: 'rack', label: 'Rack number', type: 'number', required: true, hint: '1–99' },
                    { key: 'shelfCount', label: 'Shelves', type: 'number', required: true, value: '4', hint: 'Creates R0n-S01 … Snn in one step' }
                ], submit: function (v) {
                    return api('/locations', { method: 'POST', body: { rack: Number(v.rack), shelfCount: Number(v.shelfCount) } }).then(function (res) {
                        var r = res.rack || {};
                        toast('Rack ' + (r.rack || '') + ': ' + ((r.created || []).length) + ' created, ' + ((r.skipped || []).length) + ' skipped.'); load();
                    });
                } });
            }
            fStatus.addEventListener('change', load); fKind.addEventListener('change', load);
            load();
        }

        // ── Receiving (§8.1) ──
        function mountReceiving(container) {
            var canRecv = can(state.caps, 'inward.receive');
            var ref = { reload: function () {} };
            var newBtn = btn('New session', function () {
                formModal({ title: 'Open receiving session', fields: [
                    { key: 'type', label: 'Inward type', type: 'select', required: true, options: INWARD_TYPES_UI.map(function (t) { return { value: t, label: t }; }), hint: 'A Purchase receipt names a PO; open one under Planning first. Returns are forced into QC hold.' },
                    { key: 'location', label: 'Location code' },
                    { key: 'poId', label: 'PO id (Purchase only)' },
                    { key: 'notes', label: 'Notes' }
                ], submit: function (v) {
                    return api('/receiving', { method: 'POST', body: { type: v.type, location: v.location || null, poId: v.poId ? Number(v.poId) : null, notes: v.notes || null } }).then(function () { toast('Session opened.'); ref.reload(); });
                } });
            });
            var handle = mountCursorList(container, {
                path: '/receiving', empty: 'No receiving sessions yet.',
                filters: [{ key: 'state', label: 'State', options: RCV_STATES_UI.map(function (s) { return { value: s, label: s }; }) }],
                actions: canRecv ? [newBtn] : [],
                cols: [
                    { key: 'no', label: 'Session' },
                    { key: 'type', label: 'Type' },
                    { key: 'state', label: 'State' },
                    { key: 'operator', label: 'By', render: function (r) { return r.operator || '—'; } },
                    { key: 'createdAt', label: 'Opened', render: function (r) { return fmtDate(r.createdAt); } },
                    { key: 'a', label: '', render: function (r) { return btn('Open', function () { openWorkspace(r); }); } }
                ]
            });
            if (handle && handle.reload) ref.reload = handle.reload;
            function openWorkspace(r) {
                var body = h('div');
                modal({ title: 'Receiving ' + r.no, body: body });
                function paint() {
                    return api('/receiving/' + r.id).then(function (view) {
                        body.textContent = '';
                        var s = view.session;
                        body.appendChild(h('p', { class: 'wms-muted', text: s.no + ' · ' + s.type + ' · ' + s.state + (s.excessApprovedBy ? (' · excess approved by ' + s.excessApprovedBy) : '') }));
                        var lines = view.lines || [];
                        var live = canRecv && s.state === 'Open';
                        body.appendChild(tbl([
                            { key: 'skuKey', label: 'SKU' }, { key: 'productName', label: 'Product' },
                            { key: 'expected', label: 'Exp', align: 'right' }, { key: 'received', label: 'Recd', align: 'right' },
                            { key: 'damaged', label: 'Dmg', align: 'right' }, { key: 'status', label: 'Status' },
                            { key: 'a', label: '', render: function (l) { if (!live) return '—'; return btn('Remove one', function () { api('/receiving/' + r.id + '/remove-one', { method: 'POST', body: { lineId: l.id } }).then(paint, function (e) { toast((e && e.message) || 'Removal failed.', 'bad'); }); }); } }
                        ], lines, { empty: 'Nothing scanned yet.' }));
                        if (!live) { state._receiving = view; return; }
                        var bc = h('input', { class: 'ict-input', type: 'text', placeholder: 'Scan barcode…', 'aria-label': 'Barcode' });
                        var dmk = h('input', { type: 'checkbox', 'aria-label': 'Damaged' });
                        var scanWrap = h('div', { class: 'wms-toolbar' }, [bc, h('label', {}, [dmk, h('span', { text: ' damaged' })]), btn('Scan', function () {
                            api('/receiving/' + r.id + '/scan', { method: 'POST', body: { barcode: (bc.value || '').trim(), damaged: !!dmk.checked } }).then(function (res) {
                                if (res.duplicate) toast('That scan was already recorded.');
                                else if (res.accepted === false) toast(res.result || 'Barcode not recognised.', 'bad');
                                else toast('Booked (' + res.result + ').');
                                paint();
                            }, function (e) { toast((e && e.message) || 'Scan failed.', 'bad'); });
                        })]);
                        body.appendChild(scanWrap);
                        if (can(state.caps, 'inward.approve_excess') && !s.excessApprovedBy && lines.some(function (l) { return l.status === 'Excess'; })) {
                            body.appendChild(btn('Approve excess', function () { api('/receiving/' + r.id + '/approve-excess', { method: 'POST', body: {} }).then(function () { toast('Excess approved.'); paint(); }, function (e) { toast((e && e.message) || 'Approval failed.', 'bad'); }); }));
                        }
                        body.appendChild(btn('Confirm and book', function () {
                            api('/receiving/' + r.id + '/confirm', { method: 'POST', body: {} }).then(function (res) { toast('Confirmed · ' + res.movements + ' movement(s).'); paint(); ref.reload(); }, function (e) { toast((e && e.message) || 'Confirm failed.', 'bad'); });
                        }));
                        state._receiving = view;
                    });
                }
                paint();
            }
        }

        // ── Returns QC (§8.2) ──
        function mountQc(container) {
            var canQc = can(state.caps, 'qc.decide');
            var card = h('div', { class: 'ict-card' });
            var strip = h('div', { class: 'wms-tabs', role: 'tablist' });
            var panel = h('div', { class: 'wms-tabpanel' });
            var tabs = [{ id: 'hold', label: 'QC hold' }, { id: 'damaged', label: 'Damaged' }];
            var active = 'hold'; var btns = [];
            function markActive() { btns.forEach(function (b) { b.setAttribute('class', 'wms-tab' + ((b._id === active) ? ' is-active' : '')); }); }
            tabs.forEach(function (t) { var b = h('button', { class: 'wms-tab', type: 'button', role: 'tab', text: t.label }); b._id = t.id; b.addEventListener('click', function () { active = t.id; markActive(); render(); }); strip.appendChild(b); btns.push(b); });
            card.appendChild(strip); card.appendChild(panel); container.appendChild(card);
            function decideBtns(r) {
                if (!canQc) return '—';
                var wrap = h('span');
                wrap.appendChild(btn('Pass', function () { formModal({ title: 'QC pass · ' + r.skuKey, fields: [{ key: 'putAway', label: 'Put-away Storage bin', type: 'select', required: true, options: state._storageLocs || [] }], submit: function (v) { return api('/qc/decide', { method: 'POST', body: { skuKey: r.skuKey, location: r.locationCode, decision: 'Pass', qty: r.qty, putAway: v.putAway } }).then(function () { toast('Passed to Sellable · ' + v.putAway + '.'); render(); }); } }); }));
                wrap.appendChild(btn('Fail', function () { formModal({ title: 'QC fail · ' + r.skuKey, danger: true, fields: [{ key: 'notes', label: 'What is wrong', required: true }, { key: 'destination', label: 'Damaged bin', type: 'select', options: state._damagedLocs || [] }], submit: function (v) { return api('/qc/decide', { method: 'POST', body: { skuKey: r.skuKey, location: r.locationCode, decision: 'Fail', qty: r.qty, notes: v.notes, destination: v.destination || null } }).then(function () { toast('Failed into Damaged.'); render(); }); } }); }));
                return wrap;
            }
            function render() {
                panel.textContent = ''; panel.appendChild(h('div', { class: 'wms-empty', text: 'Loading…' }));
                if (active === 'hold') {
                    api('/qc/hold').then(function (d) {
                        var items = d.items || []; state._qcHold = items; panel.textContent = '';
                        panel.appendChild(tbl([
                            { key: 'skuKey', label: 'SKU' }, { key: 'productName', label: 'Product' }, { key: 'size', label: 'Size', render: function (r) { return r.size || '—'; } },
                            { key: 'locationCode', label: 'Bin' }, { key: 'qty', label: 'Qty', align: 'right', render: function (r) { return fmtQty(r.qty); } },
                            { key: 'a', label: '', render: decideBtns }
                        ], items, { empty: 'Nothing in QC hold — every return has been inspected.' }));
                    }, function (e) { panel.textContent = ''; toast((e && e.message) || 'Could not load QC hold.', 'bad'); });
                } else {
                    if (canQc) panel.appendChild(h('div', { class: 'wms-toolbar' }, [btn('Report damage on a shelf', function () { formModal({ title: 'Report damage', danger: true, fields: [{ key: 'skuKey', label: 'SKU', required: true }, { key: 'location', label: 'Source Storage bin', type: 'select', required: true, options: state._storageLocs || [] }, { key: 'qty', label: 'Quantity', type: 'number', required: true }, { key: 'what', label: 'What is wrong', required: true }, { key: 'destination', label: 'Damaged bin', type: 'select', options: state._damagedLocs || [] }], submit: function (v) { return api('/qc/damage-found', { method: 'POST', body: { skuKey: v.skuKey, location: v.location, qty: Number(v.qty), what: v.what, destination: v.destination || null } }).then(function () { toast('Marked damaged.'); render(); }); } }); })]));
                    api('/qc/damaged').then(function (d) {
                        var items = d.items || []; state._qcDamaged = items; var host = h('div');
                        host.appendChild(tbl([
                            { key: 'skuKey', label: 'SKU' }, { key: 'productName', label: 'Product' }, { key: 'locationCode', label: 'Bin' },
                            { key: 'qty', label: 'Qty', align: 'right', render: function (r) { return fmtQty(r.qty); } },
                            { key: 'a', label: '', render: function (r) {
                                if (!canQc) return '—'; var wrap = h('span');
                                wrap.appendChild(btn('Write off', function () { formModal({ title: 'Write off · ' + r.skuKey, danger: true, fields: [{ key: 'qty', label: 'Quantity', type: 'number', required: true, value: String(r.qty) }, { key: 'reason', label: 'Reason', required: true }], submit: function (v) { return api('/qc/write-off', { method: 'POST', body: { skuKey: r.skuKey, location: r.locationCode, qty: Number(v.qty), reason: v.reason } }).then(function () { toast('Written off.'); render(); }); } }); }));
                                wrap.appendChild(btn('Return to mfr', function () { formModal({ title: 'Return to manufacturer · ' + r.skuKey, fields: [{ key: 'qty', label: 'Quantity', type: 'number', required: true, value: String(r.qty) }, { key: 'reason', label: 'Reason', required: true }], submit: function (v) { return api('/qc/return-manufacturer', { method: 'POST', body: { skuKey: r.skuKey, location: r.locationCode, bucket: r.locationKind === 'Damaged' ? 'Damaged' : (r.bucket || 'Damaged'), qty: Number(v.qty), reason: v.reason } }).then(function () { toast('Returned to manufacturer.'); render(); }); } }); }));
                                return wrap;
                            } }
                        ], items, { empty: 'No damaged stock recorded.' }));
                        panel.appendChild(host);
                    }, function (e) { panel.textContent = ''; toast((e && e.message) || 'Could not load damaged stock.', 'bad'); });
                }
                // Pre-load storage/damaged bin options for the modals (best-effort).
                api('/locations?withStock=false&kind=Storage').then(function (d) { state._storageLocs = (d.items || []).filter(function (l) { return l.status === 'Active'; }).map(function (l) { return { value: l.code, label: l.code }; }); }, function () {});
                api('/locations?withStock=false&kind=Damaged').then(function (d) { state._damagedLocs = (d.items || []).filter(function (l) { return l.status === 'Active'; }).map(function (l) { return { value: l.code, label: l.code }; }); }, function () {});
            }
            markActive(); render();
        }

        // ── Transfers (§8.3) ──
        function mountTransfers(container) {
            var card = h('div', { class: 'ict-card' });
            card.appendChild(h('div', { class: 'wms-section-title', text: 'Bin transfer' }));
            card.appendChild(h('p', { class: 'wms-muted', text: 'Move units between locations. The bucket is preserved — a transfer is a location change, never a quantity change.' }));
            if (!can(state.caps, 'stock.transfer')) { card.appendChild(h('p', { class: 'wms-muted', text: 'Your WMS role may not move stock between locations.' })); container.appendChild(card); return; }
            var fromSel = h('select', { class: 'ict-input', 'aria-label': 'From location' });
            var toSel = h('select', { class: 'ict-input', 'aria-label': 'To location' });
            var sku = h('input', { class: 'ict-input', type: 'text', placeholder: 'SKU', 'aria-label': 'SKU' });
            var bucketSel = h('select', { class: 'ict-input', 'aria-label': 'Bucket' });
            bucketSel.appendChild(h('option', { value: 'Sellable', text: 'Sellable' }));
            bucketSel.appendChild(h('option', { value: 'QCHold', text: 'QC hold' }));
            bucketSel.appendChild(h('option', { value: 'Damaged', text: 'Damaged' }));
            var qtyIn = h('input', { class: 'ict-input', type: 'number', 'aria-label': 'Quantity' });
            var reasonIn = h('input', { class: 'ict-input', type: 'text', placeholder: 'Reason (optional)', 'aria-label': 'Reason' });
            var avail = h('p', { class: 'wms-muted', text: '' });
            [['From', fromSel], ['To', toSel]].forEach(function (p) { p[1].appendChild(h('option', { value: '', text: p[0] + ' location…' })); });
            loadActiveLocations(function (opts) {
                opts.forEach(function (o) { fromSel.appendChild(h('option', { value: o.value, text: o.label })); toSel.appendChild(h('option', { value: o.value, text: o.label })); });
            });
            function refreshAvail() {
                if (!fromSel.value || !sku.value) { avail.textContent = ''; return; }
                api('/locations/' + encodeURIComponent(fromSel.value) + '/stock').then(function (d) {
                    var match = (d.items || []).filter(function (x) { return x.skuKey === sku.value.trim().toLowerCase() && x.bucket === bucketSel.value; })[0];
                    avail.textContent = match ? (match.qty + ' unit(s) of that SKU/bucket on ' + fromSel.value) : 'No such SKU/bucket on ' + fromSel.value + '.';
                }, function () { avail.textContent = ''; });
            }
            fromSel.addEventListener('change', refreshAvail); sku.addEventListener('change', refreshAvail); bucketSel.addEventListener('change', refreshAvail);
            [mkField('From', fromSel), mkField('SKU', sku), mkField('Bucket', bucketSel), mkField('Quantity', qtyIn), mkField('To', toSel), mkField('Reason', reasonIn)].forEach(function (f) { card.appendChild(f); });
            card.appendChild(avail);
            card.appendChild(btn('Transfer', function () {
                if (!fromSel.value || !toSel.value || !sku.value.trim() || !Number(qtyIn.value)) { toast('Fill from, to, SKU and quantity.', 'bad'); return; }
                api('/transfers', { method: 'POST', body: { skuKey: sku.value.trim(), qty: Number(qtyIn.value), fromLocation: fromSel.value, toLocation: toSel.value, bucket: bucketSel.value, reason: reasonIn.value || null } }).then(function (res) {
                    toast(res.replayed ? 'Already recorded (replayed).' : 'Transferred.');
                    qtyIn.value = ''; refreshAvail();
                }, function (e) { toast((e && e.message) || 'Transfer failed.', 'bad'); });
            }));
            container.appendChild(card);
        }

        // ── Adjustments (§8.4) ──
        function mountAdjustments(container) {
            var canReq = can(state.caps, 'adjustment.request');
            var canApprove = can(state.caps, 'adjustment.approve');
            var ref = { reload: function () {} };
            var newBtn = btn('New request', function () {
                formModal({ title: 'Raise adjustment', fields: [
                    { key: 'skuKey', label: 'SKU', required: true },
                    { key: 'location', label: 'Location code', required: true },
                    { key: 'bucket', label: 'Bucket', type: 'select', required: true, options: [{ value: 'Sellable', label: 'Sellable' }, { value: 'QCHold', label: 'QC hold' }, { value: 'Damaged', label: 'Damaged' }, { value: 'Packing', label: 'Packing' }] },
                    { key: 'systemQty', label: 'System quantity', type: 'number', required: true },
                    { key: 'countedQty', label: 'Counted quantity', type: 'number', required: true },
                    { key: 'reason', label: 'Reason', type: 'select', required: true, options: (state._adjReasons || ['Physical count discrepancy']).map(function (x) { return { value: x, label: x }; }) },
                    { key: 'remarks', label: 'Remarks' }
                ], submit: function (v) {
                    return api('/adjustments', { method: 'POST', body: { skuKey: v.skuKey, location: v.location, bucket: v.bucket, systemQty: Number(v.systemQty), countedQty: Number(v.countedQty), reason: v.reason, remarks: v.remarks || null } }).then(function () { toast('Request queued for approval.'); ref.reload(); });
                } });
            });
            var handle = mountCursorList(container, {
                path: '/adjustments', empty: 'No adjustments requested.',
                filters: [{ key: 'state', label: 'State', options: [{ value: 'Pending', label: 'Pending' }, { value: 'Approved', label: 'Approved' }, { value: 'Rejected', label: 'Rejected' }] }],
                actions: canReq ? [newBtn] : [],
                cols: [
                    { key: 'no', label: 'Ref' }, { key: 'skuKey', label: 'SKU' }, { key: 'bucket', label: 'Bucket' },
                    { key: 'systemQty', label: 'System', align: 'right' }, { key: 'countedQty', label: 'Counted', align: 'right' },
                    { key: 'delta', label: 'Δ', align: 'right', render: function (r) { return r.delta == null ? '—' : (r.delta > 0 ? '+' : '') + r.delta; } },
                    { key: 'state', label: 'State' }, { key: 'requestedBy', label: 'By', render: function (r) { return r.requestedBy || '—'; } },
                    { key: 'a', label: '', render: function (r) {
                        if (r.state !== 'Pending' || !canApprove) return '—';
                        var wrap = h('span');
                        wrap.appendChild(btn('Approve', function () { api('/adjustments/' + r.id + '/approve', { method: 'POST', body: {} }).then(function () { toast('Approved · stock corrected.'); ref.reload(); }, function (e) { toast((e && e.message) || 'Approval failed.', 'bad'); }); }));
                        wrap.appendChild(btn('Reject', function () { formModal({ title: 'Reject ' + r.no, danger: true, fields: [{ key: 'reason', label: 'Reason', required: true }], submit: function (v) { return api('/adjustments/' + r.id + '/reject', { method: 'POST', body: { reason: v.reason } }).then(function () { toast('Rejected.'); ref.reload(); }); } }); }));
                        return wrap;
                    } }
                ]
            });
            if (handle && handle.reload) ref.reload = handle.reload;
            api('/adjustments?limit=1').then(function (d) { if (d.reasons) state._adjReasons = d.reasons; }, function () {});
        }

        // ── Purchase orders (§11.3) ──
        function mountPurchaseOrders(container) {
            var canPo = can(state.caps, 'po.edit');
            var ref = { reload: function () {} };
            var newBtn = btn('New PO', function () {
                loadActiveManufacturers(function (opts) {
                    formModal({ title: 'New purchase order', fields: [
                        { key: 'manufacturerId', label: 'Manufacturer', type: 'select', options: opts },
                        { key: 'expectedDate', label: 'Expected date (YYYY-MM-DD)' },
                        { key: 'skuKey', label: 'Line SKU', required: true },
                        { key: 'ordered', label: 'Ordered qty', type: 'number', required: true },
                        { key: 'state', label: 'State', type: 'select', options: PO_STATES_UI.map(function (s) { return { value: s, label: s }; }), value: 'Draft' },
                        { key: 'notes', label: 'Notes' }
                    ], submit: function (v) {
                        return api('/purchase-orders', { method: 'POST', body: { manufacturerId: v.manufacturerId ? Number(v.manufacturerId) : null, expectedDate: v.expectedDate || null, state: v.state || 'Draft', notes: v.notes || null, lines: [{ skuKey: v.skuKey, ordered: Number(v.ordered) }] } }).then(function () { toast('PO created.'); ref.reload(); });
                    } });
                });
            });
            var handle = mountCursorList(container, {
                path: '/purchase-orders', empty: 'No purchase orders yet.',
                filters: [{ key: 'state', label: 'State', options: PO_STATES_UI.map(function (s) { return { value: s, label: s }; }) }],
                actions: canPo ? [newBtn] : [],
                cols: [
                    { key: 'no', label: 'PO' }, { key: 'state', label: 'State' },
                    { key: 'expectedDate', label: 'Expected', render: function (r) { return r.expectedDate ? fmtDate(r.expectedDate) : '—'; } },
                    { key: 'createdBy', label: 'By', render: function (r) { return r.createdBy || '—'; } },
                    { key: 'createdAt', label: 'Raised', render: function (r) { return fmtDate(r.createdAt); } },
                    { key: 'a', label: '', render: function (r) { return btn('Open', function () { openPo(r, canPo, ref.reload); }); } }
                ]
            });
            if (handle && handle.reload) ref.reload = handle.reload;
            function openPo(r, editable, afterChange) {
                api('/purchase-orders/' + r.id).then(function (view) {
                    var body = h('div');
                    body.appendChild(h('p', { class: 'wms-muted', text: view.po.no + ' · ' + view.po.state + (view.po.expectedDate ? (' · expected ' + fmtDate(view.po.expectedDate)) : '') }));
                    body.appendChild(tbl([{ key: 'skuKey', label: 'SKU' }, { key: 'productName', label: 'Product' }, { key: 'ordered', label: 'Ordered', align: 'right' }, { key: 'received', label: 'Received', align: 'right' }, { key: 'damaged', label: 'Damaged', align: 'right' }], view.lines || [], { empty: 'No lines.' }));
                    if (editable) {
                        var sel = h('select', { class: 'ict-input', 'aria-label': 'New state' });
                        PO_STATES_UI.forEach(function (s) { var o = h('option', { value: s, text: s }); if (s === view.po.state) { sel.setAttribute('value', s); sel.value = s; } sel.appendChild(o); });
                        body.appendChild(mkField('Move to state', sel));
                        body.appendChild(btn('Set state', function () { api('/purchase-orders/' + r.id + '/state', { method: 'POST', body: { state: sel.value } }).then(function () { toast('State updated.'); if (afterChange) afterChange(); }, function (e) { toast((e && e.message) || 'State change failed.', 'bad'); }); }));
                    }
                    state._po = view;
                    modal({ title: 'PO ' + view.po.no, body: body });
                }, function (e) { toast((e && e.message) || 'Could not load that PO.', 'bad'); });
            }
        }
        function loadActiveManufacturers(cb) {
            api('/manufacturers').then(function (d) { cb((d.items || []).map(function (m) { return { value: String(m.id), label: m.name }; })); }, function () { cb([]); });
        }

        // ── Manufacturers (§11.4) ──
        function mountManufacturers(container) {
            var canPo = can(state.caps, 'po.edit');
            var card = h('div', { class: 'ict-card' });
            var bar = h('div', { class: 'wms-toolbar' });
            if (canPo) bar.appendChild(btn('New manufacturer', function () {
                formModal({ title: 'New manufacturer', fields: [{ key: 'name', label: 'Name', required: true }, { key: 'leadTimeDays', label: 'Lead time (days)', type: 'number' }, { key: 'moq', label: 'MOQ', type: 'number' }, { key: 'notes', label: 'Notes' }], submit: function (v) { return api('/manufacturers', { method: 'POST', body: { name: v.name, leadTimeDays: v.leadTimeDays ? Number(v.leadTimeDays) : null, moq: v.moq ? Number(v.moq) : null, notes: v.notes || null } }).then(function () { toast('Manufacturer added.'); load(); }); } });
            }));
            var host = h('div'); card.appendChild(bar); card.appendChild(host); container.appendChild(card);
            function load() {
                host.textContent = 'Loading…';
                api('/manufacturers').then(function (d) {
                    var items = d.items || []; state._manufacturers = items; host.textContent = '';
                    host.appendChild(tbl([
                        { key: 'name', label: 'Name' }, { key: 'leadTimeDays', label: 'Lead (d)', align: 'right', render: function (r) { return r.leadTimeDays == null ? '—' : r.leadTimeDays; } },
                        { key: 'moq', label: 'MOQ', align: 'right', render: function (r) { return r.moq == null ? '—' : r.moq; } },
                        { key: 'received', label: 'Received', align: 'right', render: function (r) { return fmtQty(r.received); } },
                        { key: 'damaged', label: 'Damaged', align: 'right', render: function (r) { return fmtQty(r.damaged); } },
                        { key: 'defectRate', label: 'Defect', align: 'right', render: function (r) { return r.defectRate == null ? '—' : (Math.round(r.defectRate * 1000) / 10) + '%'; } },
                        { key: 'status', label: 'Status' },
                        { key: 'a', label: '', render: function (r) { if (!canPo) return '—'; return btn('Edit', function () {
                            formModal({ title: 'Edit ' + r.name, fields: [{ key: 'leadTimeDays', label: 'Lead time (days)', type: 'number', value: r.leadTimeDays == null ? '' : String(r.leadTimeDays) }, { key: 'moq', label: 'MOQ', type: 'number', value: r.moq == null ? '' : String(r.moq) }, { key: 'status', label: 'Status', type: 'select', options: [{ value: 'Active', label: 'Active' }, { value: 'Inactive', label: 'Inactive' }] }, { key: 'notes', label: 'Notes' }], submit: function (v) { return api('/manufacturers/' + r.id, { method: 'PATCH', body: { leadTimeDays: v.leadTimeDays ? Number(v.leadTimeDays) : null, moq: v.moq ? Number(v.moq) : null, status: v.status || null, notes: v.notes || null } }).then(function () { toast('Manufacturer updated.'); load(); }); } });
                        }); } }
                    ], items, { empty: 'No manufacturers yet.' }));
                }, function (e) { host.textContent = ''; toast((e && e.message) || 'Could not load manufacturers.', 'bad'); });
            }
            load();
        }

        // ── Demand events (§11.4) ──
        function mountDemandEvents(container) {
            var canFc = can(state.caps, 'forecast.edit');
            var card = h('div', { class: 'ict-card' });
            var bar = h('div', { class: 'wms-toolbar' });
            if (canFc) bar.appendChild(btn('New event', function () {
                formModal({ title: 'New demand event', fields: [{ key: 'name', label: 'Name', required: true }, { key: 'multiplier', label: 'Uplift factor', type: 'number', required: true, hint: 'e.g. 2 doubles expected demand in the window' }, { key: 'startsOn', label: 'Starts (YYYY-MM-DD)', required: true }, { key: 'endsOn', label: 'Ends (YYYY-MM-DD)', required: true }, { key: 'affectedSkuKeys', label: 'SKUs (comma-separated)' }], submit: function (v) { return api('/demand-events', { method: 'POST', body: { name: v.name, multiplier: Number(v.multiplier), startsOn: v.startsOn, endsOn: v.endsOn, affectedSkuKeys: v.affectedSkuKeys ? v.affectedSkuKeys.split(',').map(function (s) { return s.trim(); }).filter(Boolean) : [] } }).then(function () { toast('Event scheduled.'); load(); }); } });
            }));
            var host = h('div'); card.appendChild(bar); card.appendChild(host); container.appendChild(card);
            function load() {
                host.textContent = 'Loading…';
                api('/demand-events').then(function (d) {
                    var items = d.items || []; state._demandEvents = items; host.textContent = '';
                    host.appendChild(tbl([
                        { key: 'name', label: 'Event' }, { key: 'multiplier', label: 'Uplift', align: 'right', render: function (r) { return '×' + r.multiplier; } },
                        { key: 'startsOn', label: 'From', render: function (r) { return r.startsOn ? fmtDate(r.startsOn) : '—'; } },
                        { key: 'endsOn', label: 'To', render: function (r) { return r.endsOn ? fmtDate(r.endsOn) : '—'; } },
                        { key: 'affectedSkuKeys', label: 'SKUs', render: function (r) { return (r.affectedSkuKeys || []).length ? r.affectedSkuKeys.join(', ') : 'all'; } },
                        { key: 'state', label: 'State' },
                        { key: 'a', label: '', render: function (r) { if (!canFc || r.state === 'Cancelled') return '—'; return btn('Cancel', function () { api('/demand-events/' + r.id + '/cancel', { method: 'POST', body: {} }).then(function () { toast('Event cancelled.'); load(); }, function (e) { toast((e && e.message) || 'Cancel failed.', 'bad'); }); }); } }
                    ], items, { empty: 'No demand events.' }));
                }, function (e) { host.textContent = ''; toast((e && e.message) || 'Could not load demand events.', 'bad'); });
            }
            load();
        }

        // ── Audit log (§14 Insight) ──
        function mountAudit(container) {
            mountCursorList(container, {
                path: '/audit', empty: 'No audited actions yet.',
                filters: [
                    { key: 'entity', label: 'Entity', options: ['ledger', 'receiving', 'qc', 'transfer', 'adjustment', 'purchase_order', 'manufacturer', 'demand_event', 'location', 'count'].map(function (x) { return { value: x, label: x }; }) }
                ],
                cols: [
                    { key: 'at', label: 'When', render: function (r) { return fmtDate(r.at); } },
                    { key: 'actor', label: 'Actor' }, { key: 'role', label: 'Role', render: function (r) { return r.role || '—'; } },
                    { key: 'action', label: 'Action' }, { key: 'entity', label: 'Entity', render: function (r) { return r.entity || '—'; } },
                    { key: 'entityKey', label: 'Ref', render: function (r) { return r.entityKey || '—'; } },
                    { key: 'detail', label: 'Detail', render: function (r) { if (!r.detail) return '—'; return typeof r.detail === 'string' ? r.detail : JSON.stringify(r.detail); } }
                ]
            });
        }

        // ════════════════════════════════════════════════════════════════
        // PHASE 6 — packing station, exceptions, videos, performance,
        // users and integrations (§9, §10, §13, §14, §17).
        //
        // Every screen here renders ONLY fields the API actually returns, routes
        // every write through the shared api() (bearer + Idempotency-Key + one
        // retry), and shows a control only when the role holds the verb. The
        // completion gates are the SERVER's job: this screen can warn about an
        // unacknowledged scan early, but it never claims a pack succeeded — a
        // ledger 503 or a gate 409 is surfaced verbatim (§H, production flags
        // stay OFF). No screen here invents a second login, a second scanner
        // protocol or a fake integration handshake.
        // ════════════════════════════════════════════════════════════════
        var EXC_TYPES_UI = [
            'Product missing from shelf', 'Barcode damaged', 'Product has no barcode',
            'Wrong SKU from manufacturer', 'Shopify order mismatch', 'Order changed during packing',
            'Camera failure', 'Video upload failure', 'Scanner failure', 'Duplicate order',
            'Inventory shortage', 'Product damaged', 'Wrong size discovered', 'Quantity discrepancy'
        ];
        var NO_VIDEO_EXC_UI = ['Camera failure', 'Video upload failure'];
        var RESOLUTIONS_UI = [
            { value: 'Resume', label: 'Resume packing' },
            { value: 'Abort', label: 'Abort — units back to their exact shelves' },
            { value: 'ApproveWithoutVideo', label: 'Approve without video (camera/upload only)' }
        ];
        var SCAN_UI = {
            Correct: { cls: 'ok', text: 'COUNTED' },
            WrongSku: { cls: 'bad', text: 'WRONG PRODUCT SCANNED — put it back. It does not count toward this order.' },
            Excess: { cls: 'bad', text: 'QUANTITY EXCEEDED — this extra unit was rejected. Put it back.' },
            UnknownBarcode: { cls: 'bad', text: 'UNKNOWN BARCODE — not an active Offcomfrt barcode. Set the unit aside. Do not pack it.' },
            Debounced: { cls: 'muted', text: 'Duplicate read ignored (within 800 ms).' }
        };

        /**
         * §10.1 browser-controlled recorder. Video bytes go browser → storage
         * using the short-lived presigned URL the API hands back; ONLY the part
         * number, SHA-256 and the returned ETag ever reach the server. If the
         * browser cannot record (no camera, denied permission, unsupported
         * MediaRecorder, no crypto.subtle) this returns null and the screen says
         * so plainly — the operator then raises the Camera-failure exception
         * rather than packing with silently missing evidence.
         */
        function createVideoRecorder(o) {
            var nav = o.navigator || ((typeof navigator !== 'undefined') ? navigator : null);
            if (!o.MediaRecorder || !nav || !nav.mediaDevices || !nav.mediaDevices.getUserMedia) return null;
            var chunkIndex = 0;
            var recording = false;
            return {
                supported: true,
                start: function (opts) {
                    return nav.mediaDevices.getUserMedia({ video: true, audio: false }).then(function (stream) {
                        if (o.preview && o.preview.srcObject !== undefined) o.preview.srcObject = stream;
                        else if (o.preview && o.preview.src && o.URL && o.URL.createObjectURL) o.preview.src = o.URL.createObjectURL(stream);
                        // 10 s parts keep a lost tab to at most one part of replay (§10.1).
                        var rec = new o.MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond: Number(o.bitRateKbps) ? Number(o.bitRateKbps) * 1000 : 1200000 });
                        chunkIndex = 0; recording = true;
                        rec.ondataavailable = function (ev) {
                            if (!ev || !ev.data || !ev.data.size) return;
                            var no = chunkIndex + 1; chunkIndex = no;
                            // offset_ms is the scan-marker clock: seconds of video this
                            // part starts at, so a scan's offset_ms resolves to a frame.
                            Promise.resolve(o.onPart(no, ev.data, (no - 1) * (opts.partDurationMs || 10000))).catch(function () { recording = false; });
                        };
                        rec.start(opts.partDurationMs || 10000);
                        return { stream: stream, rec: rec };
                    });
                },
                stop: function (handle) {
                    if (!handle || !handle.rec) return Promise.resolve({ parts: chunkIndex });
                    return new Promise(function (resolve) {
                        var done = function () { try { handle.stream && handle.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (_) {} resolve({ parts: chunkIndex }); };
                        handle.rec.onstop = done; handle.rec.onerror = done;
                        try { handle.rec.stop(); } catch (_) { done(); }
                    });
                },
                isRecording: function () { return recording; }
            };
        }

        function sha256Of(BlobCtor, cryptoCtor, buf) {
            if (!cryptoCtor || !cryptoCtor.subtle || !cryptoCtor.subtle.digest) return Promise.resolve(null);
            return cryptoCtor.subtle.digest('SHA-256', buf).then(function (d) {
                return Array.prototype.map.call(new Uint8Array(d), function (b) { return (b < 16 ? '0' : '') + b.toString(16); }).join('');
            }).catch(function () { return null; });
        }

        function mountStation(container) {
            var canPack = can(state.caps, 'pack.orders');
            var canEditStations = can(state.caps, 'locations.edit');
            var Scanner = env.WmsScanner || (typeof window !== 'undefined' && window.WmsScanner);
            var card = h('div', { class: 'ict-card' });
            var bar = h('div', { class: 'wms-toolbar' });
            var fStation = h('select', { class: 'ict-input', 'aria-label': 'Station' });
            var fOrder = h('input', { class: 'ict-input', type: 'text', placeholder: 'Order number (or scan an AWB)', 'aria-label': 'Order' });
            var startBtn = btn('Start packing', function () { doStart(); });
            bar.appendChild(fStation); bar.appendChild(fOrder);
            if (canPack) bar.appendChild(startBtn);
            if (canEditStations) bar.appendChild(btn('Register station', function () { registerStation(); }));
            var status = h('div', { class: 'wms-note' });
            var body = h('div');
            card.appendChild(bar); card.appendChild(status); card.appendChild(body);
            container.appendChild(card);

            var ctx = { session: null, lines: [], unacked: 0, video: null, pending: null, recorder: null, recHandle: null, warnScan: null, warnHost: null };

            function loadStations() {
                return api('/stations').then(function (d) {
                    var items = d.items || [];
                    fStation.textContent = '';
                    if (!items.length) fStation.appendChild(h('option', { value: '', text: 'No stations registered' }));
                    items.forEach(function (s) { fStation.appendChild(h('option', { value: s.code, text: s.code + (s.name ? (' · ' + s.name) : '') })); });
                    state._stations = items;
                    return items;
                }, function () { return []; });
            }
            function registerStation() {
                formModal({ title: 'Register packing station', fields: [
                    { key: 'code', label: 'Station code', required: true, placeholder: 'ST-1' },
                    { key: 'name', label: 'Name' },
                    { key: 'packingLocationCode', label: 'Packing location', value: 'PACK-1', hint: 'Must be a location of type Packing' }
                ], submit: function (v) {
                    return api('/stations', { method: 'POST', body: { code: v.code, name: v.name || null, packingLocationCode: v.packingLocationCode || 'PACK-1' } })
                        .then(function () { toast('Station ' + v.code + ' registered.'); loadStations(); if (fStation.value) { fStation.value = v.code; heartbeat(); } });
                } });
            }
            function doStart() {
                var ref = (fOrder.value || '').trim();
                if (!ref) { toast('Enter the order number to pack.', 'bad'); return; }
                startBtn.disabled = true;
                api('/packing/start', { method: 'POST', body: { orderRef: ref, stationCode: fStation.value || null } }).then(function (d) {
                    startBtn.disabled = false;
                    ctx.session = d.session;
                    ctx.lines = d.lines || [];
                    status.textContent = d.replayed
                        ? ('Resumed the live session for ' + d.session.orderRef + ' — the scans already taken still count.')
                        : ('Packing ' + d.session.orderRef + ' at ' + (d.session.packingLocation || ''));
                    fOrder.value = '';
                    paint();
                }, function (err) {
                    startBtn.disabled = false;
                    toast((err && err.message) || 'Could not start packing.', 'bad');
                });
            }

            // ── scanner (§6.5 / §9.5): the shared capture module does the physical
            // read detection, prefix routing, paste suppression and the client-side
            // 800 ms debounce; the server re-checks every read independently.
            var scanInput = h('input', { class: 'ict-input', type: 'text', placeholder: 'Scan the unit label…', 'aria-label': 'Scan' });
            var banner = h('div', { class: 'wms-scanack' });
            function postScan(code, meta) {
                return api('/packing/scan', { method: 'POST', body: { sessionId: ctx.session.id, barcodeValue: code, offsetMs: videoOffsetMs() }, idempotencyKey: meta && meta.idempotencyKey })
                    .then(function (d) { showScan(d.scan); refreshLines(); return d; });
            }
            function showScan(scan) {
                var ui = SCAN_UI[(scan && scan.result) || ''] || { cls: 'muted', text: scan && scan.result };
                banner.setAttribute('class', 'wms-scanack ' + (ui.cls === 'ok' ? 'is-ok' : (ui.cls === 'bad' ? 'is-bad' : 'is-muted')));
                banner.textContent = ((scan && scan.barcodeValue) || '') + ' — ' + (ui.text || '');
                // §9.4 gate 4 input: a warning read must be acknowledged before it
                // can stop blocking completion, so the overlay is explicit here. The
                // pending warning is remembered, because refreshLines() repaints the
                // body and an unacknowledged read must not silently lose its overlay.
                if (ui.cls === 'bad') { ctx.warnScan = scan; paintWarningOverlay(scan); }
            }
            function paintWarningOverlay(scan) {
                // Held by direct reference rather than a DOM query, so the overlay
                // works the same whether the host is a real document or a test one.
                var host = ctx.warnHost;
                if (!host) return;
                host.textContent = '';
                host.appendChild(h('div', { class: 'wms-warnbox is-bad', 'data-warn': '1' }, [
                    h('p', { text: banner.textContent }),
                    btn('Acknowledge', function () {
                        api('/packing/ack', { method: 'POST', body: { sessionId: ctx.session.id } }).then(function (d) {
                            ctx.unacked = Number(d.remaining) || 0;
                            if (ctx.unacked === 0) ctx.warnScan = null;
                            host.textContent = '';
                            refreshLines();
                        }, function (err) { toast((err && err.message) || 'Could not acknowledge.', 'bad'); });
                    })
                ]));
            }
            var capture = null;
            if (Scanner && Scanner.createScannerCapture) {
                capture = Scanner.createScannerCapture({
                    submit: function (code, meta) {
                        if (!ctx.session) return Promise.reject(new Error('Start a packing session first.'));
                        return postScan(code, meta);
                    },
                    onAck: function (ev) {
                        if (ev.status === 'Debounced') { banner.textContent = 'Duplicate read ignored (within 800 ms).'; banner.setAttribute('class', 'wms-scanack is-muted'); }
                        if (ev.status === 'Ignored') { banner.textContent = ev.code + ' — not an Offcomfrt code shape.'; banner.setAttribute('class', 'wms-scanack is-bad'); }
                    }
                });
                capture.attach(scanInput, doc);
            }

            function videoOffsetMs() {
                // §10.2 marker: where the live recording is right now, so the part
                // a scan lands in can be found from the scan's offset_ms.
                return state._videoClock ? (Date.now() - state._videoClock) : null;
            }

            // ── video evidence (§10) ───────────────────────────────────────────
            function videoBlock() {
                var wrap = h('div', { class: 'wms-videostrip' });
                var st = (ctx.session && ctx.session.videoStatus) || 'NotStarted';
                wrap.appendChild(h('span', { class: 'wms-muted', text: 'Video: ' + st }));
                if (!canPack) return wrap;
                if (st === 'NotStarted' || st === 'Failed') {
                    wrap.appendChild(btn('Start recording', function () { startRecording(); }));
                    wrap.appendChild(btn('Reporting a camera problem', function () { raiseException(); }));
                }
                if (st === 'Recording' || st === 'Uploading') {
                    wrap.appendChild(btn('Finish video', function () { finishRecording(); }));
                    wrap.appendChild(btn('Upload failed', function () { failRecording(); }));
                }
                return wrap;
            }
            function startRecording() {
                var partDurationMs = 10000;
                var preview = h('video', { class: 'wms-preview', playsinline: 'playsinline', muted: 'muted' });
                var rec = createVideoRecorder({ MediaRecorder: env.MediaRecorder || (typeof MediaRecorder !== 'undefined' ? MediaRecorder : null), navigator: env.navigator || (typeof navigator !== 'undefined' ? navigator : null), preview: preview, URL: env.URL || (typeof URL !== 'undefined' ? URL : null), bitRateKbps: null, partDurationMs: partDurationMs,
                    onPart: function (partNo, blob, offsetMs) { return uploadPart(partNo, blob, offsetMs); } });
                if (!rec) {
                    // Honest degradation: no camera here means no evidence, which the
                    // server gate will refuse to pack around unless a supervisor
                    // approves it. Never pretend a recording exists.
                    toast('This browser cannot access the camera. Raise the “Camera failure” exception instead of packing without evidence.', 'bad');
                    return;
                }
                api('/videos/start', { method: 'POST', body: { orderRef: ctx.session.orderRef, sessionId: ctx.session.id, partDurationMs: partDurationMs, codec: 'video/webm;codecs=vp8' } }).then(function (d) {
                    ctx.video = d.video;
                    // Adopt the state the server just wrote, so the strip switches to
                    // Finish/Upload-failed immediately instead of waiting a heartbeat
                    // and offering 'Start recording' a second time (§9.3, §10.1).
                    if (d.video && d.video.status) ctx.session.videoStatus = d.video.status;
                    status.textContent = 'Video backend: ' + (d.video.backend || '') + (d.video.real ? '' : ' (MOCK — not a real upload)');
                    state._videoClock = Date.now();
                    return rec.start({ partDurationMs: partDurationMs }).then(function (handle) { ctx.recorder = rec; ctx.recHandle = handle; paint(); });
                }, function (err) { toast((err && err.message) || 'Could not start the video.', 'bad'); });
            }
            function uploadPart(partNo, blob, offsetMs) {
                if (!ctx.video) return Promise.resolve();
                return api('/videos/part/presign', { method: 'POST', body: { orderRef: ctx.video.orderRef, partNo: partNo } }).then(function (signed) {
                    var Ctor = env.crypto || (typeof crypto !== 'undefined' ? crypto : null);
                    return (blob.arrayBuffer ? blob.arrayBuffer() : Promise.resolve(null)).then(function (buf) {
                        return sha256Of(env.Blob || (typeof Blob !== 'undefined' ? Blob : null), Ctor, buf);
                    }).then(function (sha) {
                        var put = env.fetch || (typeof fetch === 'function' ? fetch : null);
                        // Bytes go straight to storage; this process never proxies them.
                        // A failed PUT rejects on purpose so the caller marks the video
                        // Failed — the part is never registered as uploaded.
                        var p = (signed.real === false || !put || !signed.url) ? Promise.resolve({ skipped: true }) : put(signed.url, { method: 'PUT', body: blob });
                        return p.then(function (res) {
                            // §10.1: the part number, SHA-256, storage ETag and size are
                            // all that comes back. The ETag is what the assembled-object
                            // manifest is sealed from, so read it when storage exposes it
                            // (it must be listed in the bucket's ExposeHeaders) and send
                            // null when it does not — never invent one.
                            var etag = (res && res.headers && typeof res.headers.get === 'function')
                                ? (res.headers.get('etag') || null) : null;
                            return api('/videos/part', { method: 'POST', body: { orderRef: ctx.video.orderRef, partNo: partNo, sha256: sha, etag: etag, sizeBytes: blob && blob.size, offsetMs: offsetMs } });
                        });
                    });
                }, function (err) {
                    toast((err && err.message) || 'Could not presign that video part.', 'bad');
                    return failRecording();
                });
            }
            function finishRecording() {
                var done = (ctx.recorder && ctx.recorder.stop) ? ctx.recorder.stop(ctx.recHandle) : Promise.resolve({ parts: 0 });
                return done.then(function (r) {
                    return api('/videos/complete', { method: 'POST', body: { orderRef: ctx.session.orderRef } }).then(function (d) {
                        ctx.video = d.video;
                        if (d.video && d.video.status) ctx.session.videoStatus = d.video.status;
                        toast('Video sealed with ' + (d.video.totalParts || r.parts || 0) + ' part(s)' + (d.verified === 'mock' ? ' (MOCK backend — not a real object)' : '') + '.');
                        ctx.recorder = null; ctx.recHandle = null; state._videoClock = null;
                        heartbeat();
                    });
                }, function (err) { toast((err && err.message) || 'Could not finish the video.', 'bad'); });
            }
            function failRecording() {
                if (!ctx.session) return Promise.resolve();
                return api('/videos/fail', { method: 'POST', body: { orderRef: ctx.session.orderRef, reason: 'Recorder or upload failed at the station' } }).then(function (d) { ctx.video = d.video; if (d.video && d.video.status) ctx.session.videoStatus = d.video.status; paint(); }, function () {});
            }

            // ── live session view ──────────────────────────────────────────────
            function refreshLines() {
                if (!ctx.session) return Promise.resolve();
                return api('/packing/session/' + ctx.session.id).then(function (d) {
                    ctx.lines = d.lines || []; ctx.unacked = Number(d.unacked) || 0;
                    ctx.session = d.session || ctx.session;
                    paint();
                }, function () {});
            }
            function heartbeat() {
                if (!fStation.value) return Promise.resolve();
                return api('/packing/poll', { method: 'POST', body: { stationCode: fStation.value } }).then(function (d) {
                    ctx.session = d.session || null;
                    ctx.pending = d.pending || null;
                    if (d.session) { ctx.session.pending = ctx.pending; refreshLines(); }
                    else { paint(); }
                    if (d.pending && d.pending.cancel) toast('This order was CANCELLED mid-pack. Stop — do not ship it.', 'bad');
                }, function () {});
            }
            function raiseException() {
                formModal({ title: 'Raise a packing exception', fields: [
                    { key: 'type', label: 'Exception', type: 'select', required: true, options: EXC_TYPES_UI.map(function (t) { return { value: t, label: t }; }) },
                    { key: 'note', label: 'What happened', placeholder: 'be specific — a supervisor decides on this' }
                ], submit: function (v) {
                    return api('/exceptions', { method: 'POST', body: { orderRef: ctx.session.orderRef, sessionId: ctx.session.id, type: v.type, note: v.note || null } })
                        .then(function () { toast('Exception raised. A different supervisor must decide it before this order can ship.'); heartbeat(); });
                } });
            }
            function paint() {
                body.textContent = '';
                if (!ctx.session) {
                    body.appendChild(h('div', { class: 'wms-empty', text: 'Pick a station, then start an order. A pack with no live session cannot be recorded, so nothing is shown until one exists.' }));
                    return;
                }
                var s = ctx.session;
                body.appendChild(h('div', { class: 'wms-toolbar' }, [
                    h('strong', { text: s.orderRef + ' · ' + s.status + ' · bin ' + (s.packingLocation || '—') }),
                    h('span', { class: 'wms-muted', text: 'started by ' + (s.startedBy || '—') })
                ]));
                body.appendChild(videoBlock());
                if (ctx.pending && ctx.pending.cancel) body.appendChild(h('div', { class: 'wms-stop', text: 'CANCEL PENDING — this order was cancelled while packing. Stop and set the parcel aside.' }));
                var scanRow = h('div', { class: 'wms-toolbar' });
                var warn = h('div', { 'data-warn': '' });
                ctx.warnHost = warn;
                if (ctx.warnScan && ctx.unacked > 0) paintWarningOverlay(ctx.warnScan);
                if (canPack) { scanRow.appendChild(scanInput); scanRow.appendChild(banner); }
                scanRow.appendChild(warn);
                body.appendChild(scanRow);
                body.appendChild(tbl([
                    { key: 'skuKey', label: 'SKU' },
                    { key: 'scanned', label: 'Scanned / required', align: 'right', render: function (r) { return fmtQty(r.scanned) + ' / ' + fmtQty(r.required); } },
                    { key: 'state', label: '', render: function (r) { return Number(r.scanned) >= Number(r.required) ? 'complete' : 'waiting'; } }
                ], ctx.lines, { empty: 'No manifest lines yet.' }));
                if (ctx.unacked > 0) body.appendChild(h('div', { class: 'wms-note', text: 'Acknowledge ' + ctx.unacked + ' warning scan(s) — completion is blocked until you do.' }));
                if (canPack) {
                    var acts = h('div', { class: 'wms-toolbar' });
                    acts.appendChild(btn('Complete packing', function () {
                        api('/packing/complete', { method: 'POST', body: { sessionId: s.id } }).then(function (d) {
                            toast('Packed ' + ((d.packed || []).reduce(function (t, p) { return t + (p.qty || 0); }, 0)) + ' unit(s).');
                            ctx.session = null; ctx.lines = []; heartbeat();
                        }, function (err) {
                            // The server owns the gates; its refusal is shown verbatim.
                            toast((err && err.message) || 'Completion refused.', 'bad');
                        });
                    }));
                    acts.appendChild(btn('Abort pack', function () {
                        formModal({ title: 'Abort this pack', danger: true, fields: [{ key: 'reason', label: 'Reason', required: true, hint: 'Every unit returns to the EXACT shelf it was picked from.' }], submit: function (v) {
                            return api('/packing/abort', { method: 'POST', body: { sessionId: s.id, reason: v.reason } }).then(function (d) {
                                toast((d.unitsReturned != null ? (d.unitsReturned + ' unit(s) returned to their exact shelves.') : 'Aborted.'));
                                ctx.session = null; ctx.lines = []; heartbeat();
                            });
                        } });
                    }));
                    acts.appendChild(btn('Raise exception', function () { raiseException(); }));
                    body.appendChild(acts);
                }
            }

            loadStations().then(function (items) {
                if (!items.length) { status.textContent = canEditStations ? 'No packing station registered yet. Register one to begin.' : 'No packing station is registered. Ask a supervisor to open one under Locations.'; }
                paint();
            });
            fStation.addEventListener('change', function () { heartbeat(); });
            // §9.3 station heartbeat + idle detection; pause when the tab is hidden.
            state._poll = poll(function () { return heartbeat(); }, Number(state._heartbeatMs) || 15000, { whenVisible: true });
            return ctx;
        }

        // ── Exceptions (§9.6) — four-eyes ──────────────────────────────────
        function mountExceptions(container) {
            var canSupervise = can(state.caps, 'pack.supervise');
            var ref = { reload: function () {} };
            var handle = mountCursorList(container, {
                path: '/exceptions', empty: 'No open exceptions. Packing is clean.',
                actions: [btn('Refresh', function () { ref.reload(); })],
                cols: [
                    { key: 'raisedAt', label: 'When', render: function (r) { return fmtDate(r.raisedAt); } },
                    { key: 'orderRef', label: 'Order' },
                    { key: 'type', label: 'Exception' },
                    { key: 'note', label: 'Note', render: function (r) { return r.note || '—'; } },
                    { key: 'raisedBy', label: 'Raised by' },
                    { key: 'status', label: 'Status' },
                    { key: 'a', label: '', render: function (r) {
                        if (r.status !== 'Open') return '—';
                        if (!canSupervise) return h('span', { class: 'wms-muted', text: 'needs a supervisor' });
                        return btn('Decide', function () { decide(r, ref); });
                    } }
                ]
            });
            if (handle && handle.reload) ref.reload = handle.reload;
            function decide(r, refresh) {
                var opts = RESOLUTIONS_UI.filter(function (x) {
                    // §9.6: ApproveWithoutVideo exists ONLY for the camera/upload types.
                    return x.value !== 'ApproveWithoutVideo' || NO_VIDEO_EXC_UI.indexOf(r.type) !== -1;
                });
                formModal({ title: 'Exception #' + r.id + ' · ' + r.type, fields: [
                    { key: 'resolution', label: 'Decision', type: 'select', required: true, options: opts },
                    { key: 'note', label: 'Decision note' },
                    { key: 'supervisorUsername', label: 'Supervisor username', required: true, hint: 'Four-eyes: this must be YOU, and never the person who raised it.' },
                    { key: 'supervisorSecret', label: 'Supervisor PIN', type: 'password', required: true, hint: 'Your approval PIN (Users screen → Set approval PIN). Until you have set one, your Hub password is accepted. Never stored or logged.' },
                    { key: 'supervisorEmail', label: 'Supervisor email', type: 'email', hint: 'Saved with the approval (§9.6). Optional until the “Supervisor email alongside PIN” flag is on.' }
                ], submit: function (v) {
                    return api('/exceptions/' + r.id + '/resolve', { method: 'POST', body: { resolution: v.resolution, note: v.note || null, supervisorUsername: v.supervisorUsername, supervisorSecret: v.supervisorSecret, supervisorEmail: v.supervisorEmail || null } })
                        .then(function (d) { toast(d.exception.status === 'Aborted' ? 'Aborted — units returned to their exact shelves.' : ('Resolved: ' + d.exception.status)); refresh.reload(); });
                } });
            }
            return ref;
        }

        // ── Packing videos (§10) ───────────────────────────────────────────
        function mountVideos(container) {
            var ref = { reload: function () {} };
            var handle = mountCursorList(container, {
                path: '/videos', empty: 'No packing footage recorded yet.',
                search: true, searchPlaceholder: 'Order number…',
                filters: [{ key: 'status', label: 'Status', options: ['NotStarted', 'Recording', 'Uploading', 'Completed', 'Failed', 'ExceptionApproved'].map(function (s) { return { value: s, label: s }; }) }],
                cols: [
                    { key: 'orderRef', label: 'Order' },
                    { key: 'status', label: 'Status' },
                    { key: 'backend', label: 'Backend', render: function (r) { return r.backend === 'r2' ? 'Cloudflare R2' : (r.backend + (r.real ? '' : ' · MOCK')); } },
                    { key: 'parts', label: 'Parts', align: 'right', render: function (r) { return fmtQty(r.uploadedParts) + ' / ' + fmtQty(r.totalParts); } },
                    { key: 'markers', label: 'Scan markers', align: 'right', render: function (r) { return fmtQty(r.markers); } },
                    { key: 'retainUntil', label: 'Retain until', render: function (r) {
                        // §22: the hourly purge stamps purged_at; the row stays so the
                        // trail still proves the footage existed and when it went.
                        if (r.purgedAt) return 'purged ' + fmtDate(r.purgedAt);
                        return r.retainUntil ? fmtDate(r.retainUntil) : 'not delivered';
                    } },
                    { key: 'legalHold', label: 'Hold', render: function (r) { return r.legalHold ? 'LEGAL HOLD' : '—'; } },
                    { key: 'a', label: '', render: function (r) {
                        var wrap = h('span');
                        // Purged footage has no object behind it, so there is nothing to play.
                        if ((r.status === 'Completed' || r.status === 'ExceptionApproved') && !r.purgedAt) {
                            wrap.appendChild(btn('Watch', function () { openMedia(r, 'view'); }));
                            wrap.appendChild(btn('Download', function () { openMedia(r, 'download'); }));
                        }
                        wrap.appendChild(btn(r.legalHold ? 'Clear hold' : 'Legal hold', function () { hold(r); }));
                        return wrap;
                    } }
                ]
            });
            if (handle && handle.reload) ref.reload = handle.reload;
            // A view/download is a short-lived presign and an audit row (§10.3, §19).
            function openMedia(r, kind) {
                api('/videos/view', { method: 'POST', body: { orderRef: r.orderRef, kind: kind } }).then(function (d) {
                    var body = h('div');
                    body.appendChild(h('p', { class: 'wms-muted', text: (d.real ? 'Streaming from Cloudflare R2.' : 'MOCK backend — this URL is not a real object, so nothing plays. The view itself IS audited.') }));
                    if (d.real) body.appendChild(h('video', { class: 'wms-player', src: d.url, controls: 'controls', playsinline: 'playsinline' }));
                    else body.appendChild(h('p', { text: 'Storage: ' + d.backend + ' · expires ' + fmtDate(d.expiresAt) }));
                    modal({ title: (kind === 'download' ? 'Download ' : 'Watch ') + r.orderRef, body: body });
                    ref.reload();
                }, function (err) { toast((err && err.message) || 'That footage is not playable.', 'bad'); });
            }
            function hold(r) {
                formModal({ title: (r.legalHold ? 'Clear' : 'Set') + ' legal hold · ' + r.orderRef, fields: [
                    { key: 'reason', label: 'Reason', required: !r.legalHold, hint: 'A hold stops the retention purge whatever the clock says.' }
                ], submit: function (v) {
                    return api('/videos/legal-hold', { method: 'POST', body: { orderRef: r.orderRef, hold: !r.legalHold, reason: v.reason || null } }).then(function () { toast(r.legalHold ? 'Hold cleared.' : 'Legal hold set.'); ref.reload(); });
                } });
            }
            return ref;
        }

        // ── Packer performance (§14 Insight) — read-only ───────────────────
        function mountPerformance(container) {
            var card = h('div', { class: 'ict-card' });
            var host = h('div');
            var note = h('div', { class: 'wms-note' });
            card.appendChild(note); card.appendChild(host); container.appendChild(card);
            note.textContent = 'Counts come straight from the packing sessions — nothing here is estimated.';
            function load() {
                host.textContent = 'Loading…';
                api('/performance/packers').then(function (d) {
                    var items = d.items || [];
                    state._performance = items;
                    host.textContent = '';
                    host.appendChild(tbl([
                        { key: 'username', label: 'Packer' },
                        { key: 'completed', label: 'Packs', align: 'right', render: function (r) { return fmtQty(r.completed); } },
                        { key: 'started', label: 'Started', align: 'right', render: function (r) { return fmtQty(r.started); } },
                        { key: 'unitsPacked', label: 'Units', align: 'right', render: function (r) { return fmtQty(r.unitsPacked); } },
                        { key: 'avgSeconds', label: 'Avg / pack', align: 'right', render: function (r) { return r.avgSeconds ? (r.avgSeconds + 's') : '—'; } },
                        { key: 'wrongSku', label: 'Wrong SKU', align: 'right', render: function (r) { return fmtQty(r.wrongSku); } },
                        { key: 'excess', label: 'Excess', align: 'right', render: function (r) { return fmtQty(r.excess); } },
                        { key: 'a', label: '', render: function (r) { return btn('Scan detail', function () { drill(r); }); } }
                    ], items, { empty: 'No packing sessions yet.' }));
                }, function (err) { host.textContent = ''; toast((err && err.message) || 'Could not load performance.', 'bad'); });
            }
            function drill(r) {
                api('/performance/scans?username=' + encodeURIComponent(r.username) + '&limit=50').then(function (d) {
                    var body = h('div');
                    body.appendChild(tbl([
                        { key: 'at', label: 'When', render: function (x) { return fmtDate(x.at); } },
                        { key: 'orderRef', label: 'Order' },
                        { key: 'result', label: 'Read' },
                        { key: 'barcode', label: 'Scanned', render: function (x) { return x.barcode || '—'; } },
                        { key: 'scannedSku', label: 'Resolved SKU', render: function (x) { return x.scannedSku || '—'; } },
                        { key: 'acknowledged', label: 'Acked', render: function (x) { return x.acknowledged ? 'yes' : 'no'; } }
                    ], d.items || [], { empty: 'No rejected reads — clean packing.' }));
                    modal({ title: r.username + ' · rejected reads', body: body });
                }, function (err) { toast((err && err.message) || 'Could not load the scan detail.', 'bad'); });
            }
            load();
        }

        // ── Users and roles (§17) — the SAME hub_operators roster ──────────
        function mountUsers(container) {
            var lead = h('div', { class: 'wms-note', text: 'These are the existing Hub operator accounts. WMS does not create a second login — it only assigns a WMS role and an access state. Changing either takes effect on the operator’s next request. The approval PIN is a second factor for four-eyes approvals only: it never replaces the Hub password for signing in.' });
            container.appendChild(lead);
            var card = h('div', { class: 'ict-card' });
            var host = h('div');
            card.appendChild(host); container.appendChild(card);
            var matrixBtn = btn('Permission matrix', function () { showMatrix(); });
            card.insertBefore(matrixBtn, host);
            function load() {
                host.textContent = 'Loading…';
                api('/users').then(function (d) {
                    var items = d.items || [];
                    state._users = items;
                    host.textContent = '';
                    host.appendChild(tbl([
                        { key: 'username', label: 'Operator' },
                        { key: 'name', label: 'Name', render: function (r) { return r.name || '—'; } },
                        { key: 'role', label: 'WMS role', render: function (r) { return r.role + (r.roleLabel ? (' · ' + r.roleLabel) : ''); } },
                        { key: 'status', label: 'WMS access' },
                        { key: 'isActive', label: 'Hub account', render: function (r) { return r.isActive === false ? 'disabled' : 'enabled'; } },
                        // §9.6: a supervisor approves with a PIN of their own, and the
                        // email is the second half of that attestation. Both are shown
                        // for everyone; only the operator themselves can set them.
                        { key: 'pin', label: 'Approval', render: function (r) {
                            return h('span', { class: 'wms-muted', text: (r.hasApprovalPin ? 'PIN set' : 'uses Hub password')
                                + (r.contactEmail ? (' · ' + r.contactEmail) : ' · no email on file') });
                        } },
                        { key: 'a', label: '', render: function (r) {
                            var wrap = h('span');
                            if (d.me && r.username === d.me) wrap.appendChild(btn('Set approval PIN', function () { setPin(r, load); }));
                            if (!can(state.caps, 'users.manage')) return wrap.childNodes.length ? wrap : '—';
                            wrap.appendChild(btn('Change role', function () { changeRole(r, load); }));
                            wrap.appendChild(btn(r.status === 'Active' ? 'Deactivate' : 'Reactivate', function () { changeStatus(r, load); }));
                            return wrap;
                        } }
                    ], items, { empty: 'No operators on the roster.' }));
                }, function (err) { host.textContent = ''; toast((err && err.message) || 'Could not load the roster.', 'bad'); });
            }
            // Self-service only: the route ignores any name but yours, proves who you
            // are with your current password or PIN, and never echoes a secret back.
            function setPin(r, refresh) {
                formModal({ title: 'Your approval credentials', fields: [
                    { key: 'currentSecret', label: 'Current Hub password (or your PIN)', type: 'password', required: true, hint: 'Proves this is you. It is verified and then forgotten.' },
                    { key: 'secret', label: 'New approval PIN', type: 'password', hint: '6–128 characters, and it must not be your Hub password. Once set, only this PIN can approve exceptions.' },
                    { key: 'email', label: 'WMS contact email', type: 'email', hint: 'Stored on your operator record for the approval trail. Hub login does not read it.' }
                ], submit: function (v) {
                    return api('/users/pin', { method: 'POST', body: { currentSecret: v.currentSecret, secret: v.secret || null, email: v.email || null } })
                        .then(function (res) { toast(res.pinChanged ? 'Approval PIN set. Use it for four-eyes approvals.' : 'Contact details saved.'); refresh(); });
                } });
            }
            function changeRole(r, refresh) {
                api('/roles').then(function (m) {
                    formModal({ title: 'WMS role · ' + r.username, fields: [
                        { key: 'role', label: 'Role', type: 'select', required: true, options: (m.roles || []).map(function (x) { return { value: x, label: (m.labels && m.labels[x]) || x }; }), value: r.role, hint: 'The last active admin cannot be demoted.' }
                    ], submit: function (v) {
                        return api('/users/role', { method: 'POST', body: { username: r.username, role: v.role } }).then(function () { toast(r.username + ' is now a ' + v.role + '.'); refresh(); });
                    } });
                }, function (err) { toast((err && err.message) || 'Could not load the roles.', 'bad'); });
            }
            function changeStatus(r, refresh) {
                var next = r.status === 'Active' ? 'Inactive' : 'Active';
                formModal({ title: (next === 'Inactive' ? 'Deactivate ' : 'Reactivate ') + r.username, danger: next === 'Inactive', fields: [
                    { key: 'confirm', label: 'Type ' + next.toUpperCase() + ' to confirm', required: true, hint: next === 'Inactive' ? 'They lose WMS access on their very next request.' : '' }
                ], submit: function (v) {
                    if (String(v.confirm).toUpperCase() !== next.toUpperCase()) return Promise.reject(new Error('Confirmation does not match.'));
                    return api('/users/status', { method: 'POST', body: { username: r.username, status: next } }).then(function () { toast(r.username + ' ' + next.toLowerCase() + '.'); refresh(); });
                } });
            }
            function showMatrix() {
                api('/roles').then(function (m) {
                    var perms = (m.matrix || []);
                    var roles = m.roles || [];
                    var cols = [{ key: 'permission', label: 'Capability' }].concat(roles.map(function (role) { return { key: role, label: role, align: 'center' }; }));
                    var rows = perms.map(function (p) {
                        var row = { permission: p.permission };
                        roles.forEach(function (role) { row[role] = (p.granted || []).indexOf(role) !== -1 ? '✓' : '—'; });
                        return row;
                    });
                    var body = h('div');
                    body.appendChild(h('p', { class: 'wms-muted', text: 'Grants are defined in code and printed here — this screen assigns roles, it cannot edit permissions.' }));
                    body.appendChild(tbl(cols, rows, { empty: 'No capabilities defined.' }));
                    modal({ title: 'WMS permission matrix', body: body });
                }, function (err) { toast((err && err.message) || 'Could not load the matrix.', 'bad'); });
            }
            load();
        }

        // ── Integrations (§14, §19) — actual status only ───────────────────
        function mountIntegrations(container) {
            var STATE_UI = {
                live_verified: { text: 'LIVE VERIFIED', cls: 'ok' },
                credentials_present: { text: 'Credentials present — not live-verified', cls: 'warn' },
                not_configured: { text: 'Not configured', cls: 'bad' },
                mock_backend: { text: 'MOCK backend — no real storage', cls: 'warn' },
                probe_failed: { text: 'Probe failed', cls: 'bad' }
            };
            var card = h('div', { class: 'ict-card' });
            var note = h('div', { class: 'wms-note' });
            var host = h('div');
            card.appendChild(note); card.appendChild(host); container.appendChild(card);
            function load() {
                host.textContent = 'Loading…';
                api('/integrations').then(function (d) {
                    var items = d.items || [];
                    state._integrations = items;
                    note.textContent = 'Checked ' + fmtDate(d.checkedAt) + '. This screen reports what the environment actually holds — it never claims a handshake it did not perform.';
                    host.textContent = '';
                    host.appendChild(tbl([
                        { key: 'name', label: 'Integration' },
                        { key: 'state', label: 'Status', render: function (r) {
                            var ui = STATE_UI[r.state] || { text: r.state, cls: 'muted' };
                            return h('span', { class: 'wms-state ' + ui.cls, text: ui.text });
                        } },
                        { key: 'missingEnv', label: 'Missing variables', render: function (r) { return (r.missingEnv && r.missingEnv.length) ? r.missingEnv.join(', ') : '—'; } },
                        { key: 'detail', label: 'Detail', render: function (r) { return r.detail || r.note || '—'; } }
                    ], items, { empty: 'No integrations described.' }));
                    var r2 = items.filter(function (x) { return /R2/.test(x.name); })[0];
                    if (r2 && r2.backend === 'mock') {
                        host.appendChild(h('div', { class: 'wms-note', text: 'Packing video is running on the mock backend. Parts are recorded and hashed, but no bytes are stored. Set WMS_VIDEO_STORAGE=r2 plus the four WMS_R2_* variables in Render, then re-test one real staging upload before relying on evidence.' }));
                    }
                    host.appendChild(btn('Refresh', function () { load(); }));
                }, function (err) { host.textContent = ''; toast((err && err.message) || 'Could not read integration status.', 'bad'); });
            }
            load();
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
            config: mountSettings,
            locations: mountLocations,
            receiving: mountReceiving,
            qc: mountQc,
            transfers: mountTransfers,
            adjustments: mountAdjustments,
            'purchase-orders': mountPurchaseOrders,
            manufacturers: mountManufacturers,
            'demand-events': mountDemandEvents,
            audit: mountAudit,
            station: mountStation,
            exceptions: mountExceptions,
            videos: mountVideos,
            performance: mountPerformance,
            users: mountUsers,
            integrations: mountIntegrations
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

        function navigate(id, query) {
            query = query || null;
            if (location && ('hash' in location)) {
                var qs = query ? Object.keys(query).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(query[k]); }).join('&') : '';
                var next = '#/' + id + (qs ? ('?' + qs) : '');
                if (location.hash !== next) { location.hash = next; }
            }
            // Set the active route BEFORE rebuilding the sidebar: buildSidebar marks
            // is-active off state.routeId, so doing it after renderRoute (which used
            // to be the only setter) highlighted the PREVIOUS screen — the confirmed
            // off-by-one bug (Dashboard content, Locations highlighted).
            state.routeId = id;
            state.routeQuery = query || {};
            buildSidebar(state.caps);
            renderRoute(id);
        }

        function onHashChange() {
            var id = parseHash(location.hash);
            if (!id) { id = defaultRouteId(state.caps); }
            var q = parseHashQuery(location.hash);
            // navigate() already painted this route; skip the echo so a click does not
            // double-render. Back/forward to a different hash (route or filter) re-renders.
            var sameQuery = JSON.stringify(q) === JSON.stringify(state.routeQuery || {});
            if (id && (id !== state.routeId || !sameQuery)) { state.routeId = id; state.routeQuery = q; buildSidebar(state.caps); renderRoute(id); }
        }

        function boot(opts) {
            opts = opts || {};
            if (!doc) return Promise.resolve(state);
            return detectCaps().then(function () {
                state.booted = true;
                bindLegacyToggle();
                // hashchange fires on window, not on the Location object (a Location is
                // not an EventTarget, so location.addEventListener is undefined). Binding
                // to `location` meant Back/Forward changed the URL but never re-rendered
                // the screen (§2). Bind to the window and keep the listener idempotent so
                // a re-boot never double-subscribes.
                if (win && win.addEventListener && !state._hashBound) {
                    win.addEventListener('hashchange', onHashChange);
                    state._hashBound = true;
                }
                var initial = opts.route || parseHash(location && location.hash) || defaultRouteId(state.caps);
                if (initial) navigate(initial, opts.route ? null : parseHashQuery(location && location.hash));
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
            var title = doc.getElementById('inventoryTitle');
            var wmsOn = mode === 'wms';
            if (app) app.hidden = !wmsOn;
            legacy.forEach(function (el) { el.style.display = wmsOn ? 'none' : ''; });
            // §5 naming: the new system is OFFCOMFRT Warehouse OS; the old one is
            // only ever shown as Legacy Inventory Control Tower (a rollback path).
            if (btn) {
                btn.textContent = wmsOn ? 'Legacy Inventory Control Tower' : 'OFFCOMFRT Warehouse OS';
                btn.setAttribute('data-mode', wmsOn ? 'wms' : 'legacy');
            }
            if (title) title.textContent = wmsOn ? 'OFFCOMFRT Warehouse OS' : 'Legacy Inventory Control Tower';
            state.mode = mode;
            // §2 Refresh: remember the opt-in so a reload of a WMS deep link returns
            // to the Warehouse OS instead of dropping to the legacy tower. Written on
            // an explicit toggle only; restored (guarded by a live token) in wireToggle.
            try { if (storage) storage.setItem('wmsMode', mode); } catch (e) {}
            if (wmsOn && !state.booted) boot();
            if (wmsOn && !state.routeId) onHashChange();
            // §2 Refresh (deep-link): the shell renders inside #inventoryView, which the
            // hub keeps hidden until the operator opens Inventory. A restored session calls
            // setMode('wms') before that happens, so the Warehouse OS was present in the DOM
            // but invisible (0 height). Reveal it through the hub's own entry point so nav
            // highlighting stays correct, then boot the route. Guarded so fake-DOM tests and
            // the legacy path are untouched: only runs in a real browser with an inventory
            // trigger, and never when the view is already open.
            if (wmsOn) {
                try {
                    var iv = doc && doc.getElementById && doc.getElementById('inventoryView');
                    if (iv && iv.style && iv.style.display !== 'block') {
                        var invBtn = doc.getElementById && doc.getElementById('inventoryBtn');
                        if (invBtn && typeof invBtn.click === 'function' && typeof win.showInventoryView === 'function') {
                            invBtn.click();
                        } else if (typeof win.showInventoryView === 'function') {
                            win.showInventoryView();
                        }
                    }
                } catch (e) {}
            }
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
                // §2/§4: a real tile with an existing, permitted destination is a link;
                // n/a tiles and metrics without a clean screen stay static (no fake filter).
                var nav = !!(t.link && !t.unavailable && isPermitted(state.caps, ROUTE_BY_ID[t.link.route]));
                var cell = h('div', { class: 'ict-kpi' + (t.severity ? ' is-' + t.severity : '') + (nav ? ' is-link' : '') });
                if (nav) { cell.setAttribute('role', 'button'); cell.setAttribute('tabindex', '0'); cell.setAttribute('data-nav', t.link.route); }
                cell.appendChild(h('div', { class: 'ict-kpi-value', text: t.value }));
                cell.appendChild(h('div', { class: 'ict-kpi-label', text: t.label }));
                if (nav) {
                    (function (target) {
                        var go = function () { navigate(target.route, target.query || null); };
                        cell.addEventListener('click', go);
                        cell.addEventListener('keydown', function (e) { if (e && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); go(); } });
                    })(t.link);
                }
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
            parseHash: parseHash, parseHashQuery: parseHashQuery, capsFromMatrix: capsFromMatrix,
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
        parseHash: parseHash, parseHashQuery: parseHashQuery, capsFromMatrix: capsFromMatrix,
        esc: esc, uuid: uuid, fmtDate: fmtDate, fmtMoney: fmtMoney,
        createWms: createWms
    };
});
