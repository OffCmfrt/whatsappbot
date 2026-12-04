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
        { id: 'dashboard', label: 'Dashboard', group: 'Overview', gate: 'reports.view', implemented: false },
        { id: 'products', label: 'Products and SKUs', group: 'Catalogue', gate: 'catalog.view', implemented: false },
        { id: 'labels', label: 'Barcode labels', group: 'Catalogue', gate: 'labels.print', implemented: false, note: 'phase2-ui-gap' },
        { id: 'receiving', label: 'Receiving', group: 'Warehouse', gate: 'inward.receive', implemented: false },
        { id: 'qc', label: 'Returns QC', group: 'Warehouse', gate: 'qc.decide', implemented: false },
        { id: 'locations', label: 'Locations', group: 'Warehouse', gate: 'any', implemented: false },
        { id: 'transfers', label: 'Transfers', group: 'Warehouse', gate: 'stock.transfer', implemented: false },
        { id: 'counts', label: 'Stock counts', group: 'Warehouse', gate: 'count.run', implemented: true },
        { id: 'adjustments', label: 'Adjustments', group: 'Warehouse', gate: 'adjustment.request', implemented: false },
        { id: 'orders', label: 'Orders', group: 'Orders and packing', gate: 'any', implemented: false },
        { id: 'exchanges', label: 'Exchanges', group: 'Orders and packing', gate: 'any', implemented: false },
        { id: 'station', label: 'Packing station', group: 'Orders and packing', gate: 'pack.orders', implemented: false },
        { id: 'exceptions', label: 'Exceptions', group: 'Orders and packing', gate: 'pack.supervise', implemented: false },
        { id: 'videos', label: 'Packing videos', group: 'Orders and packing', gate: 'video.view', implemented: false },
        { id: 'forecast', label: 'Forecast and reorder', group: 'Planning', gate: 'forecast.edit', implemented: false },
        { id: 'purchase-orders', label: 'Purchase orders', group: 'Planning', gate: 'po.edit', implemented: false },
        { id: 'manufacturers', label: 'Manufacturers', group: 'Planning', gate: 'po.edit', implemented: false },
        { id: 'demand-events', label: 'Demand events', group: 'Planning', gate: 'forecast.edit', implemented: false },
        { id: 'reports', label: 'Reports', group: 'Insight', gate: 'reports.view', implemented: false },
        { id: 'performance', label: 'Packer performance', group: 'Insight', gate: 'reports.view', implemented: false },
        { id: 'audit', label: 'Audit log', group: 'Insight', gate: 'audit.view', implemented: false },
        { id: 'users', label: 'Users and roles', group: 'Admin', gate: 'users.manage', implemented: false },
        { id: 'config', label: 'Settings', group: 'Admin', gate: 'config.edit', implemented: false },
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

        var SCREENS = {
            counts: mountCounts
            // dashboard/products/orders/exchanges/forecast/reports/config land in
            // Phase 4B–4D; until then their routes are implemented:false and this
            // map has no entry, so a visit falls through to the honest unavailable
            // panel instead of a stub.
        };

        function renderRoute(id) {
            var container = doc.getElementById('wmsMain');
            if (!container) return;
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
