// ============================================================================
// OFFCOMFRT — STOCK ROOM (Manual Inventory & Bulk Inventory-In)
// Part of the Inventory Control Tower in Shoppers Hub.
// Premium manual inventory management with memory-smart state persistence,
// sortable tables, and CSP-safe delegated event handling.
// ============================================================================
(function () {
    'use strict';

    /* ── helpers (shared with ICT) ── */
    const esc = (s) => (typeof window.escapeHtml === 'function')
        ? window.escapeHtml(s)
        : String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const num = (n) => Number(n || 0).toLocaleString('en-IN');
    const inr = (n) => '\u20B9' + Math.round(n || 0).toLocaleString('en-IN');
    const fmtDate = (d) => new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
    const fmtDateTime = (d) => new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    const pill = (tone, label) => `<span class="ict-pill ict-tone-${tone}"><span class="ict-pill-dot"></span>${esc(label)}</span>`;
    const STAT_TONE = { ok: 'healthy', reorder: 'attention', zero: 'critical' };

    /* ── state (persists across tab switches — memory smart) ── */
    const SR = {
        inventory: [],
        allInventory: [],  // full dataset loaded once, filtered client-side
        summary: null,
        adjustments: [],
        loaded: false,        // has data been fetched at least once?
        loading: false,
        filter: '',
        categoryFilter: '',
        statusFilter: '',     // '' | 'reorder' | 'zero'
        sortKey: 'product_name',
        sortDir: 'asc',
        page: 0,
        pageSize: 25,
        bulkItems: [],
        bulkSearch: '',       // retained so a rebuild does not discard the operator's query
        bulkReference: '',
        bulkNotes: '',
        bulkOutMode: false,   // false = Bulk In (add), true = Bulk Out (subtract)
        bulkPushShopify: localStorage.getItem('srBulkPushShopify') === '1', // mirror bulk moves to Shopify (lands on Projected)
        bulkPickOpen: false,  // is the SKU picker panel meant to be visible?
        bulkPickQuery: null,  // last painted query, so a new search restarts the paging
        bulkPickLimit: 50,    // picker lines painted per page; the rest stays one click away
        bulkShopify: {},      // sku_key -> Shopify listing info, or null when the SKU is not listed
        bulkShopifyBusy: false,
        loadingPromise: Promise.resolve(),
    };

    /* ── API ── */
    const getToken = () => localStorage.getItem('authToken') || '';
    const authHeaders = () => ({ 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' });

    async function apiFetch(url, opts = {}) {
        const res = await fetch(url, { ...opts, headers: { ...authHeaders(), ...(opts.headers || {}) } });
        if (res.status === 401) { localStorage.removeItem('authToken'); localStorage.removeItem('hubIdentity'); window.location.reload(); throw new Error('Session expired'); }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
    }

    /* ── data loading (only fetches when needed) ── */
    function loadInventory(force = false) {
        // A second caller has to wait for the fetch in flight, not resolve against whatever the
        // snapshot happened to hold a moment ago — that is how the bulk picker opened with an
        // empty list while the request that fills it was still running.
        if (SR.loading) return SR.loadingPromise.then(() => loadInventory(force));
        if (SR.loaded && !force) return Promise.resolve(); // memory smart — skip if already loaded
        SR.loading = true;
        SR.loadingPromise = apiFetch('/api/admin/inventory/manual')
            .then((data) => {
                SR.allInventory = data.items || []; // full dataset for client-side filtering
                SR.summary = data.summary || {};
                SR.loaded = true;
            })
            .catch((e) => {
                console.error('Stock Room: load failed', e);
                // Keep the last good snapshot. Clearing it would empty both the table and the
                // bulk picker on one blip, and the operator cannot tell that from having no stock.
                // Say so instead, since the numbers on screen are now known to be stale.
                if ((SR.allInventory || []).length) showToast('Refresh failed — showing the last loaded stock figures', 'error');
                SR.loaded = false;
            })
            .finally(() => {
                SR.loading = false;
                applyFiltersAndRender();
            });
        return SR.loadingPromise;
    }

    /* ── client-side filter + sort + render (instant, no API call) ── */
    function applyFiltersAndRender() {
        let items = SR.allInventory || [];
        // Same folded token match as the bulk picker, so a product that is findable in one box is
        // findable in the other — the sheet stores "SLUB  FULL SLEEVE" with a doubled space and no
        // operator types that.
        const tokens = srFold(SR.filter).split(' ').filter(Boolean);
        if (tokens.length) {
            items = items.filter(i => tokens.every(t => srSearchHay(i).includes(t)));
        }
        if (SR.categoryFilter) {
            items = items.filter(i => i.category === SR.categoryFilter);
        }
        if (SR.statusFilter === 'reorder') {
            items = items.filter(i => i.quantity > 0 && i.quantity <= (i.reorder_level || 0));
        } else if (SR.statusFilter === 'zero') {
            items = items.filter(i => i.quantity === 0);
        }
        SR.inventory = items;
        SR.page = 0;
        renderTable();
    }

    async function loadAdjustments() {
        try {
            const data = await apiFetch('/api/admin/inventory/adjustments?limit=50');
            SR.adjustments = data.adjustments || [];
        } catch (e) { console.error('Stock Room: adjustments load failed', e); }
    }

    async function refreshAll() {
        SR.loaded = false;
        await loadInventory(true);
        await loadAdjustments();
    }

    /* ── sync from Shopify (legacy quick import — superseded by the workbench) ── */
    async function syncFromShopify() {
        if (!window.confirm('Import new products from Shopify?\n\nThis will add any products from Shopify that are not already in your manual inventory.\n\nExisting items will not be modified.\n\nFor quantity sync in both directions use the Shopify Sync workbench.')) return;
        
        try {
            showToast('Syncing products from Shopify...', 'info');
            const result = await apiFetch('/api/admin/inventory/sync-from-shopify', { method: 'POST' });
            
            if (result.success) {
                showToast(`✓ ${result.message}`, 'success');
                // Refresh the inventory to show new items
                SR.loaded = false;
                await loadInventory(true);
                await loadAdjustments();
            } else {
                showToast(result.error || 'Sync failed', 'error');
            }
        } catch (e) {
            console.error('Shopify sync error:', e);
            showToast('Sync failed: ' + e.message, 'error');
        }
    }

    /* ════════════════════════════════════════════════════════════════════════
       SHOPIFY SYNC WORKBENCH — two-way bulk sync
       Pull  : Shopify → Stock Room (compare, select, batched apply)
       Push  : Stock Room → Shopify (rate-limited background job + polling)
       Bulk In/Out can mirror to Shopify directly (toggle): Shopify is set to
       the Projected figures, not shifted by our local delta.
       ════════════════════════════════════════════════════════════════════ */
    const SW = {
        built: false,
        tab: 'pull',            // pull | push | history
        busy: false,            // a plan/apply/push action is in flight
        pull: { plan: null, mode: 'match', force: false, selected: new Set(), filter: 'diff', search: '', page: 0 },
        push: { plan: null, selected: new Set(), filter: 'diff', search: '', page: 0, job: null, jobId: null, timer: null },
        history: { runs: [], loaded: false },
        lastResult: null,       // { kind, html } rendered under the controls
        readiness: null,        // { known, pushEnabled, missingScopes, fixSteps } from /scopes
    };

    const SW_API = '/api/admin/inventory/shopify-sync';
    const SW_PAGE = 100;

    // apiFetch that also surfaces structured error bodies (409 push-in-flight)
    async function apiFetchFull(url, opts = {}) {
        const res = await fetch(url, { ...opts, headers: { ...authHeaders(), ...(opts.headers || {}) } });
        if (res.status === 401) { localStorage.removeItem('authToken'); localStorage.removeItem('hubIdentity'); window.location.reload(); throw new Error('Session expired'); }
        let json = null;
        try { json = await res.json(); } catch (_) { /* non-JSON */ }
        return { ok: res.ok, status: res.status, json };
    }

    function injectSyncModal() {
        if (document.getElementById('srSyncModal')) return;
        const div = document.createElement('div');
        div.id = 'srSyncModal';
        div.className = 'sr-bulk-modal-overlay';
        div.innerHTML = `
            <div class="sr-bulk-modal sw-modal">
                <div class="sr-bulk-modal-header">
                    <h3>Shopify Inventory Sync</h3>
                    <button class="sr-bulk-close" data-sw="close">&times;</button>
                </div>
                <div class="sw-tabs">
                    <button class="sw-tab" data-sw="tab" data-tab="pull">⬇ Pull from Shopify</button>
                    <button class="sw-tab" data-sw="tab" data-tab="push">⬆ Push to Shopify</button>
                    <button class="sw-tab" data-sw="tab" data-tab="history">History</button>
                </div>
                <div class="sw-body" id="swBody"><div class="sr-loading"><div class="inv-spinner"></div><span>Loading…</span></div></div>
            </div>`;
        document.body.appendChild(div);
        div.addEventListener('click', (e) => { if (e.target === div) closeSyncWorkbench(); });
        SW.built = true;
    }

    function openSyncWorkbench(tab = 'pull', opts = {}) {
        injectSyncModal();
        const m = document.getElementById('srSyncModal');
        if (m) m.style.display = 'flex';
        SW.tab = tab;
        swSyncTabChrome();
        if (opts.pushJobId) { swEnsureReadiness(false); swRender(); swAttachPushJob(opts.pushJobId); return; }
        if (tab === 'history') { if (!SW.history.loaded) swLoadHistory(); else swRender(); }
        else {
            const side = SW[tab];
            if (tab === 'push') swEnsureReadiness(false);
            if (opts.forcePlan || !side.plan) swFetchPlan(tab, !!opts.forcePlan);
            else swRender();
        }
    }

    function closeSyncWorkbench() {
        const m = document.getElementById('srSyncModal');
        if (m) m.style.display = 'none';
        swStopPolling();
    }

    function swStopPolling() {
        if (SW.push.timer) { clearInterval(SW.push.timer); SW.push.timer = null; }
    }

    function swSyncTabChrome() {
        document.querySelectorAll('#srSyncModal .sw-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === SW.tab));
    }

    /* ── Shopify write access probe ── */
    // A missing write_inventory scope makes every SKU in a push fail the same
    // way, minutes after the job starts, so ask Shopify what this app may
    // actually write and explain it in the panel instead.
    async function swEnsureReadiness(force) {
        if (SW.readiness && !force) return SW.readiness;
        try {
            const data = await apiFetch(`${SW_API}/scopes${force ? '?force=1' : ''}`);
            if (data && data.success) SW.readiness = data.pushReadiness || null;
        } catch (e) {
            // Unknown readiness must never block the workbench — the server
            // still preflights before a push, so this is only a missing hint.
        }
        swRender();
        return SW.readiness;
    }

    function swPushBlocked() {
        return !!(SW.readiness && SW.readiness.known && !SW.readiness.pushEnabled);
    }

    function swRenderAccessBanner() {
        if (!swPushBlocked()) return '';
        const r = SW.readiness;
        return `<div class="sw-access-block">
            <div class="sw-access-title">⛔ Shopify pushes are blocked — the app lacks the ${(r.missingScopes || []).join(', ') || 'write_inventory'} scope</div>
            <ol class="sw-access-steps">${(r.fixSteps || []).map(s => `<li>${esc(s)}</li>`).join('')}</ol>
            <div class="sw-access-foot">
                <span class="ict-muted">Reading stock still works — only hub → Shopify writes are refused. Pull stays available.</span>
                <button class="ict-chip" data-sw="scopes-recheck" ${SW.busy ? 'disabled' : ''}>Re-check access</button>
            </div>
        </div>`;
    }

    /* ── plan fetch ── */
    async function swFetchPlan(direction, force) {
        SW.busy = true;
        swRender();
        try {
            const body = direction === 'push'
                ? { direction, force: !!force }
                : { direction, mode: SW.pull.mode, force: !!force };
            const res = await apiFetchFull(`${SW_API}/plan`, { method: 'POST', body: JSON.stringify(body) });
            if (!res.ok || !res.json?.success) throw new Error(res.json?.error || `HTTP ${res.status}`);
            SW[direction].plan = res.json.plan;
            if (res.json.plan.pushReadiness) SW.readiness = res.json.plan.pushReadiness;
            if (res.json.warning) SW.lastResult = { kind: 'warn', html: esc(res.json.warning) };
            // A push preselects ONLY what the hub changed since the last push that
            // wrote anything. Preselecting the whole diff is how one intended +40
            // edit became 134 SKUs overwritten on the live store, 107 of them to 0.
            // A pull keeps the full diff — importing Shopify's numbers cannot destroy
            // storefront stock.
            const actionableRows = res.json.plan.rows.filter(r => swActionable(direction, r.action));
            const preferred = direction === 'push' ? actionableRows.filter(r => r.recent) : actionableRows;
            SW[direction].selected = new Set(preferred.map(r => r.sku_key));
            if (direction === 'push' && actionableRows.length && !preferred.length && !SW.lastResult) {
                SW.lastResult = { kind: 'warn', html: res.json.plan.pushWindow?.sinceIso
                    ? `${actionableRows.length} SKU(s) differ from Shopify, but none of them were changed in the Stock Room since the last push — so nothing is preselected. Tick what you meant to send, or Pull if Shopify is the side that is right.`
                    : `${actionableRows.length} SKU(s) differ from Shopify. Nothing is preselected because no push has written to this store before — tick exactly the SKUs you mean to send.` };
            }
            SW[direction].page = 0;
        } catch (e) {
            SW.lastResult = { kind: 'error', html: `Plan failed: ${esc(e.message)}` };
        }
        SW.busy = false;
        swRender();
    }

    function swActionable(direction, action) {
        return direction === 'pull'
            ? (action === 'add' || action === 'update' || action === 'fill')
            : (action === 'increase' || action === 'decrease');
    }

    function swFilteredRows(direction) {
        const side = SW[direction];
        let rows = side.plan ? side.plan.rows : [];
        const f = side.filter;
        if (direction === 'pull') {
            if (f === 'diff') rows = rows.filter(r => swActionable('pull', r.action));
            else if (f === 'adds') rows = rows.filter(r => r.action === 'add');
            else if (f === 'dups') rows = rows.filter(r => r.action === 'blocked_duplicate');
            else if (f === 'down') rows = rows.filter(r => r.action === 'update' && r.delta < 0);
            else if (f === 'hubonly') rows = side.plan.hubOnly || [];
        } else {
            if (f === 'diff') rows = rows.filter(r => swActionable('push', r.action));
            else if (f === 'up') rows = rows.filter(r => r.action === 'increase');
            else if (f === 'down') rows = rows.filter(r => r.action === 'decrease');
            else if (f === 'unmatched') rows = rows.filter(r => r.action === 'no_match' || r.action === 'no_inv_item' || r.action === 'blocked_duplicate');
        }
        const q = (side.search || '').toLowerCase();
        if (q) rows = rows.filter(r =>
            (r.product_name || '').toLowerCase().includes(q) ||
            (r.sku_key || '').toLowerCase().includes(q) ||
            (r.size || '').toLowerCase().includes(q));
        return rows;
    }

    /* ── pull apply ── */
    async function swApplyPull() {
        const rows = (SW.pull.plan?.rows || []).filter(r => SW.pull.selected.has(r.sku_key) && swActionable('pull', r.action));
        if (rows.length === 0) { showToast('Nothing selected to pull', 'info'); return; }
        if (!window.confirm(`Pull ${rows.length} SKU(s) from Shopify into the Stock Room?\n\nHub quantities will be set to Shopify's current stock.`)) return;
        SW.busy = true;
        swRender();
        try {
            const res = await apiFetchFull(`${SW_API}/pull/apply`, { method: 'POST', body: JSON.stringify({ rows, mode: SW.pull.mode }) });
            if (!res.ok || !res.json?.success) throw new Error(res.json?.error || `HTTP ${res.status}`);
            const d = res.json;
            SW.lastResult = { kind: 'ok', html: `Pulled ${d.added} new · ${d.updated} updated · ${num(d.unitsDelta)} units net${d.blocked_duplicates ? ` · ${d.blocked_duplicates} skipped as duplicate rows of SKUs already in the hub` : ''}${d.failures?.length ? ` · ${d.failures.length} failed` : ''}` };
            SR.loaded = false;
            await loadInventory(true);
            await loadAdjustments();
            SW.pull.plan = null; // quantities changed — force recompare on next look
        } catch (e) {
            SW.lastResult = { kind: 'error', html: `Pull failed: ${esc(e.message)}` };
        }
        SW.busy = false;
        swRender();
    }

    // Impact of the current selection, measured from the plan the server built.
    // The server re-measures against live levels before writing; this exists so
    // the button can never offer "Push 138 SKU(s)" without saying what it removes.
    function swPushImpact(direction) {
        const side = SW[direction];
        const rows = (side?.plan?.rows || [])
            .filter(r => side.selected.has(r.sku_key) && swActionable(direction, r.action));
        return {
            skus: rows.length,
            added: rows.reduce((s, r) => s + (r.delta > 0 ? r.delta : 0), 0),
            removed: rows.reduce((s, r) => s + (r.delta < 0 ? -r.delta : 0), 0),
            clears: rows.filter(r => r.action === 'decrease' && r.hub_qty === 0 && r.shopify_qty > 0).length,
        };
    }

    /* ── push job ── */
    async function swStartPush(acknowledgeRemoval) {
        const keys = [...SW.push.selected];
        if (keys.length === 0) { showToast('Nothing selected to push', 'info'); return; }
        const imp = swPushImpact('push');
        const warn = imp.removed
            ? `\n\n⚠ This REMOVES ${num(imp.removed)} units from Shopify${imp.clears ? ` and clears ${imp.clears} SKU(s) the hub holds at 0` : ''}. If Shopify is the side that is right, close this and Pull instead.`
            : '';
        if (!window.confirm(`Push ${keys.length} SKU(s) to Shopify?\n\nShopify stock will be set to the hub quantity for those SKUs.${warn}\n\nThis runs in the background at Shopify's rate limit (~2 writes/sec).`)) return;
        SW.busy = true;
        swRender();
        try {
            const res = await apiFetchFull(`${SW_API}/push/start`, { method: 'POST', body: JSON.stringify({ sku_keys: keys, acknowledgeRemoval: !!acknowledgeRemoval }) });
            const d = res.json || {};
            if (res.status === 409 && d.jobId) { swAttachPushJob(d.jobId); SW.busy = false; swRender(); return; }
            if (d.code === 'shopify_push_needs_ack') {
                // Measured against live levels, so this number replaces whatever the
                // client estimated. Removing storefront stock needs a typed yes.
                const ii = d.impact || {};
                const typed = window.prompt(
                    `${d.error || 'This push removes Shopify stock.'}\n\nType REMOVE to write ${num(ii.skus_up || 0)} increase(s) and ${num(ii.skus_down || 0)} decrease(s).`,
                    '');
                if (typed && typed.trim().toUpperCase() === 'REMOVE') { SW.busy = false; return swStartPush(true); }
                SW.lastResult = { kind: 'warn', html: `Stopped before writing anything: ${esc(d.error || 'confirmation required')}` };
                SW.busy = false; swRender(); return;
            }
            if (res.status === 403 && d.code === 'shopify_scope_missing') {
                // Server refused before writing anything — show the steps, not a
                // generic failure, and remember the answer for the banner.
                SW.readiness = d.pushReadiness || { known: true, pushEnabled: false, missingScopes: d.missingScopes, fixSteps: d.fixSteps };
                SW.lastResult = { kind: 'error', html: `Push not started: ${esc(d.error || 'missing Shopify write inventory scope')}` };
                showToast('Shopify refused the push — missing write_inventory scope', 'error');
                SW.busy = false; swRender(); return;
            }
            if (!res.ok || !d.success) throw new Error(d.error || `HTTP ${res.status}`);
            if (d.unmatched?.length) SW.lastResult = { kind: 'warn', html: `${d.unmatched.length} hub SKU(s) had no Shopify match and were skipped${d.duplicates?.length ? ` · ${d.duplicates.length} more were duplicate rows of a SKU already pushed` : ''}` };
            if (d.total === 0 || d.status === 'done') {
                SW.lastResult = { kind: 'ok', html: `Nothing to push — Shopify already holds the hub quantity for all ${keys.length} selected SKU(s)` };
                SW.busy = false; swRender(); return;
            }
            swAttachPushJob(d.jobId);
        } catch (e) {
            SW.lastResult = { kind: 'error', html: `Push failed to start: ${esc(e.message)}` };
            SW.busy = false;
            swRender();
            return;
        }
        SW.busy = false;
        swRender();
    }

    function swAttachPushJob(jobId) {
        SW.push.jobId = jobId;
        swStopPolling();
        SW.push.timer = setInterval(async () => {
            try {
                const data = await apiFetchFull(`${SW_API}/jobs/${jobId}`);
                if (!data.ok) throw new Error(data.json?.error || `HTTP ${data.status}`);
                SW.push.job = data.json.job;
                SW.busy = SW.push.job.status === 'running';
                swRender();
                if (['done', 'cancelled', 'failed'].includes(SW.push.job.status)) {
                    swStopPolling();
                    SW.push.plan = null; // Shopify moved — force fresh compare
                    SW.history.loaded = false;
                    const j = SW.push.job;
                    // "done" with zero writes is a problem, not a success
                    const tone = j.status === 'done' && (j.succeeded > 0 || j.total === 0)
                        ? 'success' : 'error';
                    const tail = j.error ? ` — ${j.error}`
                        : (j.status === 'done' && j.succeeded === 0 && j.total > 0) ? ' — nothing was written'
                          : '';
                    showToast(`Shopify push ${j.status}: ${j.succeeded}/${j.total} SKU(s) written${tail}`, tone);
                    // A scope refusal mid-job means the grant was lost or never
                    // applied — refresh the probe so the banner explains it.
                    if (j.error && /merchant approval|scope/i.test(j.error)) swEnsureReadiness(true);
                }
            } catch (e) {
                swStopPolling();
                SW.lastResult = { kind: 'error', html: `Lost contact with the push job: ${esc(e.message)}` };
                swRender();
            }
        }, 1500);
        // first paint without waiting a tick
        apiFetchFull(`${SW_API}/jobs/${jobId}`).then(data => {
            if (data.ok && data.json?.job) { SW.push.job = data.json.job; swRender(); }
        }).catch(() => {});
    }

    async function swCancelPush() {
        if (!SW.push.jobId) return;
        try { await apiFetch(`${SW_API}/jobs/${SW.push.jobId}/cancel`, { method: 'POST' }); showToast('Cancellation requested', 'info'); } catch (e) { showToast('Cancel failed: ' + e.message, 'error'); }
    }

    /* ── history ── */
    async function swLoadHistory() {
        SW.history.loading = true;
        swRender();
        try {
            const data = await apiFetch(`${SW_API}/runs?limit=30`);
            SW.history.runs = data.runs || [];
            SW.history.loaded = true;
        } catch (e) {
            SW.lastResult = { kind: 'error', html: `History failed: ${esc(e.message)}` };
        }
        SW.history.loading = false;
        swRender();
    }

    /* ── render ── */
    const swPill = (action) => {
        const map = {
            add: ['healthy', 'NEW'], fill: ['info', 'FILL'], update: ['attention', 'CHANGE'],
            equal: ['', 'EQUAL'], out_of_scope: ['', 'SKIP'], hub_only: ['attention', 'HUB ONLY'],
            blocked_duplicate: ['critical', 'DUPLICATE ROW'],
            increase: ['healthy', 'INCREASE'], decrease: ['critical', 'DECREASE'],
            no_match: ['critical', 'NO SHOPIFY MATCH'], no_inv_item: ['attention', 'UNTRACKED'],
        };
        const [tone, label] = map[action] || ['', action];
        return tone ? pill(tone, label) : `<span class="ict-muted">${esc(label)}</span>`;
    };

    function swDeltaCell(delta) {
        if (delta == null) return '<span class="ict-muted">—</span>';
        if (delta === 0) return '<span class="ict-muted">0</span>';
        return `<span class="${delta > 0 ? 'ict-healthy-text' : 'ict-critical-text'}" style="font-weight:600">${delta > 0 ? '+' : ''}${num(delta)}</span>`;
    }

    function swRender() {
        const body = document.getElementById('swBody');
        if (!body) return;
        swSyncTabChrome();
        if (SW.busy && !SW[SW.tab]) return;
        if (SW.tab === 'history') { body.innerHTML = swRenderHistory(); return; }
        const side = SW[SW.tab];
        const isPull = SW.tab === 'pull';
        const jobRunning = !isPull && SW.push.job && SW.push.job.status === 'running';

        if (SW.busy && !side.plan) { body.innerHTML = `<div class="sr-loading"><div class="inv-spinner"></div><span>${isPull ? 'Comparing with Shopify catalog…' : 'Reading Shopify stock levels…'}</span></div>`; return; }

        const stats = side.plan?.stats;
        const rows = swFilteredRows(SW.tab);
        const totalPages = Math.max(1, Math.ceil(rows.length / SW_PAGE));
        const pageRows = rows.slice(side.page * SW_PAGE, side.page * SW_PAGE + SW_PAGE);
        const selCount = (side.plan?.rows || []).filter(r => side.selected.has(r.sku_key) && swActionable(SW.tab, r.action)).length;
        const impact = isPull ? null : swPushImpact('push');

        const chips = isPull
            ? [['diff', 'Differences'], ['adds', 'New in Shopify'], ['dups', 'Duplicate rows'], ['down', 'Decreases'], ['hubonly', 'Hub only'], ['all', 'All']]
            : [['diff', 'Differences'], ['up', 'Increases'], ['down', 'Decreases'], ['unmatched', 'Unmatched'], ['all', 'All']];

        body.innerHTML = `
            <div class="sw-controls">
                ${isPull ? `
                    <select class="ict-input sw-mode-select" id="swMode">
                        <option value="match" ${side.mode === 'match' ? 'selected' : ''}>Match Shopify everywhere</option>
                        <option value="fill_zero" ${side.mode === 'fill_zero' ? 'selected' : ''}>Fill zero-stock SKUs only</option>
                        <option value="new_only" ${side.mode === 'new_only' ? 'selected' : ''}>Import new products only</option>
                    </select>` : `
                    <div class="sw-warn">${'⚠️ Writes to Shopify: the hub quantity replaces whatever Shopify holds — a hub 0 clears that SKU on the storefront.'}</div>`}
                <label class="sw-force"><input type="checkbox" id="swForce" ${side.force ? 'checked' : ''}> Refresh Shopify data</label>
                <button class="btn sw-recompute-btn" data-sw="recompute" ${SW.busy ? 'disabled' : ''}>${side.plan ? 'Re-compare' : 'Compare with Shopify'}</button>
                <span class="ict-toolbar-count">${selCount} selected</span>
            </div>
            ${stats ? `
                <div class="sw-stats">
                    <span>${num(stats.diff_rows ?? (stats.increase + stats.decrease))} differ</span>
                    ${isPull ? `<span>+${num(stats.adds ?? stats.add ?? 0)} new</span>`
                             : `<span title="SKUs the Stock Room changed since the last push">${num(stats.recent_diffs ?? 0)} changed here</span>`}
                    <span>Hub ${num(stats.units_hub)} u</span>
                    <span>Shopify ${num(stats.units_shopify ?? 0)} u</span>
                    ${isPull
                        ? `<span class="${stats.net_delta >= 0 ? 'ict-healthy-text' : 'ict-critical-text'}">Net ${stats.net_delta >= 0 ? '+' : ''}${num(stats.net_delta)}</span>`
                        : `<span class="ict-healthy-text">+${num(stats.units_added ?? 0)} u onto Shopify</span>
                           <span class="${stats.units_removed ? 'ict-critical-text' : 'ict-muted'}"${stats.will_clear ? ' title="SKUs the hub holds at 0 — pushing them clears them on the storefront"' : ''}>−${num(stats.units_removed ?? 0)} u off Shopify${stats.will_clear ? ` · clears ${num(stats.will_clear)}` : ''}</span>`}
                    <span class="ict-muted">as of ${new Date(side.plan.generatedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</span>
                </div>` : ''}
            ${SW.lastResult ? `<div class="sw-result sw-result-${SW.lastResult.kind}">${SW.lastResult.html}</div>` : ''}
            ${isPull ? '' : swRenderAccessBanner()}
            ${jobRunning || (SW.push.job && !isPull) ? swRenderJobProgress() : ''}
            ${side.plan ? `
                <div class="sw-filters">
                    ${chips.map(([k, l]) => `<button class="ict-chip ${side.filter === k ? 'active' : ''}" data-sw="filter" data-key="${k}">${l}</button>`).join('')}
                    <input type="text" class="ict-input sw-search" id="swSearch" placeholder="Filter by product, SKU, size…" value="${esc(side.search)}">
                    ${isPull || !stats ? '' : `<button class="ict-chip" data-sw="select-recent" ${stats.recent_diffs ? '' : 'disabled'} title="Hub rows edited since the last push">Only my changes (${num(stats.recent_diffs ?? 0)})</button>`}
                    <button class="ict-chip" data-sw="select-all">Select all shown</button>
                    <button class="ict-chip" data-sw="clear-sel">Clear</button>
                </div>` : ''}
            <div class="sw-table-wrap">
                <table class="ict-table">
                    <thead><tr>
                        <th style="width:34px"></th><th>Product</th><th>Size</th><th>SKU</th>
                        <th class="ict-th-right">${isPull ? 'Hub' : 'Shopify'}</th>
                        <th class="ict-th-right">${isPull ? 'Shopify' : 'Hub'}</th>
                        <th class="ict-th-right">Δ</th><th>Action</th>
                    </tr></thead>
                    <tbody>
                        ${pageRows.length === 0 ? `<tr><td colspan="8"><div class="ict-empty">${side.plan ? 'Nothing in this view — try another filter or re-compare.' : 'Click “Compare with Shopify” to build the diff.'}</div></td></tr>`
                            : pageRows.map(r => swRenderRow(r, isPull)).join('')}
                    </tbody>
                </table>
            </div>
            ${rows.length > SW_PAGE ? `<div class="ict-pagination">
                <button class="ict-chip ${side.page <= 0 ? 'disabled' : ''}" data-sw="page" data-dir="-1" ${side.page <= 0 ? 'disabled' : ''}>← Prev</button>
                <span class="ict-page-info">Page ${side.page + 1} of ${totalPages}</span>
                <button class="ict-chip ${side.page >= totalPages - 1 ? 'disabled' : ''}" data-sw="page" data-dir="1" ${side.page >= totalPages - 1 ? 'disabled' : ''}>Next →</button>
            </div>` : ''}
            <div class="sw-footer">
                <button class="btn btn-outline" data-sw="close">Close</button>
                ${isPull ? `
                    <button class="btn sw-apply-btn" data-sw="apply-pull" ${selCount === 0 || SW.busy ? 'disabled' : ''}>${'⬇ Pull ' + selCount + ' SKU(s) into Stock Room'}</button>`
                : `
                    <button class="btn sr-confirm-bulk-btn sw-push-btn" data-sw="push-start" ${selCount === 0 || SW.busy || jobRunning || swPushBlocked() ? 'disabled' : ''} ${swPushBlocked() ? 'title="Shopify app is missing the write_inventory scope"' : ''}>${'⬆ Push ' + selCount + ' SKU(s) to Shopify' + (impact && impact.removed ? ` · removes ${num(impact.removed)} u` : '')}${impact && impact.clears ? ` · clears ${num(impact.clears)}` : ''}</button>`}
            </div>`;
    }

    function swRenderRow(r, isPull) {
        const side = SW[SW.tab];
        const canPick = swActionable(SW.tab, r.action);
        const checked = side.selected.has(r.sku_key) ? 'checked' : '';
        const hub = r.hub_qty == null ? '<span class="ict-muted">—</span>' : num(r.hub_qty);
        const shop = r.shopify_qty == null ? '<span class="ict-muted">—</span>' : num(r.shopify_qty);
        // The one case that has actually hurt the store: hub empty, Shopify loaded.
        const clears = !isPull && r.action === 'decrease' && r.hub_qty === 0 && r.shopify_qty > 0;
        return `<tr class="${canPick && r.delta !== 0 && r.delta !== null ? (r.delta > 0 ? 'sw-row-up' : 'sw-row-down') : ''}${clears ? ' sw-row-clears' : ''}">
            <td>${canPick ? `<input type="checkbox" data-sw="row-toggle" data-sku="${esc(r.sku_key)}" ${checked}>` : ''}</td>
            <td class="sr-product">${esc(r.product_name)}${clears ? ' <span class="sw-clears" title="The hub holds 0 for this SKU — pushing would clear it on the storefront">clears on Shopify</span>' : ''}${r.recent && !isPull ? ' <span class="sw-recent" title="Changed in the Stock Room since the last push">edited here</span>' : ''}</td>
            <td class="ict-muted">${esc(r.size || '—')}</td>
            <td class="ict-mono ict-muted"><code>${esc(r.sku_key)}</code></td>
            <td class="ict-num">${isPull ? hub : shop}</td>
            <td class="ict-num">${isPull ? shop : hub}</td>
            <td class="ict-num">${swDeltaCell(r.delta)}</td>
            <td>${swPill(r.action)}${r.matched_via === 'sku' ? ' <span class="ict-muted" title="matched on the variant SKU code">via SKU</span>' : ''}</td>
        </tr>`;
    }

    function swRenderJobProgress() {
        const job = SW.push.job;
        if (!job) return '';
        const pct = job.total ? Math.round((job.done / job.total) * 100) : 100;
        const eta = job.status === 'running' && job.total ? ` · ~${Math.ceil((job.total - job.done) * 0.6)}s left` : '';
        const failed = (job.results || []).filter(r => !r.ok);
        // A job can finish "done" having written nothing: every SKU skipped as
        // already equal, or the whole run aborted by Shopify. Never paint that
        // green — say which happened.
        const wroteNothing = job.status !== 'running' && job.total > 0 && job.succeeded === 0;
        const banner = job.error
            ? `<div class="sw-job-error">⚠ ${esc(job.error)}${job.abortedRemaining ? ` — the remaining ${job.abortedRemaining} SKU(s) were not attempted.` : ''}</div>`
            : wroteNothing
              ? `<div class="sw-job-error">Nothing was written. All ${job.total} SKU(s) were already equal on Shopify (${job.skipped || 0} skipped) — if that is wrong, Shopify stock is not being read; check the Shopify connection and re-open the compare.</div>`
              : '';
        return `<div class="sw-job">
            <div class="sw-job-head">
                <span>Push job <code>${esc(job.id)}</code> — ${esc(job.status)}</span>
                <span>${job.done}/${job.total} SKU(s) · ${job.succeeded} written · ${job.failed} failed${eta}</span>
                ${job.status === 'running' ? `<button class="ict-chip" data-sw="push-cancel">Cancel</button>`
                  : failed.length ? `<button class="ict-chip" data-sw="push-retry">Retry ${failed.length} failed</button>` : ''}
            </div>
            <div class="sw-progress"><div class="sw-progress-fill${wroteNothing ? ' sw-progress-empty' : ''}" style="width:${pct}%"></div></div>
            ${banner}
            ${failed.length ? `<div class="sw-job-fails">${failed.slice(-8).map(f => `✗ ${esc(f.product_name || f.sku_key)} (${esc(f.size)}) — ${esc(f.error || 'failed')}`).join('<br>')}</div>` : ''}
        </div>`;
    }

    function swRenderHistory() {
        if (SW.history.loading) return `<div class="sr-loading"><div class="inv-spinner"></div><span>Loading history…</span></div>`;
        const runs = SW.history.runs || [];
        return `
            <div class="sw-controls">
                <button class="ict-chip" data-sw="hist-refresh">Refresh</button>
                <span class="ict-toolbar-count">${runs.length} run(s)</span>
            </div>
            <div class="sw-table-wrap">
                <table class="ict-table">
                    <thead><tr><th>When</th><th>Direction</th><th>Mode</th><th>Status</th><th class="ict-th-right">SKUs</th><th class="ict-th-right">Applied</th><th class="ict-th-right">Failed</th><th class="ict-th-right">Δ units</th><th>By</th><th>Reference</th></tr></thead>
                    <tbody>${runs.length === 0 ? '<tr><td colspan="10"><div class="ict-empty">No sync runs recorded yet.</div></td></tr>'
                        : runs.map(rn => `<tr>
                            <td class="ict-muted">${rn.started_at ? fmtDateTime(rn.started_at) : fmtDateTime(rn.created_at || new Date())}</td>
                            <td>${pill(rn.direction === 'pull' ? 'info' : 'attention', rn.direction)}</td>
                            <td class="ict-muted">${esc(rn.mode || '—')}</td>
                            <td>${pill(rn.status === 'done' ? 'healthy' : rn.status === 'running' ? 'info' : 'critical', rn.status)}</td>
                            <td class="ict-num">${num(rn.skus_total)}</td>
                            <td class="ict-num">${num(rn.skus_applied)}</td>
                            <td class="ict-num ${rn.skus_failed ? 'ict-critical-text' : ''}">${num(rn.skus_failed)}</td>
                            <td class="ict-num">${rn.units_delta >= 0 ? '+' : ''}${num(rn.units_delta)}</td>
                            <td class="ict-muted">${esc(rn.performed_by || '—')}</td>
                            <td class="ict-mono ict-muted">${esc(rn.reference || '—')}</td>
                        </tr>`).join('')}</tbody>
                </table>
            </div>`;
    }

    /* ── workbench delegated events ── */
    document.addEventListener('click', (e) => {
        const el = e.target.closest('[data-sw]');
        if (!el) return;
        const action = el.dataset.sw;
        if (action === 'close') { closeSyncWorkbench(); return; }
        if (action === 'tab') { openSyncWorkbench(el.dataset.tab); return; }
        if (!document.getElementById('srSyncModal') || document.getElementById('srSyncModal').style.display === 'none') return;

        if (action === 'recompute') {
            const side = SW[SW.tab] || SW.pull;
            side.force = document.getElementById('swForce')?.checked || false;
            SW[SW.tab].plan = null;
            swFetchPlan(SW.tab, side.force);
        } else if (action === 'filter') {
            SW[SW.tab].filter = el.dataset.key; SW[SW.tab].page = 0; swRender();
        } else if (action === 'page') {
            const side = SW[SW.tab];
            side.page = Math.max(0, side.page + (parseInt(el.dataset.dir, 10) || 0));
            swRender();
        } else if (action === 'select-all') {
            swFilteredRows(SW.tab).filter(r => swActionable(SW.tab, r.action)).forEach(r => SW[SW.tab].selected.add(r.sku_key));
            swRender();
        } else if (action === 'select-recent') {
            // "what I changed here" — the selection the operator usually means
            SW[SW.tab].selected = new Set((SW[SW.tab].plan?.rows || [])
                .filter(r => swActionable(SW.tab, r.action) && r.recent).map(r => r.sku_key));
            swRender();
        } else if (action === 'clear-sel') {
            SW[SW.tab].selected.clear(); swRender();
        } else if (action === 'apply-pull') {
            swApplyPull();
        } else if (action === 'push-start') {
            swStartPush();
        } else if (action === 'push-cancel') {
            swCancelPush();
        } else if (action === 'push-retry') {
            const failed = (SW.push.job?.results || []).filter(r => !r.ok).map(r => r.sku_key);
            if (failed.length) { SW.push.selected = new Set(failed); swStartPush(); }
        } else if (action === 'hist-refresh') {
            swLoadHistory();
        } else if (action === 'scopes-recheck') {
            SW.busy = true; swRender();
            swEnsureReadiness(true).then(r => {
                SW.busy = false;
                if (r && r.known) {
                    showToast(r.pushEnabled ? 'Shopify write access confirmed' : `Still missing: ${(r.missingScopes || []).join(', ') || 'write_inventory'}`, r.pushEnabled ? 'success' : 'error');
                } else {
                    showToast('Could not re-check Shopify scopes', 'error');
                }
                swRender();
            });
        }
    });

    document.addEventListener('change', (e) => {
        const cb = e.target.closest('[data-sw="row-toggle"]');
        if (cb) {
            const sku = cb.dataset.sku;
            if (cb.checked) SW[SW.tab].selected.add(sku); else SW[SW.tab].selected.delete(sku);
            // update count only — full re-render would steal focus
            const cnt = document.querySelector('.sw-controls .ict-toolbar-count');
            if (cnt) cnt.textContent = `${(SW[SW.tab].plan?.rows || []).filter(r => SW[SW.tab].selected.has(r.sku_key) && swActionable(SW.tab, r.action)).length} selected`;
            const applyBtn = document.querySelector('[data-sw="apply-pull"], [data-sw="push-start"]');
            if (applyBtn) applyBtn.disabled = !SW[SW.tab].selected.size || SW.busy || (SW.tab === 'push' && swPushBlocked());
            return;
        }
        if (e.target.id === 'swMode') { SW.pull.mode = e.target.value; SW.pull.plan = null; swFetchPlan('pull', SW.pull.force); }
    });

    document.addEventListener('input', (e) => {
        if (e.target.id === 'swSearch') {
            clearTimeout(e.target._swDeb);
            e.target._swDeb = setTimeout(() => {
                const keep = document.activeElement === e.target;
                SW[SW.tab].search = e.target.value; SW[SW.tab].page = 0;
                swRenderTableOnly();
                if (keep) { const s = document.getElementById('swSearch'); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } }
            }, 200);
        }
    });

    // re-render just the table + footer count on search/page (keeps focus)
    function swRenderTableOnly() {
        const body = document.getElementById('swBody');
        if (!body || SW.tab === 'history') { swRender(); return; }
        // simple approach: full re-render but restore focus via the input handler above
        swRender();
    }

    /* ── sorting ── */
    function sortedItems() {
        const items = [...SR.inventory];
        const k = SR.sortKey;
        const dir = SR.sortDir === 'asc' ? 1 : -1;
        items.sort((a, b) => {
            let va = a[k], vb = b[k];
            if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
            va = String(va || '').toLowerCase(); vb = String(vb || '').toLowerCase();
            return va.localeCompare(vb) * dir;
        });
        return items;
    }

    function toggleSort(key) {
        if (SR.sortKey === key) SR.sortDir = SR.sortDir === 'asc' ? 'desc' : 'asc';
        else { SR.sortKey = key; SR.sortDir = 'asc'; }
        SR.page = 0;
        renderTable();
    }

    /* ── bulk inventory-in ── */
    // manual_inventory keys rows by sku_key, and the key comes from whatever Shopify
    // called the product — so a "- Copy" product or a renamed handle leaves two rows
    // for one shirt. This is the same normalization the server-side guard uses
    // (src/services/inventoryDupGuard.js): punctuation, case and spacing dropped.
    function srNameSizeKey(name, size) {
        return `${String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '')}|${String(size || '').toUpperCase().replace(/[^A-Z0-9]+/g, '')}`;
    }

    // Newest write wins, quantity only as a tiebreak: the stale twin keeps the number
    // the last report import left on it, so the biggest stock is rarely the real one.
    function srLiveRow(rows) {
        return rows.slice().sort((a, b) => ((Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0))
            || ((Number(b.quantity) || 0) - (Number(a.quantity) || 0)))[0];
    }

    function addToBulk(skuKey) {
        const item = stockRow(skuKey);
        if (!item) return;
        const existing = SR.bulkItems.find(b => b.sku_key === skuKey);
        if (existing) { existing.qty += 1; renderBulkModal(true); return; }
        // One line per shirt: the same product+size already in the cart under another
        // row's key would have the same units counted twice.
        const clash = SR.bulkItems.find(b => srNameSizeKey(b.product_name, b.size) === srNameSizeKey(item.product_name, item.size));
        if (clash) {
            showToast(`${item.product_name} ${item.size} is already listed as ${clash.sku_key}. This SKU is a duplicate row of the same shirt — merge them before using both.`, 'error');
            return;
        }
        SR.bulkItems.push({ sku_key: item.sku_key, product_name: item.product_name, size: item.size, category: item.category, qty: 1 });
        renderBulkModal(true);
    }

    function removeFromBulk(skuKey) { SR.bulkItems = SR.bulkItems.filter(b => b.sku_key !== skuKey); renderBulkModal(false); }

    // sku_key can carry spaces and brackets, so match on the dataset rather than building a selector
    function bulkCell(attr, dataKey, skuKey) {
        return [...document.querySelectorAll(attr)].find(el => el.dataset[dataKey] === skuKey) || null;
    }

    function bulkQtyInput(skuKey) { return bulkCell('[data-sr-bulk-qty]', 'srBulkQty', skuKey); }

    function bulkProjInput(skuKey) { return bulkCell('[data-sr-bulk-proj]', 'srBulkProj', skuKey); }

    // The explanation under a Projected field is owned solely by the entry path, so a background
    // repaint can never erase a message the operator still needs to read.
    function setProjHint(skuKey, text) {
        const hint = bulkCell('[data-sr-bulk-projh]', 'srBulkProjh', skuKey);
        if (hint) hint.textContent = text;
    }

    // The valid Projected window for a row. Bulk Out against zero stock has no reachable target, so
    // both bounds come back null rather than an impossible min > max pair.
    function projBounds(curQty, isOut) {
        if (!isOut) return { min: curQty + 1, max: null };
        return curQty >= 1 ? { min: 0, max: curQty - 1 } : { min: null, max: null };
    }

    // CURRENT must come from the full snapshot, never SR.inventory — that is the toolbar-filtered
    // subset, so any SKU the operator had filtered out would read back as 0 in stock.
    function stockRow(skuKey) {
        return (SR.allInventory || []).find(i => i.sku_key === skuKey) || null;
    }

    function updateBulkQty(skuKey, qty, commit = true) {
        const item = SR.bulkItems.find(b => b.sku_key === skuKey);
        if (!item) return;
        const n = parseInt(String(qty).trim(), 10);
        if (Number.isNaN(n)) {
            // "", "-" or "e" mid-typing — hold position until the field commits
            if (!commit) return;
            item.qty = 1;
        } else {
            let q = Math.max(0, n);
            // In Bulk Out mode, cap at current stock
            if (SR.bulkOutMode) {
                const current = stockRow(skuKey);
                q = Math.min(q, current ? current.quantity : 0);
            }
            item.qty = q;
        }
        // Committing never drops the row — 0 or a cleared field snaps back to 1, removal is the × button's job
        if (commit && item.qty < 1) item.qty = 1;
        refreshBulkDerived();
        if (commit) { const input = bulkQtyInput(skuKey); if (input) input.value = item.qty; }
    }

    // An impossible target leaves qty exactly as it was, puts the last valid Projected back into the
    // field and says why. bulkItems[].qty stays the only stored number either way.
    function revertProjected(skuKey, item, curQty, message) {
        refreshBulkDerived();
        const el = bulkProjInput(skuKey);
        if (el) el.value = SR.bulkOutMode ? curQty - item.qty : curQty + item.qty;
        setProjHint(skuKey, message);
    }

    // Projected is the second entry surface: typing the stock level you want to land on derives the
    // delta. Both endpoints reject quantity <= 0 for the whole batch, so a target that would derive
    // a zero or negative delta is never committed.
    function updateBulkProjected(skuKey, value, commit = true) {
        const item = SR.bulkItems.find(b => b.sku_key === skuKey);
        if (!item) return;
        const current = stockRow(skuKey);
        const curQty = current ? current.quantity : 0;
        const isOut = SR.bulkOutMode;
        const n = parseInt(String(value).trim(), 10);
        if (Number.isNaN(n)) {
            if (!commit) return;                     // cleared or a lone '-', hold position
            revertProjected(skuKey, item, curQty, 'Projected must be a number');
            return;
        }
        const derived = isOut ? curQty - n : n - curQty;
        // Hold while typing: current 78 -> 1200 passes through 1, 12 and 120, all momentarily
        // invalid. Reverting on a keystroke would make the field impossible to use.
        if (derived < 1 || (isOut && n < 0)) {
            if (!commit) return;
            revertProjected(skuKey, item, curQty, isOut
                ? `Projected must be between 0 and ${Math.max(0, curQty - 1)}`
                : `Projected must be at least ${curQty + 1}`);
            return;
        }
        item.qty = derived;
        setProjHint(skuKey, '');
        refreshBulkDerived();
        if (commit) { const el = bulkProjInput(skuKey); if (el) el.value = isOut ? curQty - item.qty : curQty + item.qty; }
    }

    function openBulkModal(outMode = false) { SR.bulkItems = []; SR.bulkSearch = ''; SR.bulkReference = ''; SR.bulkNotes = ''; SR.bulkOutMode = !!outMode; SR.bulkPickOpen = true; SR.bulkPickQuery = null; SR.bulkPickLimit = BULK_PICK_PAGE; SR.bulkShopify = {}; renderBulkModal(true); updateBulkModalChrome(); const m = document.getElementById('srBulkModal'); if (m) m.style.display = 'flex'; refreshBulkSnapshot(); }

    // Stock Room caches its snapshot across tab switches (memory smart), so CURRENT would otherwise
    // show whatever the DB said when the tab first opened. Re-fetch and repaint the cells in place.
    function refreshBulkSnapshot() {
        // Derived cells only — repainting the results panel here would make it reappear over the
        // table on its own. The exception is a panel the operator already opened: a modal brought up
        // during the first fetch must fill in once the rows land instead of sitting on "no SKUs".
        return loadInventory(true).then(() => {
            refreshBulkDerived();
            if (SR.bulkPickOpen) handleBulkSearch(SR.bulkSearch);
        });
    }
    function closeBulkModal() { const m = document.getElementById('srBulkModal'); if (m) m.style.display = 'none'; }

    function updateBulkModalChrome() {
        const modal = document.getElementById('srBulkModal');
        if (!modal) return;
        const isOut = SR.bulkOutMode;
        const h3 = modal.querySelector('.sr-bulk-modal-header h3');
        if (h3) h3.textContent = isOut ? 'Bulk Inventory-Out' : 'Bulk Inventory-In';
        const btn = modal.querySelector('.sr-confirm-bulk-btn');
        if (btn) {
            btn.innerHTML = isOut
                ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M5 12h14"/></svg> Apply Bulk Out`
                : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 5v14M5 12h14"/></svg> Apply Bulk In`;
            btn.classList.toggle('sr-bulk-out-btn', isOut);
            btn.classList.toggle('sr-bulk-in-btn', !isOut);
        }
    }

    function renderBulkModal(focusSearch) {
        const modal = document.getElementById('srBulkModal');
        if (!modal) return;
        const totalItems = SR.bulkItems.length;
        const totalQty = SR.bulkItems.reduce((s, b) => s + b.qty, 0);
        const isOut = SR.bulkOutMode;
        const qtyLabel = isOut ? 'Qty to Remove' : 'Qty to Add';
        const emptyMsg = isOut ? 'No SKUs selected yet. Search above to remove items.' : 'No SKUs selected yet. Search above to add items.';

        modal.querySelector('.sr-bulk-body').innerHTML = `
            <div class="sr-bulk-search">
                <input type="text" id="srBulkSearch" placeholder="Search SKU or product name..." class="sr-bulk-search-input" autocomplete="off" value="${esc(SR.bulkSearch)}">
                <div id="srBulkSearchResults" class="sr-bulk-search-results"></div>
            </div>
            <div class="sr-bulk-selected">
                <div class="sr-bulk-selected-header">
                    <h4>Selected SKUs (${totalItems})</h4>
                    <span class="sr-bulk-total-qty" id="srBulkTotalQty">Total units: ${num(totalQty)}</span>
                </div>
                ${totalItems === 0 ? `
                    <div class="sr-bulk-empty">
                        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.2)" stroke-width="1.5">
                            <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>
                        </svg>
                        <p>${emptyMsg}</p>
                    </div>
                ` : `
                    <table class="sr-bulk-table">
                        <thead><tr><th>Product</th><th>Size</th><th>Current</th><th>${qtyLabel}</th><th>Projected</th><th></th></tr></thead>
                        <tbody>
                            ${SR.bulkItems.map(b => {
                                const current = stockRow(b.sku_key);
                                const curQty = current ? current.quantity : 0;
                                const proj = isOut ? curQty - b.qty : curQty + b.qty;
                                const projClass = proj <= 0 ? ' sr-zero' : proj <= (current?.reorder_level || 0) ? ' sr-reorder' : '';
                                const bounds = projBounds(curQty, isOut);
                                const maxHint = isOut ? `<span class="sr-bulk-max" data-sr-bulk-maxh="${esc(b.sku_key)}" title="Max: ${curQty}">max ${curQty}</span>` : '';
                                return `<tr>
                                    <td class="sr-bulk-product">${esc(b.product_name)}<span class="sr-bulk-sf" data-sr-bulk-sf="${esc(b.sku_key)}"></span></td>
                                    <td class="sr-bulk-size">${esc(b.size)}</td>
                                    <td class="sr-bulk-current" data-sr-bulk-cur="${esc(b.sku_key)}">${num(curQty)}</td>
                                    <td><input type="number" min="1" ${isOut ? `max="${curQty}"` : ''} value="${b.qty}" class="sr-bulk-qty-input" data-sr-bulk-qty="${esc(b.sku_key)}">${maxHint}</td>
                                    <td class="sr-bulk-proj-cell"><input type="number"${bounds.min === null ? '' : ` min="${bounds.min}"`}${bounds.max === null ? '' : ` max="${bounds.max}"`} value="${proj}" class="sr-bulk-projected-input${projClass}" data-sr-bulk-proj="${esc(b.sku_key)}"><span class="sr-bulk-proj-hint" data-sr-bulk-projh="${esc(b.sku_key)}"></span></td>
                                    <td><button class="sr-bulk-remove" data-sr="bulk-remove" data-sku="${esc(b.sku_key)}" title="Remove">&times;</button></td>
                                </tr>`;
                            }).join('')}
                        </tbody>
                    </table>
                `}
            </div>
            <div class="sr-bulk-meta">
                <div class="sr-bulk-field">
                    <label>Reference (optional)</label>
                    <input type="text" id="srBulkRef" placeholder="${isOut ? 'e.g. Damage log, Audit #12' : 'e.g. PO-2026-091, Batch #42'}" value="${esc(SR.bulkReference)}">
                </div>
                <div class="sr-bulk-field">
                    <label>Notes (optional)</label>
                    <input type="text" id="srBulkNotes" placeholder="${isOut ? 'e.g. Damaged goods, Audit correction' : 'e.g. September restock from vendor'}" value="${esc(SR.bulkNotes)}">
                </div>
                <label class="sr-bulk-shopify-toggle">
                    <input type="checkbox" id="srBulkShopify" ${SR.bulkPushShopify ? 'checked' : ''}>
                    Also set Shopify stock to these Projected figures
                    <span class="sr-bulk-shopify-note" id="srBulkShopifyNote"></span>
                </label>
            </div>`;

        const searchInput = modal.querySelector('#srBulkSearch');
        if (searchInput) {
            searchInput.addEventListener('input', (e) => { SR.bulkSearch = e.target.value; SR.bulkPickOpen = true; handleBulkSearch(e.target.value); });
            // The results panel floats over the Selected SKUs table, so a rebuild leaves it closed.
            // Bound to click rather than focus so the programmatic focus() below does not reopen it.
            searchInput.addEventListener('click', () => { SR.bulkPickOpen = true; handleBulkSearch(SR.bulkSearch); });
            searchInput.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') { closeBulkPick(); searchInput.blur(); }
            });
            if (focusSearch) searchInput.focus();
        }
        // Picking a SKU rebuilds the body, which used to wipe the panel and drop the operator back
        // on an empty box mid-pick. Repaint the same query so the rest of the list stays in reach.
        if (SR.bulkPickOpen) handleBulkSearch(SR.bulkSearch);
        checkBulkShopify();
    }

    // Patch only the derived cells in place. A full renderBulkModal() per keystroke rebuilds
    // the table, destroys the focused input and pulls focus back into the search box.
    function refreshBulkDerived() {
        const modal = document.getElementById('srBulkModal');
        if (!modal) return;
        const isOut = SR.bulkOutMode;
        const totalEl = modal.querySelector('#srBulkTotalQty');
        if (totalEl) totalEl.textContent = `Total units: ${num(SR.bulkItems.reduce((s, b) => s + b.qty, 0))}`;
        modal.querySelectorAll('[data-sr-bulk-proj]').forEach(projInput => {
            const skuKey = projInput.dataset.srBulkProj;
            const bulk = SR.bulkItems.find(b => b.sku_key === skuKey);
            if (!bulk) return;
            const current = stockRow(skuKey);
            const curQty = current ? current.quantity : 0;
            const curCell = bulkCell('[data-sr-bulk-cur]', 'srBulkCur', skuKey);
            if (curCell) curCell.textContent = num(curQty);
            if (isOut) {
                const hint = bulkCell('[data-sr-bulk-maxh]', 'srBulkMaxh', skuKey);
                if (hint) { hint.title = `Max: ${curQty}`; hint.textContent = `max ${curQty}`; }
                const input = bulkQtyInput(skuKey);
                if (input) input.setAttribute('max', curQty);
            }
            const proj = isOut ? curQty - bulk.qty : curQty + bulk.qty;
            projInput.className = 'sr-bulk-projected-input' + (proj <= 0 ? ' sr-zero' : proj <= (current?.reorder_level || 0) ? ' sr-reorder' : '');
            // The bounds follow the live CURRENT, so a background stock change keeps the window honest
            const bounds = projBounds(curQty, isOut);
            if (bounds.min === null) projInput.removeAttribute('min'); else projInput.setAttribute('min', bounds.min);
            if (bounds.max === null) projInput.removeAttribute('max'); else projInput.setAttribute('max', bounds.max);
            // Never write into the field the operator is typing in — that is how a caret gets lost.
            // The two entry surfaces are symmetric: typing Qty refreshes Projected, typing Projected
            // refreshes Qty, and a background repaint touches neither while it holds focus.
            if (projInput !== document.activeElement) projInput.value = proj;
            const qtyInput = bulkQtyInput(skuKey);
            if (qtyInput && qtyInput !== document.activeElement) qtyInput.value = bulk.qty;
        });
    }

    // Half the Stock Room ledger has no live Shopify listing — retired colourways
    // and rows keyed from a handle that was later renamed. A bulk move on those
    // used to report "push started" while quietly skipping them, so the mirror
    // now asks which picks resolve to a variant and says so before anything is
    // written. Only runs with the toggle on: editing the ledger alone should not
    // pay for a catalog read.
    function checkBulkShopify(force = false) {
        const modal = document.getElementById('srBulkModal');
        if (!modal || !SR.bulkPushShopify) { paintBulkShopify(); return Promise.resolve(); }
        const pending = SR.bulkItems.filter(b => force || !(b.sku_key in SR.bulkShopify));
        if (SR.bulkShopifyBusy || !pending.length) { paintBulkShopify(); return Promise.resolve(); }
        SR.bulkShopifyBusy = true;
        paintBulkShopify();
        return apiFetch('/api/admin/inventory/shopify-match-check', {
            method: 'POST',
            body: JSON.stringify({ items: pending.map(b => ({ sku_key: b.sku_key, product_name: b.product_name, size: b.size })) })
        }).then((d) => {
            if (!d || d.success === false || d.catalog_available === false) return;
            const matched = d.matched || {};
            pending.forEach(b => { SR.bulkShopify[b.sku_key] = matched[b.sku_key] || null; });
        }).catch(() => {
            // A failed check must not read as "not listed" — drop the answers and
            // let the apply response report the truth afterwards.
            pending.forEach(b => { delete SR.bulkShopify[b.sku_key]; });
        }).finally(() => { SR.bulkShopifyBusy = false; paintBulkShopify(); });
    }

    // Patched in place for the same reason as refreshBulkDerived: a full rebuild
    // mid-edit throws the operator out of the quantity field they are typing in.
    function paintBulkShopify() {
        const modal = document.getElementById('srBulkModal');
        if (!modal) return;
        modal.querySelectorAll('[data-sr-bulk-sf]').forEach(cell => {
            const info = SR.bulkShopify[cell.dataset.srBulkSf];
            cell.className = 'sr-bulk-sf';
            if (!SR.bulkPushShopify || info === undefined) { cell.textContent = ''; return; }
            if (info === null) { cell.textContent = 'no Shopify listing'; cell.className = 'sr-bulk-sf sr-bulk-sf-off'; return; }
            cell.textContent = `Shopify ${num(info.shopify_qty)} · listed`;
            cell.title = `${info.shopify_title}${info.variant_title ? ' · ' + info.variant_title : ''} (matched by ${info.via})`;
        });
        const note = modal.querySelector('#srBulkShopifyNote');
        if (!note) return;
        if (!SR.bulkPushShopify) { note.textContent = ''; return; }
        const checked = SR.bulkItems.filter(b => b.sku_key in SR.bulkShopify);
        const missing = checked.filter(b => SR.bulkShopify[b.sku_key] === null);
        note.textContent = SR.bulkShopifyBusy ? 'checking Shopify listings…'
            : missing.length ? `${missing.length} of ${SR.bulkItems.length} pick(s) have no Shopify listing — they will change the ledger only`
                : checked.length === SR.bulkItems.length && SR.bulkItems.length
                    ? `all ${SR.bulkItems.length} pick(s) map to a live Shopify listing`
                    : '';
    }

    // The picker used to need two characters and then cut the list at 15 lines with no mention of
    // the cut, so a broad query ("001", "wa", "henley") silently reported the first fifteen SKUs in
    // alphabetical order and looked like a missing-item bug. Matching is now token based with
    // punctuation and spacing folded away on both sides — the sheet writes "SLUB  FULL SLEEVE ACID
    // WASH" and "WAFFLE - 001 ( W )", the operator types "slub full sleeve wash" — and every match
    // stays reachable through paging.
    const BULK_PICK_PAGE = 50;

    function srFold(s) {
        return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
    }

    function srSearchHay(i) {
        // spaced form catches words typed in any order, tight form catches "fullsleeve" and a
        // size written inside brackets "(W)".
        const parts = [srFold(i.product_name), srFold(i.sku_key), srFold(i.size)];
        return parts.join(' ') + ' ' + parts.map(p => p.replace(/\s+/g, '')).join(' ');
    }

    function bulkPickMatches(query) {
        const tokens = srFold(query).split(' ').filter(Boolean);
        const already = new Set(SR.bulkItems.map(b => b.sku_key));
        // Collapse duplicate rows before listing: one line per product+size, aimed at the
        // row that is still being written, showing the stock across every row so the
        // operator is never asked to choose between two numbers for the same shirt.
        const groups = new Map();
        for (const i of SR.allInventory || []) {
            if (already.has(i.sku_key)) continue;
            if (tokens.length && !tokens.every(t => srSearchHay(i).includes(t))) continue;
            const k = srNameSizeKey(i.product_name, i.size);
            if (!groups.has(k)) groups.set(k, []);
            groups.get(k).push(i);
        }
        return [...groups.values()]
            .map(rows => ({ row: srLiveRow(rows), rows }))
            .sort((a, b) => String(a.row.product_name).localeCompare(String(b.row.product_name))
                || String(a.row.size).localeCompare(String(b.row.size)));
    }

    function closeBulkPick() {
        SR.bulkPickOpen = false;
        const container = document.getElementById('srBulkSearchResults');
        if (container) container.innerHTML = '';
    }

    function handleBulkSearch(query) {
        const container = document.getElementById('srBulkSearchResults');
        if (!container) return;
        if (!SR.bulkPickOpen) { container.innerHTML = ''; return; }
        // A rebuild for the same query is a pick, not a new search — keep the operator's scroll
        // position so working down a long list does not jump back to the top on every add.
        const keepScroll = SR.bulkPickQuery === query;
        const prevScroll = container.scrollTop;
        // A new query restarts the paging; clicking Show more keeps the operator's place.
        if (SR.bulkPickQuery !== query) { SR.bulkPickQuery = query; SR.bulkPickLimit = BULK_PICK_PAGE; }
        const picks = bulkPickMatches(query);
        const total = picks.length;
        const shown = picks.slice(0, SR.bulkPickLimit);
        const typed = srFold(query);

        if (total === 0) {
            container.innerHTML = `<div class="sr-search-empty">${(SR.allInventory || []).length
                ? 'No matching SKUs found'
                : 'No SKUs loaded — close this box and tap Refresh'}</div>`;
            return;
        }

        const footer = `<div class="sr-search-foot">
            <span>${typed ? `showing ${shown.length} of ${num(total)} matches` : `all ${num(total)} SKUs`} · type to narrow</span>
            ${total > shown.length
                ? `<button type="button" data-sr="bulk-more">show ${num(Math.min(BULK_PICK_PAGE, total - shown.length))} more</button>`
                : ''}
        </div>`;

        container.innerHTML = shown.map(({ row: i, rows }) => {
            const dup = rows.length > 1;
            const totalUnits = rows.reduce((s, r) => s + (Number(r.quantity) || 0), 0);
            const detail = rows.map(r => `${r.sku_key}: ${num(r.quantity)}u`).join('\n');
            return `<div class="sr-search-result" data-sr="bulk-add" data-sku="${esc(i.sku_key)}">
                <span class="sr-search-name">${esc(i.product_name)}</span>
                <span class="sr-search-size">${esc(i.size)}</span>
                ${dup ? `<span class="sr-search-dup" title="${rows.length} rows hold this product + size\n${esc(detail)}\nWrites go to ${esc(i.sku_key)}">⚠ ${rows.length} rows</span>` : ''}
                <span class="sr-search-stock ${totalUnits <= (i.reorder_level || 0) ? 'sr-reorder' : ''}">${num(totalUnits)} in stock</span>
            </div>`;
        }).join('') + footer;
        if (keepScroll) container.scrollTop = prevScroll;
    }

    async function confirmBulkIn() {
        if (SR.bulkItems.length === 0) return;
        const isOut = SR.bulkOutMode;
        const totalQty = SR.bulkItems.reduce((s, b) => s + b.qty, 0);
        const verb = isOut ? 'REMOVE' : 'ADD';
        const endpoint = isOut ? '/api/admin/inventory/bulk-out' : '/api/admin/inventory/bulk-in';
        const label = isOut ? 'Bulk Inventory-Out' : 'Bulk Inventory-In';

        // Resolve the Shopify side first so the confirmation can name the picks
        // that will not reach the storefront.
        await checkBulkShopify(true);
        const unlinked = SR.bulkItems.filter(b => SR.bulkShopify[b.sku_key] === null);
        if (!window.confirm(`Confirm ${label}\n\n${SR.bulkItems.length} SKU(s) · ${totalQty} total units\nReference: ${SR.bulkReference || 'None'}${SR.bulkPushShopify ? `\n\n＋ Shopify stock will be set to the Projected figures.${unlinked.length ? `\n\n⚠ ${unlinked.length} pick(s) have no live Shopify listing and will change the ledger only:\n${unlinked.slice(0, 6).map(b => `${b.product_name} ${b.size}`).join('\n')}${unlinked.length > 6 ? ' …' : ''}` : ''}` : ''}`)) return;
        const pickNames = {};
        SR.bulkItems.forEach(b => { pickNames[b.sku_key] = `${b.product_name} ${b.size}`; });
        try {
            const result = await apiFetch(endpoint, {
                method: 'POST',
                body: JSON.stringify({
                    items: SR.bulkItems.map(b => ({ sku_key: b.sku_key, product_name: b.product_name, size: b.size, category: b.category, quantity: b.qty })),
                    reference: SR.bulkReference || null, notes: SR.bulkNotes || null, performed_by: 'hub_operator',
                    sync_shopify: !!SR.bulkPushShopify
                })
            });
            if (result.success) {
                const redirects = Array.isArray(result.redirected) ? result.redirected : [];
                showToast(`${isOut ? 'Bulk-out' : 'Bulk-in'} complete: ${result.processed} SKU(s), ${totalQty} units ${isOut ? 'removed' : 'added'}${redirects.length ? ` · ${redirects.length} landed on the live row instead of a duplicate` : ''}`, 'success');
                closeBulkModal();
                SR.loaded = false;
                await loadInventory(true);
                await loadAdjustments();
                // Shopify mirror feedback — open the workbench on the live job
                const ss = result.shopify_sync;
                if (ss && ss.queued && ss.total > 0) {
                    showToast(`Shopify push started for ${ss.total} SKU(s) — track progress in Shopify Sync`, 'info');
                    openSyncWorkbench('push', { pushJobId: ss.jobId });
                } else if (ss && ss.alreadyRunning) {
                    showToast('A Shopify push is already running — bulk deltas will need a manual push afterwards', 'error');
                } else if (ss && ss.scopeMissing) {
                    showToast('Shopify push skipped — app is missing the write_inventory scope (see Shopify Sync → Push)', 'error');
                } else if (ss && ss.error) {
                    showToast(`Shopify mirror failed: ${ss.error}`, 'error');
                } else if (ss && ss.queued === false && ss.total === 0) {
                    showToast('Shopify: nothing matched for the push (SKUs not in catalog)', 'error');
                }
                // "Push started for 6 SKUs" is not the whole story when 14 picks were
                // skipped on purpose — name them so the gap is not discovered later.
                if (ss && Array.isArray(ss.unmatched) && ss.unmatched.length) {
                    const names = ss.unmatched.slice(0, 4).map(k => pickNames[k] || k).join(', ');
                    showToast(`${ss.unmatched.length} pick(s) had no Shopify listing (${names}${ss.unmatched.length > 4 ? ', …' : ''}) — ledger only`, 'error');
                }
                if (ss && Array.isArray(ss.duplicates) && ss.duplicates.length) {
                    showToast(`${ss.duplicates.length} pick(s) were second rows for a listing already pushed — only the live row writes Shopify`, 'error');
                }
            } else { showToast(result.error || `${label} failed`, 'error'); }
        } catch (e) { showToast(`${label} failed: ` + e.message, 'error'); }
    }

    /* ── toast ── */
    function showToast(message, type = 'info') {
        const existing = document.querySelector('.sr-toast'); if (existing) existing.remove();
        const toast = document.createElement('div');
        toast.className = `sr-toast sr-toast-${type}`;
        toast.textContent = message;
        toast.style.cssText = `position:fixed;bottom:24px;right:24px;z-index:9999;padding:14px 24px;border-radius:8px;font-size:13px;font-weight:500;font-family:'Inter',sans-serif;letter-spacing:0.3px;background:${type === 'success' ? '#0d3' : type === 'error' ? '#e33' : '#555'};color:#fff;box-shadow:0 8px 24px rgba(0,0,0,0.4);animation:sr-toast-in 0.3s ease;`;
        document.body.appendChild(toast);
        setTimeout(() => toast.remove(), 4000);
    }

    /* ── sort arrow helper ── */
    const sortArrow = (key) => {
        if (SR.sortKey !== key) return '<span class="ict-sort-arrow">⇅</span>';
        return `<span class="ict-sort-arrow ${SR.sortDir}">${SR.sortDir === 'asc' ? '↑' : '↓'}</span>`;
    };
    const sortTh = (label, key) => `<th class="ict-th" data-sr="sort" data-key="${key}">${esc(label)}${sortArrow(key)}</th>`;

    /* ── inline reorder point edit ── */
    function reorderCell(i) {
        // Reorder point is editable in place: new products used to sit at 0 with no
        // editor in the hub, so they never showed a threshold and the REORDER pill /
        // Needs Reorder filter could not see them.
        return `<td class="ict-num sr-reorder-cell"><input type="number" min="0" step="1" class="sr-reorder-input" data-sr-reorder="${esc(i.sku_key)}" value="${Number(i.reorder_level) || 0}" aria-label="Reorder point for ${esc(i.product_name)} ${esc(i.size)}" title="Reorder point — edit and press Enter to save"></td>`;
    }

    async function updateReorderLevel(skuKey, rawValue, input) {
        const item = stockRow(skuKey);
        const current = item ? (Number(item.reorder_level) || 0) : 0;
        const next = parseInt(String(rawValue).trim(), 10);
        if (!Number.isFinite(next) || next < 0 || next === current) {
            if (input) input.value = current;
            return;
        }
        if (input) input.disabled = true;
        try {
            const res = await apiFetch(`/api/admin/inventory/manual/${encodeURIComponent(skuKey)}/reorder-level`, {
                method: 'PATCH',
                body: JSON.stringify({ reorder_level: next }),
            });
            if (!res || res.success === false) throw new Error((res && res.error) || 'Save failed');
            const targetKey = (res && res.sku_key) || skuKey;
            const target = stockRow(targetKey) || stockRow(skuKey);
            if (target) target.reorder_level = next;
            // Below Reorder card must follow the edit without a full refetch
            SR.summary = {
                ...(SR.summary || {}),
                reorder_needed: (SR.allInventory || []).filter(i => (Number(i.quantity) || 0) <= (Number(i.reorder_level) || 0)).length,
            };
            const main = document.getElementById('srMain');
            const statVals = main ? main.querySelectorAll('.ict-stat-value') : [];
            if (statVals.length >= 3) statVals[2].textContent = num(SR.summary.reorder_needed || 0);
            showToast(`Reorder point for ${item ? `${item.product_name} (${item.size})` : skuKey} set to ${num(next)}`, 'success');
            renderTable();
        } catch (e) {
            if (input) { input.value = current; input.disabled = false; }
            showToast('Reorder point not saved: ' + e.message, 'error');
        }
    }

    /* ── render table only (preserves toolbar & input focus) ── */
    function renderTable() {
        const main = document.getElementById('srMain');
        if (!main) return;
        const card = main.querySelector('.ict-card-flush');
        if (!card) { render(); return; } // first load — do full render

        const items = sortedItems();
        const total = items.length;
        const pageStart = SR.page * SR.pageSize;
        const pageRows = items.slice(pageStart, pageStart + SR.pageSize);
        const totalPages = Math.max(1, Math.ceil(total / SR.pageSize));

        card.innerHTML = `
            <div class="ict-table-wrap">
                <table class="ict-table">
                    <thead><tr>
                        ${sortTh('Product', 'product_name')}
                        ${sortTh('Category', 'category')}
                        ${sortTh('Size', 'size')}
                        <th>SKU Code</th>
                        ${sortTh('Stock', 'quantity', 'right')}
                        ${sortTh('Reorder', 'reorder_level', 'right')}
                        <th>Status</th>
                        ${sortTh('Updated', 'updated_at')}
                    </tr></thead>
                    <tbody>
                        ${pageRows.length === 0 ? `<tr><td colspan="8"><div class="ict-empty">No inventory items match these filters.</div></td></tr>` : pageRows.map(i => {
                            const isZero = i.quantity === 0;
                            const needsReorder = !isZero && i.quantity <= i.reorder_level;
                            const status = isZero ? pill('critical', 'ZERO') : needsReorder ? pill('attention', 'REORDER') : pill('healthy', 'OK');
                            return `<tr class="${isZero ? 'sr-row-zero' : needsReorder ? 'sr-row-reorder' : ''}">
                                <td class="sr-product">${esc(i.product_name)}</td>
                                <td class="ict-muted">${esc(i.category || '—')}</td>
                                <td class="ict-muted">${esc(i.size)}</td>
                                <td class="ict-mono ict-muted"><code>${esc(i.sku_key)}</code></td>
                                <td class="ict-num ict-strong ${isZero ? 'ict-critical-text' : needsReorder ? 'ict-tone-attention' : ''}">${num(i.quantity)}</td>
                                ${reorderCell(i)}
                                <td>${status}</td>
                                <td class="ict-muted">${i.updated_at ? fmtDate(i.updated_at) : '—'}</td>
                            </tr>`;
                        }).join('')}
                    </tbody>
                </table>
            </div>
            ${total > SR.pageSize ? `<div class="ict-pagination">
                <button class="ict-chip ${SR.page <= 0 ? 'disabled' : ''}" data-sr="page" data-dir="-1" ${SR.page <= 0 ? 'disabled' : ''}>← Prev</button>
                <span class="ict-page-info">Page ${SR.page + 1} of ${totalPages}</span>
                <button class="ict-chip ${SR.page >= totalPages - 1 ? 'disabled' : ''}" data-sr="page" data-dir="1" ${SR.page >= totalPages - 1 ? 'disabled' : ''}>Next →</button>
            </div>` : ''}`;

        // Update the matching count in toolbar
        const countEl = main.querySelector('.ict-toolbar-count');
        if (countEl) countEl.textContent = `${num(total)} matching`;
    }

    /* ── update dynamic content only (preserves toolbar & input focus) ── */
    function updateContent() {
        const main = document.getElementById('srMain');
        if (!main) return;
        // If shell not built yet, do full render
        if (!main.querySelector('.ict-toolbar')) { render(); return; }

        const s = SR.summary || {};
        const items = sortedItems();
        const total = items.length;
        const pageStart = SR.page * SR.pageSize;
        const pageRows = items.slice(pageStart, pageStart + SR.pageSize);
        const totalPages = Math.max(1, Math.ceil(total / SR.pageSize));

        const sevenDaysAgo = Date.now() - 7 * 86400000;
        const recentAdj = SR.adjustments.filter(a => new Date(a.created_at).getTime() > sevenDaysAgo);
        const recentIn = recentAdj.filter(a => a.adjustment_type === 'stock_in' || a.adjustment_type === 'bulk_in' || ['sale_restock', 'rto_restock', 'return_restock', 'exchange_restock'].includes(a.adjustment_type)).reduce((s, a) => s + Math.abs(a.quantity_change), 0);
        const recentOut = recentAdj.filter(a => a.adjustment_type === 'stock_out' || a.adjustment_type === 'bulk_out' || ['sale', 'exchange_sale'].includes(a.adjustment_type)).reduce((s, a) => s + Math.abs(a.quantity_change), 0);

        // Update page header
        const headerP = main.querySelector('.ict-page-head p');
        if (headerP) headerP.innerHTML = `Manual inventory tracking · ${num(s.total_skus || 0)} SKUs · ${num(s.total_units || 0)} units on hand${recentAdj.length ? ` · ${num(recentIn)} in / ${num(recentOut)} out (7d)` : ''}`;

        // Update stat card values
        const statVals = main.querySelectorAll('.ict-stat-value');
        if (statVals.length >= 4) {
            statVals[0].textContent = num(s.total_skus || 0);
            statVals[1].textContent = num(s.total_units || 0);
            statVals[2].textContent = num(s.reorder_needed || 0);
            statVals[3].textContent = num(s.zero_stock || 0);
        }

        // Update matching count
        const countEl = main.querySelector('.ict-toolbar-count');
        if (countEl) countEl.textContent = `${num(total)} matching`;

        // Update table card
        const card = main.querySelector('.ict-card-flush');
        if (card) {
            card.innerHTML = `
                <div class="ict-table-wrap">
                    <table class="ict-table">
                        <thead><tr>
                            ${sortTh('Product', 'product_name')}
                            ${sortTh('Category', 'category')}
                            ${sortTh('Size', 'size')}
                            <th>SKU Code</th>
                            ${sortTh('Stock', 'quantity', 'right')}
                            ${sortTh('Reorder', 'reorder_level', 'right')}
                            <th>Status</th>
                            ${sortTh('Updated', 'updated_at')}
                        </tr></thead>
                        <tbody>
                            ${pageRows.length === 0 ? `<tr><td colspan="8"><div class="ict-empty">No inventory items match these filters.</div></td></tr>` : pageRows.map(i => {
                                const isZero = i.quantity === 0;
                                const needsReorder = !isZero && i.quantity <= i.reorder_level;
                                const status = isZero ? pill('critical', 'ZERO') : needsReorder ? pill('attention', 'REORDER') : pill('healthy', 'OK');
                                return `<tr class="${isZero ? 'sr-row-zero' : needsReorder ? 'sr-row-reorder' : ''}">
                                    <td class="sr-product">${esc(i.product_name)}</td>
                                    <td class="ict-muted">${esc(i.category || '—')}</td>
                                    <td class="ict-muted">${esc(i.size)}</td>
                                    <td class="ict-mono ict-muted"><code>${esc(i.sku_key)}</code></td>
                                    <td class="ict-num ict-strong ${isZero ? 'ict-critical-text' : needsReorder ? 'ict-tone-attention' : ''}">${num(i.quantity)}</td>
                                    ${reorderCell(i)}
                                    <td>${status}</td>
                                    <td class="ict-muted">${i.updated_at ? fmtDate(i.updated_at) : '—'}</td>
                                </tr>`;
                            }).join('')}
                        </tbody>
                    </table>
                </div>
                ${total > SR.pageSize ? `<div class="ict-pagination">
                    <button class="ict-chip ${SR.page <= 0 ? 'disabled' : ''}" data-sr="page" data-dir="-1" ${SR.page <= 0 ? 'disabled' : ''}>← Prev</button>
                    <span class="ict-page-info">Page ${SR.page + 1} of ${totalPages}</span>
                    <button class="ict-chip ${SR.page >= totalPages - 1 ? 'disabled' : ''}" data-sr="page" data-dir="1" ${SR.page >= totalPages - 1 ? 'disabled' : ''}>Next →</button>
                </div>` : ''}`;
        }

        // Update adjustments section
        const adjCard = main.querySelector('.ict-card[style]');
        if (adjCard) {
            const adjDesc = adjCard.querySelector('p');
            if (adjDesc) adjDesc.innerHTML = `Last ${SR.adjustments.length} inventory movements${recentAdj.length ? ` · ${num(recentIn)} IN / ${num(recentOut)} OUT in 7d` : ''}`;
            const adjBody = adjCard.querySelector('.ict-table-wrap');
            if (adjBody) adjBody.innerHTML = `<table class="ict-table">
                <thead><tr><th>Date</th><th>SKU</th><th>Product</th><th>Size</th><th>Type</th><th class="ict-th-right">Change</th><th class="ict-th-right">Before</th><th class="ict-th-right">After</th><th>Reference</th></tr></thead>
                <tbody>${SR.adjustments.length === 0 ? `<tr><td colspan="9"><div class="ict-empty">No adjustments recorded yet.</div></td></tr>` : SR.adjustments.slice(0, 20).map(a => `
                    <tr>
                        <td class="ict-muted">${fmtDateTime(a.created_at)}</td>
                        <td class="ict-mono ict-muted"><code>${esc(a.sku_key)}</code></td>
                        <td>${esc(a.product_name)}</td>
                        <td class="ict-muted">${esc(a.size)}</td>
                        <td>${pill(a.adjustment_type === 'stock_in' || a.adjustment_type === 'bulk_in' || ['sale_restock', 'rto_restock', 'return_restock', 'exchange_restock'].includes(a.adjustment_type) ? 'healthy' : a.adjustment_type === 'stock_out' || a.adjustment_type === 'bulk_out' || ['sale', 'exchange_sale'].includes(a.adjustment_type) ? 'critical' : 'info', a.adjustment_type.replace('_', ' '))}</td>
                        <td class="ict-num ${a.quantity_change >= 0 ? 'ict-healthy-text' : 'ict-critical-text'}" style="font-weight:600">${a.quantity_change >= 0 ? '+' : ''}${num(a.quantity_change)}</td>
                        <td class="ict-num ict-muted">${num(a.quantity_before)}</td>
                        <td class="ict-num ict-strong">${num(a.quantity_after)}</td>
                        <td class="ict-muted">${esc(a.reference || '—')}</td>
                    </tr>`).join('')}</tbody>
            </table>`;
        }
    }

    /* ── render (builds full page shell — called only once) ── */
    function render() {
        const main = document.getElementById('srMain');
        if (!main) return;

        if (SR.loading && !SR.loaded) {
            main.innerHTML = `<div class="sr-loading"><div class="inv-spinner"></div><span>Loading manual inventory...</span></div>`;
            return;
        }

        const s = SR.summary || {};
        const items = sortedItems();
        const total = items.length;
        const pageStart = SR.page * SR.pageSize;
        const pageRows = items.slice(pageStart, pageStart + SR.pageSize);
        const totalPages = Math.max(1, Math.ceil(total / SR.pageSize));

        const sevenDaysAgo = Date.now() - 7 * 86400000;
        const recentAdj = SR.adjustments.filter(a => new Date(a.created_at).getTime() > sevenDaysAgo);
        const recentIn = recentAdj.filter(a => a.adjustment_type === 'stock_in' || a.adjustment_type === 'bulk_in' || ['sale_restock', 'rto_restock', 'return_restock', 'exchange_restock'].includes(a.adjustment_type)).reduce((s, a) => s + Math.abs(a.quantity_change), 0);
        const recentOut = recentAdj.filter(a => a.adjustment_type === 'stock_out' || a.adjustment_type === 'bulk_out' || ['sale', 'exchange_sale'].includes(a.adjustment_type)).reduce((s, a) => s + Math.abs(a.quantity_change), 0);

        main.innerHTML = `
            <div class="sr-container">
                <div class="ict-page-head">
                    <h2>Stock Room</h2>
                    <p>Manual inventory tracking · ${num(s.total_skus || 0)} SKUs · ${num(s.total_units || 0)} units on hand${recentAdj.length ? ` · ${num(recentIn)} in / ${num(recentOut)} out (7d)` : ''}</p>
                </div>
                <div class="ict-mini-stats">
                    <div class="ict-stat-card"><div class="ict-stat-value">${num(s.total_skus || 0)}</div><div class="ict-stat-label">Total SKUs</div></div>
                    <div class="ict-stat-card"><div class="ict-stat-value">${num(s.total_units || 0)}</div><div class="ict-stat-label">Total Units</div></div>
                    <div class="ict-stat-card"><div class="ict-stat-value ict-tone-attention">${num(s.reorder_needed || 0)}</div><div class="ict-stat-label">Below Reorder</div></div>
                    <div class="ict-stat-card"><div class="ict-stat-value ict-tone-critical">${num(s.zero_stock || 0)}</div><div class="ict-stat-label">Zero Stock</div></div>
                </div>
                <div class="ict-toolbar">
                    <input type="text" class="ict-input" id="srFilterInput" placeholder="Search products, SKUs..." value="${esc(SR.filter)}" autocomplete="off">
                    <select class="ict-input" id="srCategoryFilter">
                        <option value="">All Categories</option>
                        <option value="T-SHIRT" ${SR.categoryFilter === 'T-SHIRT' ? 'selected' : ''}>T-Shirts</option>
                        <option value="SWEAT" ${SR.categoryFilter === 'SWEAT' ? 'selected' : ''}>Sweatshirts</option>
                        <option value="LOWER" ${SR.categoryFilter === 'LOWER' ? 'selected' : ''}>Lowers</option>
                    </select>
                    <select class="ict-input" id="srStatusFilter">
                        <option value="">All Status</option>
                        <option value="reorder" ${SR.statusFilter === 'reorder' ? 'selected' : ''}>Needs Reorder</option>
                        <option value="zero" ${SR.statusFilter === 'zero' ? 'selected' : ''}>Zero Stock</option>
                    </select>
                    <span class="ict-toolbar-count">${num(total)} matching</span>
                    <div style="margin-left:auto;display:flex;gap:6px">
                        <button class="btn sr-sync-shopify-btn" data-sr="sync-shopify" title="Two-way Shopify sync workbench" style="background:linear-gradient(135deg,#1a7f37,#238636);color:#fff;border:none;padding:8px 14px;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer;display:flex;align-items:center;gap:6px;box-shadow:0 2px 8px rgba(26,127,55,0.3)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 12a9 9 0 0 1-9 9m9-9a9 9 0 0 0-9-9m9 9H3m9 9a9 9 0 0 1-9-9m9 9c1.66 0 3-4.03 3-9s-1.34-9-3-9m0 18c-1.66 0-3-4.03-3-9s1.34-9 3-9m-9 9a9 9 0 0 1 9-9"/></svg> Shopify Sync</button>
                        <button class="btn sr-bulk-in-btn" data-sr="bulk-open" title="Add stock to multiple SKUs"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 5v14M5 12h14"/></svg> Bulk In</button>
                        <button class="btn sr-bulk-out-btn" data-sr="bulk-out-open" title="Remove stock from multiple SKUs"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M5 12h14"/></svg> Bulk Out</button>
                        <button class="ict-chip" data-sr="refresh" title="Refresh"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg></button>
                    </div>
                </div>
                <div class="ict-card ict-card-flush"></div>
                <div class="ict-card" style="margin-top:16px">
                    <div style="padding:16px 20px 0">
                        <h3 style="margin:0 0 4px;font-size:1rem;font-weight:600;color:var(--ict-text)">Recent Adjustments</h3>
                        <p style="margin:0 0 12px;font-size:0.82rem;color:var(--ict-text-muted)">Last ${SR.adjustments.length} inventory movements</p>
                    </div>
                    <div class="ict-table-wrap"></div>
                </div>
            </div>`;

        // Wire filter events (debounced) — done once on shell creation
        const filterInput = main.querySelector('#srFilterInput');
        if (filterInput) {
            let debounce;
            filterInput.addEventListener('input', (e) => {
                clearTimeout(debounce);
                debounce = setTimeout(() => { SR.filter = e.target.value; applyFiltersAndRender(); }, 200);
            });
        }

        // Populate dynamic sections
        updateContent();
    }

    /* ── bulk modal HTML (injected once) ── */
    function injectBulkModal() {
        if (document.getElementById('srBulkModal')) return;
        const div = document.createElement('div');
        div.id = 'srBulkModal';
        div.className = 'sr-bulk-modal-overlay';
        div.innerHTML = `
            <div class="sr-bulk-modal">
                <div class="sr-bulk-modal-header">
                    <h3>Bulk Inventory-In</h3>
                    <button class="sr-bulk-close" data-sr="bulk-close">&times;</button>
                </div>
                <div class="sr-bulk-body"></div>
                <div class="sr-bulk-footer">
                    <button class="btn btn-outline" data-sr="bulk-close">Cancel</button>
                    <button class="btn sr-confirm-bulk-btn" data-sr="bulk-confirm">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 5v14M5 12h14"/></svg>
                        Apply Bulk In
                    </button>
                </div>
            </div>`;
        document.body.appendChild(div);
        div.addEventListener('click', (e) => { if (e.target === div) closeBulkModal(); });
    }

    /* ── delegated event handling (CSP-safe) ── */
    document.addEventListener('click', (e) => {
        const view = document.getElementById('inventoryView');
        if (!view || view.style.display === 'none') return;

        const el = e.target.closest('[data-sr]');
        if (!el) return;
        const action = el.dataset.sr;

        if (action === 'sort') {
            const key = el.dataset.key;
            if (key) toggleSort(key);
        } else if (action === 'sync-shopify') {
            openSyncWorkbench('pull');
        } else if (action === 'bulk-open') {
            openBulkModal(false);
        } else if (action === 'bulk-out-open') {
            openBulkModal(true);
        } else if (action === 'bulk-close') {
            closeBulkModal();
        } else if (action === 'bulk-confirm') {
            confirmBulkIn();
        } else if (action === 'bulk-add') {
            const sku = el.dataset.sku;
            if (sku) addToBulk(sku);
        } else if (action === 'bulk-more') {
            SR.bulkPickLimit += BULK_PICK_PAGE;
            handleBulkSearch(SR.bulkSearch);
        } else if (action === 'bulk-remove') {
            const sku = el.dataset.sku;
            if (sku) removeFromBulk(sku);
        } else if (action === 'refresh') {
            refreshAll();
        } else if (action === 'page') {
            const dir = parseInt(el.dataset.dir, 10) || 0;
            SR.page = Math.max(0, SR.page + dir);
            renderTable();
        }
    });

    document.addEventListener('input', (e) => {
        const view = document.getElementById('inventoryView');
        if (!view || view.style.display === 'none') return;

        // Bulk projected input — typing derives the delta and patches cells in place; the hint goes
        // away the moment the operator starts correcting, and an invalid target only reverts on commit
        const projInput = e.target.closest('[data-sr-bulk-proj]');
        if (projInput) {
            const sku = projInput.dataset.srBulkProj;
            if (sku) { setProjHint(sku, ''); updateBulkProjected(sku, projInput.value, false); }
            return;
        }

        // Bulk qty input — typing only patches the derived cells, never re-renders (that steals focus)
        const qtyInput = e.target.closest('[data-sr-bulk-qty]');
        if (qtyInput) {
            const sku = qtyInput.dataset.srBulkQty;
            if (sku) updateBulkQty(sku, qtyInput.value, false);
            return;
        }

        // Sync the meta fields as they are typed so a row add/remove re-render can't wipe them
        if (e.target.id === 'srBulkRef') { SR.bulkReference = e.target.value; }
        else if (e.target.id === 'srBulkNotes') { SR.bulkNotes = e.target.value; }
    });

    document.addEventListener('change', (e) => {
        const view = document.getElementById('inventoryView');
        if (!view || view.style.display === 'none') return;

        // Inline reorder point commit (Enter / blur)
        const reorderInput = e.target.closest('[data-sr-reorder]');
        if (reorderInput) {
            const sku = reorderInput.dataset.srReorder;
            if (sku) updateReorderLevel(sku, reorderInput.value, reorderInput);
            return;
        }

        // Bulk projected commit (blur or spinner) — derive the delta, or revert an impossible target
        const projInput = e.target.closest('[data-sr-bulk-proj]');
        if (projInput) {
            const sku = projInput.dataset.srBulkProj;
            if (sku) updateBulkProjected(sku, projInput.value, true);
            return;
        }

        // Bulk qty commit (blur or spinner) — clamp and write the normalised number back into the field
        const qtyInput = e.target.closest('[data-sr-bulk-qty]');
        if (qtyInput) {
            const sku = qtyInput.dataset.srBulkQty;
            if (sku) updateBulkQty(sku, qtyInput.value, true);
            return;
        }

        const id = e.target.id;
        if (id === 'srCategoryFilter') { SR.categoryFilter = e.target.value; applyFiltersAndRender(); }
        else if (id === 'srStatusFilter') { SR.statusFilter = e.target.value; applyFiltersAndRender(); }
        else if (id === 'srBulkShopify') { SR.bulkPushShopify = e.target.checked; localStorage.setItem('srBulkPushShopify', SR.bulkPushShopify ? '1' : '0'); SR.bulkShopify = {}; checkBulkShopify(); }
    });

    // The results panel floats over the Selected SKUs table, so it must go away when the operator
    // interacts with anything outside the search box. mousedown on a result is inside the box, so
    // it is not cleared before the click that selects it lands.
    document.addEventListener('mousedown', (e) => {
        const view = document.getElementById('inventoryView');
        if (!view || view.style.display === 'none') return;
        const modal = document.getElementById('srBulkModal');
        if (!modal || modal.style.display === 'none') return;
        if (!e.target.closest) return;
        if (e.target.closest('.sr-bulk-search')) return;
        const container = document.getElementById('srBulkSearchResults');
        if (container) container.innerHTML = '';
        SR.bulkPickOpen = false;
    });

    /* ── tab integration (memory smart) ── */
    function activate() {
        injectBulkModal();
        // Memory smart: only load if never loaded before
        if (!SR.loaded) {
            loadInventory();
            loadAdjustments();
        } else {
            updateContent(); // update stats/table only — preserves toolbar & input focus
        }
    }

    function deactivate() {
        const modal = document.getElementById('srBulkModal');
        if (modal) modal.style.display = 'none';
        // Sync job polling keeps running while a push is live (the workbench
        // reopens attached to the job) — but stop painting a hidden modal.
        // State persists — SR object is not cleared
    }

    /* ── public API ── */
    window.StockRoom = {
        activate,
        deactivate,
        addToBulk,
        removeFromBulk,
        updateBulkQty,
        updateBulkProjected,
        openBulkModal,
        closeBulkModal,
        confirmBulkIn,
        syncFromShopify,
        openSyncWorkbench,
        closeSyncWorkbench,
        refresh: refreshAll,
        // The picker's matching layer, rendered verbatim into the dropdown. Exported so it can be
        // asserted headlessly against a real snapshot instead of being trusted by reading.
        bulkPickMatches,
    };
})();
