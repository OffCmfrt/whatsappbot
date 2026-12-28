// Support Portal Pro — Three-Pane Workspace
const API_BASE = '/api';
let portalToken = localStorage.getItem('portalToken');
let portalSlug = null;
let portalInfo = null;
let allTickets = [];
let currentChannelFilter = 'all';

// ── Multi-Chat Tab System ─────────────────────────────────
// openChats: Map<ticketId, { ticket, messages, pollingInterval, lastMsgCount, lastAiReply }>
const openChats = new Map();
let activeChatId = null; // currently focused ticket id
let detailsPanelOpen = false;
const detailsCache = new Map(); // phone -> { data, at }
const DETAILS_CACHE_FRESH_MS = 60 * 1000;

let ticketPollingInterval = null;
let ticketPollingInFlight = false;
let lastKnownTicketIds = new Set();
let unreadMessageCount = 0;

// ── Channel Helpers ───────────────────────────────────────
function channelIconSvg(channel, size = 14) {
    if (channel === 'instagram') {
        return `<svg width="${size}" height="${size}" viewBox="0 0 24 24"><path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zM12 0C8.741 0 8.333.014 7.053.072 2.695.272.273 2.69.073 7.052.014 8.333 0 8.741 0 12c0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98C8.333 23.986 8.741 24 12 24c3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98C15.668.014 15.259 0 12 0zm0 5.838a6.162 6.162 0 100 12.324 6.162 6.162 0 000-12.324zM12 16a4 4 0 110-8 4 4 0 010 8zm6.406-11.845a1.44 1.44 0 100 2.881 1.44 1.44 0 000-2.881z" fill="currentColor"/></svg>`;
    }
    if (channel === 'whatsapp') {
        return `<svg width="${size}" height="${size}" viewBox="0 0 24 24"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z" fill="currentColor"/><path d="M12 2C6.477 2 2 6.477 2 12c0 1.89.525 3.66 1.438 5.168L2 22l4.832-1.438A9.955 9.955 0 0012 22c5.523 0 10-4.477 10-10S17.523 2 12 2zm0 18a8 8 0 01-4.243-1.214l-.29-.175-3.032.795.81-2.96-.192-.305A7.963 7.963 0 014 12a8 8 0 1116 0 8 8 0 01-8 8z" fill="currentColor"/></svg>`;
    }
    if (channel === 'website') {
        // Storefront Help & Tickets: a globe, not a messaging logo - this lane is
        // the account ticket thread rather than a chat channel.
        return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>`;
    }
    return '';
}
function channelLabel(ch) { return ch === 'instagram' ? 'Instagram' : ch === 'whatsapp' ? 'WhatsApp' : ch === 'website' ? 'Help & Tickets' : ''; }

// ══════════════════════════════════════════════════════════
// INACTIVITY TIMEOUT
// ══════════════════════════════════════════════════════════
const INACTIVITY_LIMIT_MS = 10 * 60 * 1000;
const INACTIVITY_WARN_MS = 9 * 60 * 1000;
let inactivityTimer = null, inactivityWarnTimer = null, inactivityWarnOverlay = null;
let lastInactivityReset = 0;
const INACTIVITY_RESET_THROTTLE_MS = 30 * 1000;

function resetInactivityTimer() {
    if (!portalToken) return;
    const now = Date.now();
    if (now - lastInactivityReset < INACTIVITY_RESET_THROTTLE_MS) return;
    lastInactivityReset = now;
    if (inactivityTimer) { clearTimeout(inactivityTimer); inactivityTimer = null; }
    if (inactivityWarnTimer) { clearTimeout(inactivityWarnTimer); inactivityWarnTimer = null; }
    dismissInactivityWarning();
    inactivityWarnTimer = setTimeout(() => showInactivityWarning(), INACTIVITY_WARN_MS);
    inactivityTimer = setTimeout(() => { logout(); showToast('Logged out due to inactivity.', 'info'); }, INACTIVITY_LIMIT_MS);
}
function showInactivityWarning() {
    if (inactivityWarnOverlay) return;
    let remaining = Math.ceil((INACTIVITY_LIMIT_MS - INACTIVITY_WARN_MS) / 1000);
    inactivityWarnOverlay = document.createElement('div');
    inactivityWarnOverlay.id = 'inactivityWarnOverlay';
    inactivityWarnOverlay.style.cssText = 'position:fixed;inset:0;z-index:999998;background:rgba(0,0,0,.75);display:flex;align-items:center;justify-content:center;';
    inactivityWarnOverlay.innerHTML = `<div style="background:#1a1a2e;border:1px solid #333;border-radius:12px;padding:32px 40px;text-align:center;color:#fff;max-width:380px;">
        <div style="font-size:36px;margin-bottom:12px;">⏱️</div>
        <h3 style="margin:0 0 8px;font-size:18px;">Session Expiring</h3>
        <p style="color:#aaa;font-size:14px;margin:0 0 16px;">Session expires in <span id="inactivityCountdown">${remaining}</span>s.</p>
        <button id="inactivityStayBtn" style="background:#6c5ce7;color:#fff;border:none;border-radius:8px;padding:10px 28px;font-size:14px;cursor:pointer;font-weight:600;">Stay Logged In</button>
    </div>`;
    document.body.appendChild(inactivityWarnOverlay);
    const cdEl = document.getElementById('inactivityCountdown');
    const cdInt = setInterval(() => { remaining--; if (cdEl) cdEl.textContent = Math.max(remaining, 0); if (remaining <= 0) clearInterval(cdInt); }, 1000);
    document.getElementById('inactivityStayBtn').addEventListener('click', () => resetInactivityTimer());
}
function dismissInactivityWarning() { if (inactivityWarnOverlay) { inactivityWarnOverlay.remove(); inactivityWarnOverlay = null; } }
function clearInactivityTimer() {
    if (inactivityTimer) { clearTimeout(inactivityTimer); inactivityTimer = null; }
    if (inactivityWarnTimer) { clearTimeout(inactivityWarnTimer); inactivityWarnTimer = null; }
    dismissInactivityWarning();
}
function attachInactivityListeners() {
    ['mousemove','mousedown','keydown','scroll','touchstart','click'].forEach(evt =>
        document.addEventListener(evt, () => resetInactivityTimer(), { passive: true })
    );
}

// ══════════════════════════════════════════════════════════
// SINGLE-WINDOW LOCK
// ══════════════════════════════════════════════════════════
let portalWindowLockId = null, portalWindowLockChannel = null;
let portalWindowIsHolder = false, portalWindowLockHeartbeat = null;

function acquirePortalWindowLock(probeMs = 700) {
    return new Promise(resolve => {
        if (typeof BroadcastChannel === 'undefined') return resolve(true);
        portalWindowLockId = Math.random().toString(36).slice(2) + Date.now().toString(36);
        portalWindowLockChannel = new BroadcastChannel(`offcomfrt-portal-lock-${portalSlug}`);
        let answered = false;
        portalWindowLockChannel.onmessage = (ev) => {
            const msg = ev.data || {};
            if (!msg.id || msg.id === portalWindowLockId) return;
            if (msg.type === 'claim') {
                if (portalWindowIsHolder) {
                    if (msg.id < portalWindowLockId) {
                        portalWindowIsHolder = false;
                        if (portalWindowLockHeartbeat) { clearInterval(portalWindowLockHeartbeat); portalWindowLockHeartbeat = null; }
                        showPortalBlockedScreen();
                    } else {
                        portalWindowLockChannel.postMessage({ type: 'claim', id: portalWindowLockId });
                    }
                } else if (!answered) { answered = true; resolve(false); }
            } else if (msg.type === 'probe' && portalWindowIsHolder) {
                portalWindowLockChannel.postMessage({ type: 'claim', id: portalWindowLockId });
            }
        };
        portalWindowLockChannel.postMessage({ type: 'probe', id: portalWindowLockId });
        setTimeout(() => {
            if (answered) return;
            portalWindowIsHolder = true;
            portalWindowLockChannel.postMessage({ type: 'claim', id: portalWindowLockId });
            portalWindowLockHeartbeat = setInterval(() => {
                portalWindowLockChannel.postMessage({ type: 'claim', id: portalWindowLockId });
            }, 3000);
            window.addEventListener('pagehide', () => {
                try { portalWindowLockChannel.postMessage({ type: 'release', id: portalWindowLockId }); } catch (_) {}
            });
            resolve(true);
        }, probeMs);
    });
}

function showPortalBlockedScreen() {
    if (document.getElementById('portalWindowLockOverlay')) return;
    openChats.forEach(gc => { if (gc.pollingInterval) clearInterval(gc.pollingInterval); });
    stopTicketPolling();
    document.body.innerHTML = '';
    const overlay = document.createElement('div');
    overlay.id = 'portalWindowLockOverlay';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:999999;background:#0b0b0b;color:#fff;display:flex;align-items:center;justify-content:center;text-align:center;';
    overlay.innerHTML = `<div style="max-width:420px;padding:32px;">
        <div style="font-size:42px;margin-bottom:16px;">⚠️</div>
        <h2 style="margin:0 0 12px;font-size:20px;letter-spacing:.5px;">ALREADY OPEN IN ANOTHER WINDOW</h2>
        <p style="color:#999;font-size:14px;line-height:1.6;margin:0 0 8px;">This portal is active in another window.<br>Only one window is allowed at a time.</p>
        <p style="color:#666;font-size:12px;line-height:1.6;margin:0;">Close the other window and this page will take over automatically.</p>
    </div>`;
    document.body.appendChild(overlay);
    setInterval(() => {
        if (portalWindowIsHolder) return;
        let gotClaim = false;
        const onMsg = (ev) => { const msg = ev.data || {}; if (msg.type === 'claim' && msg.id === portalWindowLockId) gotClaim = true; };
        portalWindowLockChannel?.addEventListener('message', onMsg, { once: true });
        portalWindowLockChannel?.postMessage({ type: 'probe', id: (Math.random().toString(36).slice(2)) });
        setTimeout(() => { if (gotClaim) location.reload(); }, 1600);
    }, 5000);
}

// ══════════════════════════════════════════════════════════
// API HELPER
// ══════════════════════════════════════════════════════════
async function portalApi(path, method = 'GET', body = null) {
    const opts = { method, headers: { 'Authorization': `Bearer ${portalToken}`, 'Content-Type': 'application/json' } };
    if (body) opts.body = JSON.stringify(body);
    const resp = await fetch(`${API_BASE}${path}`, opts);
    if (resp.status === 401) { logout(); throw new Error('Session expired'); }
    return resp.json();
}

// ══════════════════════════════════════════════════════════
// INIT & AUTH
// ══════════════════════════════════════════════════════════
function getSlugFromUrl() { return new URLSearchParams(window.location.search).get('slug'); }

async function init() {
    portalSlug = getSlugFromUrl();
    if (!portalSlug) { document.body.innerHTML = '<div style="padding:40px;text-align:center;color:#666;">Missing portal slug in URL.</div>'; return; }
    const locked = await acquirePortalWindowLock();
    if (!locked) return;
    if (portalToken) {
        const valid = await verifyToken();
        if (valid) { showApp(); return; }
        localStorage.removeItem('portalToken'); portalToken = null;
    }
    document.getElementById('loginScreen').style.display = 'flex';
}

async function verifyToken() {
    try {
        const data = await portalApi(`/portal/${portalSlug}/verify`);
        if (data.success) {
            portalInfo = data.portal || {};
            return true;
        }
        return false;
    } catch { return false; }
}

async function handleLogin(e) {
    e.preventDefault();
    const password = document.getElementById('portalPassword').value;
    const errEl = document.getElementById('loginError');
    errEl.textContent = '';
    try {
        const resp = await fetch(`${API_BASE}/portal/auth`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slug: portalSlug, password })
        });
        const data = await resp.json();
        if (data.success) {
            portalToken = data.token; portalInfo = data.portal;
            localStorage.setItem('portalToken', portalToken);
            const locked = await acquirePortalWindowLock();
            if (!locked) return;
            showApp();
        } else { errEl.textContent = data.error || 'Invalid password'; }
    } catch { errEl.textContent = 'Connection error'; }
}

function showApp() {
    document.getElementById('loginScreen').style.display = 'none';
    document.getElementById('appScreen').style.display = 'flex';
    const name = portalInfo?.name || portalInfo?.slug || 'Support';
    const nameEl = document.getElementById('portalNameDisplay');
    if (nameEl) nameEl.textContent = name;
    startTicketPolling();
    resetInactivityTimer();
}

function logout() {
    localStorage.removeItem('portalToken'); portalToken = null;
    openChats.forEach(gc => { if (gc.pollingInterval) clearInterval(gc.pollingInterval); });
    openChats.clear(); activeChatId = null;
    stopTicketPolling(); clearInactivityTimer();
    location.reload();
}

// ══════════════════════════════════════════════════════════
// TICKET POLLING & RENDERING
// ══════════════════════════════════════════════════════════
function startTicketPolling() { loadTickets(); ticketPollingInterval = setInterval(loadTickets, 15000); }
function stopTicketPolling() { if (ticketPollingInterval) { clearInterval(ticketPollingInterval); ticketPollingInterval = null; } }

async function loadTickets() {
    if (ticketPollingInFlight) return;
    ticketPollingInFlight = true;
    try {
        const params = new URLSearchParams();
        if (currentChannelFilter !== 'all') params.set('channel', currentChannelFilter);
        const data = await portalApi(`/portal/${portalSlug}/tickets?${params}`);
        if (data.success) {
            allTickets = data.tickets || [];
            // Keep open chat tabs in sync with fresh ticket data (status, follow-up)
            allTickets.forEach(t => {
                const chat = openChats.get(String(t.id));
                if (chat) {
                    chat.ticket.status = t.status;
                    chat.ticket.followUpAt = t.follow_up_at || '';
                    chat.ticket.followUpNote = t.follow_up_note || '';
                    // Keep the lane in sync with the server's verdict (a ticket can
                    // be re-routed or its channel corrected between polls).
                    if (t.thread_mode) chat.ticket.threadMode = t.thread_mode;
                }
            });
            checkForNewMessages(allTickets);
            updateFollowUpBadge();
            filterTickets();
            updateTicketCount();
            // Sync tab badges
            renderTabs();
        }
    } catch (e) { console.error('Load tickets error:', e); }
    finally { ticketPollingInFlight = false; }
}

function checkForNewMessages(tickets) {
    const currentIds = new Set(tickets.map(t => t.id));
    let newCount = 0;
    tickets.forEach(t => {
        if (!t.is_read) newCount++;
        if (!lastKnownTicketIds.has(t.id) && !t.is_read) newCount++;
    });
    if (newCount > unreadMessageCount) {
        unreadMessageCount = newCount;
        updateNotificationBadge();
    }
    lastKnownTicketIds = currentIds;
}

function updateTicketCount() {
    const el = document.getElementById('headerTicketCount');
    if (el) el.textContent = allTickets.length;
}

function updateNotificationBadge() {
    const badge = document.getElementById('notificationBadge');
    if (badge) {
        if (unreadMessageCount > 0) {
            badge.textContent = unreadMessageCount > 99 ? '99+' : unreadMessageCount;
            badge.style.display = 'flex';
        } else { badge.style.display = 'none'; }
    }
}

function isFollowUpFilterActive() {
    return document.getElementById('followUpFilterBtn')?.classList.contains('active') || false;
}

function updateFollowUpBadge() {
    const count = allTickets.filter(t => t.status === 'follow_up').length;
    const el = document.getElementById('followUpCount');
    if (el) {
        el.textContent = count > 99 ? '99+' : count;
        el.style.display = count > 0 ? 'inline-flex' : 'none';
    }
}

// ── Desk-style KPI strip + status-tab counters ─────────────────
// Derived purely client-side from allTickets so the strip stays in sync
// with the 15s poll without an extra backend call. Awaiting here mirrors
// the desk definition: an agent replied and no customer message came after.
function deriveCounts() {
    const c = { all: allTickets.length, open: 0, awaiting: 0, followUp: 0, resolved: 0, unread: 0 };
    for (const t of allTickets) {
        const st = t.status;
        if (st === 'open') c.open++;
        else if (st === 'awaiting') c.awaiting++;
        else if (st === 'follow_up') c.followUp++;
        else if (st === 'resolved' || st === 'closed') c.resolved++;
        if (!t.is_read) c.unread++;
    }
    return c;
}

function renderKpis() {
    const strip = document.getElementById('DeskKpiStrip');
    const c = deriveCounts();
    // Keep the queue tabs in step with the same counts.
    const setTab = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setTab('StatAll', c.all);
    setTab('StatOpen', c.open);
    setTab('StatAwaiting', c.awaiting);
    setTab('StatFollowUp', c.followUp);
    setTab('StatResolved', c.resolved);
    if (!strip) return;
    const pill = (lbl, val, cls) =>
        `<span class="desk-kpi-pill${cls ? ' ' + cls : ''}"><span class="lbl">${lbl}</span><span class="val">${val}</span></span>`;
    strip.innerHTML =
        pill('Open', c.open) +
        pill('Awaiting', c.awaiting) +
        pill('Follow-Up', c.followUp, c.followUp > 0 ? 'bad' : '') +
        pill('Unread', c.unread, c.unread > 0 ? 'bad' : '') +
        pill('Resolved', c.resolved);
}

// ── Status tabs (desk-style queue filter) ──────────────────────
function setStatusTab(status) {
    const tabs = document.querySelectorAll('#StatusTabs .desk-tab');
    tabs.forEach(t => t.classList.toggle('active', (t.dataset.status || '') === (status || '')));
    const sel = document.getElementById('statusFilter');
    if (sel) sel.value = status || '';
    filterTickets();
}

// ── Rail collapse state (shared S object, reset per ticket) ───
// Mirrors the desk's #DeskContextCol pattern: one flag per card, all reset
// inside loadDetail/focusTab so state can't leak across tickets.
const S = {
    customerExpanded: true,   // opens expanded by default
    ordersExpanded: false,
    returnsExpanded: false
};
function resetRailState() {
    S.customerExpanded = true;
    S.ordersExpanded = false;
    S.returnsExpanded = false;
}
function toggleCollapsible(flagKey, cardId) {
    S[flagKey] = !S[flagKey];
    const card = document.getElementById(cardId);
    if (!card) return;
    card.classList.toggle('is-expanded', S[flagKey]);
    card.classList.toggle('is-collapsed', !S[flagKey]);
    const body = card.querySelector('.desk-card-body');
    if (body) body.style.display = S[flagKey] ? '' : 'none';
    const hint = card.querySelector('.desk-collapse-hint');
    if (hint) hint.textContent = S[flagKey] ? 'Click to collapse' : 'Click to expand';
}

// ── Follow-up filter is a legacy alias for the Follow-Up tab ───
// Kept so existing #followUpFilterBtn handler still works with the tabs.

function getFilteredTickets() {
    const search = (document.getElementById('ticketSearch')?.value || '').toLowerCase();
    const statusFilter = document.getElementById('statusFilter')?.value || '';
    const unreadOnly = document.getElementById('unreadFilterBtn')?.classList.contains('active') || false;
    const followUpOnly = isFollowUpFilterActive();
    let filtered = allTickets;
    if (unreadOnly) filtered = filtered.filter(t => !t.is_read);
    if (followUpOnly) {
        // Dedicated Follow-Up view: due-soonest first, unscheduled at the end
        filtered = filtered.filter(t => t.status === 'follow_up')
            .sort((a, b) => {
                const ta = a.follow_up_at ? new Date(a.follow_up_at).getTime() : Infinity;
                const tb = b.follow_up_at ? new Date(b.follow_up_at).getTime() : Infinity;
                return ta - tb;
            });
    } else if (statusFilter) {
        // 'resolved' (portal vocabulary) and 'closed' (desk vocabulary) are the same
        // done state, so the Resolved tab must surface tickets closed from either.
        if (statusFilter === 'resolved') {
            filtered = filtered.filter(t => t.status === 'resolved' || t.status === 'closed');
        } else {
            filtered = filtered.filter(t => t.status === statusFilter);
        }
    }
    if (search) filtered = filtered.filter(t =>
        (t.ticket_number || '').toLowerCase().includes(search) ||
        (t.customer_name || '').toLowerCase().includes(search) ||
        (t.customer_phone || '').toLowerCase().includes(search) ||
        (t.message || '').toLowerCase().includes(search)
    );
    // Oldest-created-first for the active queues; the Resolved/closed done bucket
    // stays most-recent-first. The dedicated Follow-Up view keeps its due-soonest sort.
    if (!followUpOnly) {
        filtered = filtered.slice().sort((a, b) => {
            const ta = new Date(a.created_at || 0).getTime();
            const tb = new Date(b.created_at || 0).getTime();
            return statusFilter === 'resolved' ? tb - ta : ta - tb;
        });
    }
    return filtered;
}

function filterTickets() {
    renderSidebarTickets(getFilteredTickets());
    renderKpis();
}

function renderSidebarTickets(tickets) {
    const list = document.getElementById('ticketsList');
    const empty = document.getElementById('ticketsEmpty');
    if (!list || !empty) return;

    if (tickets.length === 0) {
        list.style.display = 'none'; empty.style.display = 'flex'; return;
    }
    list.style.display = 'block'; empty.style.display = 'none';

    // Desk-shaped 3-line row: name + time / preview / ticket# + status + channel (+ FU chip).
    // Every class name here is styled in css/style.css v=23.
    const html = tickets.map(t => {
        const isUnread = !t.is_read;
        const channel = t.channel || 'whatsapp';
        const chClass = channel === 'instagram' ? 'ch-ig' : channel === 'website' ? 'ch-web' : 'ch-wa';
        const chText = channel === 'instagram' ? 'IG' : channel === 'website' ? 'Help' : 'WA';
        const isSelected = openChats.has(String(t.id)) && String(t.id) === String(activeChatId);
        const dueChip = t.status === 'follow_up' ? followUpDueChip(t.follow_up_at) : null;
        const preview = truncate(t.message || '', 90);
        return `<div class="desk-row${isSelected ? ' selected' : ''}${isUnread ? ' unread' : ''}" data-ticket-id="${t.id}" data-phone="${escapeJs(t.customer_phone)}" data-name="${escapeJs(t.customer_name || 'Customer')}" data-status="${t.status}" data-channel="${channel}" data-followup="${escapeJs(t.follow_up_at || '')}" data-ticket-num="${escapeJs(t.ticket_number || '')}">
            <div class="desk-row-top">
                <span class="desk-row-name">${escapeHtml(t.customer_name || 'Customer')}</span>
                <span class="desk-row-time">${formatDate(t.created_at)}</span>
            </div>
            <div class="desk-row-preview">${escapeHtml(preview)}</div>
            <div class="desk-row-meta">
                <span class="desk-row-num">${escapeHtml(t.ticket_number || 'N/A')}</span>
                <span class="desk-pill ${t.status}"><span class="desk-status-dot"></span>${statusLabel(t.status)}</span>
                <span class="ch-badge ${chClass}">${chText}</span>
                ${dueChip ? `<span class="fu-chip${dueChip.overdue ? ' overdue' : ''}">${dueChip.icon}<span>${escapeHtml(dueChip.label)}</span></span>` : ''}
            </div>
        </div>`;
    }).join('');

    if (list.innerHTML !== html) list.innerHTML = html;

    list.querySelectorAll('.desk-row').forEach(row => {
        row.addEventListener('click', () => {
            openChat(row.dataset.ticketId, row.dataset.phone, row.dataset.name, row.dataset.status, row.dataset.channel || 'whatsapp', row.dataset.followup || '');
        });
    });
}

// ══════════════════════════════════════════════════════════
// MULTI-CHAT TAB SYSTEM
// ══════════════════════════════════════════════════════════
function openChat(ticketId, phone, name, status, channel = 'whatsapp', followUpAt = '') {
    ticketId = String(ticketId);
    // If already open, just focus
    if (openChats.has(ticketId)) { focusTab(ticketId); return; }

    // Server-decided lane from /tickets (thread_mode): a storefront Help & Tickets
    // ticket is worked as a thread on the row, everything else - WhatsApp, IG and
    // the WDG- widget tickets, which continue on WhatsApp by design - stays on the
    // phone-keyed chat view. Default 'chat' keeps old payloads behaving as before.
    const listed = allTickets.find(t => String(t.id) === ticketId);
    const threadMode = (listed && listed.thread_mode) || 'chat';

    const chatState = {
        ticket: { id: ticketId, phone, name, status, channel, followUpAt, followUpNote: '', threadMode },
        messages: [],
        entries: [],
        threadLoaded: false,
        threadLoading: false,
        messagesLoading: false,
        pollingInterval: null,
        lastMsgCount: 0,
        lastAiReply: null
    };
    openChats.set(ticketId, chatState);
    focusTab(ticketId);
    if (threadMode === 'thread') loadTicketThread(ticketId);
    else loadChatMessages(ticketId);
    // Start polling for this chat
    chatState.pollingInterval = setInterval(() => {
        if (activeChatId !== ticketId) return;
        if (threadMode === 'thread') loadTicketThread(ticketId, false);
        else loadChatMessages(ticketId, false);
    }, 15000);
    // Prefetch AI suggestions - chat lane only: the suggester drafts from WhatsApp
    // history, which is not the conversation a Help & Tickets reply answers.
    if (threadMode !== 'thread') {
        try { prefetchAiSuggestions(phone, ticketId); } catch (_) {}
    }
}

function focusTab(ticketId) {
    ticketId = String(ticketId);
    activeChatId = ticketId;
    const chat = openChats.get(ticketId);
    if (!chat) return;

    // Update UI
    const t = chat.ticket;
    const listed = allTickets.find(x => String(x.id) === ticketId);
    document.getElementById('chatEmptyState').style.display = 'none';
    const content = document.getElementById('chatActiveContent');
    // The rail is a grid when a ticket is open and hidden when the empty state shows.
    // Setting display to '' lets .desk-workspace-split's CSS take over.
    if (content) content.style.display = '';

    // Ticket head (ink bar): number, customer, phone, channel, follow-up chip.
    const headNum = document.getElementById('chatTicketNumber');
    if (headNum) {
        const num = (t.request && t.request.ticket_number) || (listed && listed.ticket_number) || t.ticket_number || ('#' + ticketId);
        headNum.textContent = String(num).charAt(0) === '#' ? String(num) : '#' + String(num);
    }
    const nameEl = document.getElementById('chatCustomerName');
    if (nameEl) nameEl.textContent = t.name;
    const phoneEl = document.getElementById('chatCustomerPhone');
    if (phoneEl) phoneEl.textContent = t.phone;
    const chBadge = document.getElementById('chatChannelBadge');
    if (chBadge) {
        const cls = t.channel === 'instagram' ? 'instagram' : t.channel === 'website' ? 'website' : 'whatsapp';
        chBadge.className = 'chat-channel-badge ' + cls;
        chBadge.innerHTML = `${channelIconSvg(t.channel, 12)} ${escapeHtml(channelLabel(t.channel) || 'Channel')}`;
    }
    // Resolve + Follow-Up buttons (hidden once resolved — nothing left to do)
    const isResolved = t.status === 'resolved' || t.status === 'closed';
    const resolveBtn = document.getElementById('resolveChatBtn');
    if (resolveBtn) resolveBtn.style.display = isResolved ? 'none' : 'inline-flex';
    const followUpBtn = document.getElementById('followUpChatBtn');
    if (followUpBtn) followUpBtn.style.display = isResolved ? 'none' : 'inline-flex';

    // Scheduled follow-up badge in the ticket head
    const fuBadge = document.getElementById('chatFollowUpBadge');
    if (fuBadge) {
        if (t.status === 'follow_up') {
            const chip = followUpDueChip(t.followUpAt);
            fuBadge.innerHTML = chip
                ? `${chip.icon}<span>Follow-up ${chip.overdue ? 'overdue' : 'due'}: ${escapeHtml(chip.label)}</span>`
                : '<span>Awaiting follow-up</span>';
            fuBadge.classList.toggle('overdue', Boolean(chip?.overdue));
            fuBadge.style.display = 'inline-flex';
        } else {
            fuBadge.style.display = 'none';
        }
    }

    // Render the conversation: a Help & Tickets ticket reads its thread off the
    // ticket row (no phone-keyed messages, no WhatsApp attachment lane),
    // everything else merges the WhatsApp/IG chat with its shared media.
    if (t.threadMode === 'thread') {
        renderTicketThread(chat, true);
        if (!chat.threadLoaded) loadTicketThread(ticketId);
    } else {
        (async () => {
            const attachments = await loadAttachmentsForChat(t.phone);
            const merged = mergeMessagesWithAttachments(chat.messages, attachments);
            renderChatMessages(merged, true);
        })();
    }
    renderTabs();
    renderSidebarTickets(getFilteredTickets());
    // Reset rail collapse state so a card left open on the previous ticket
    // doesn't leak into this one, then refresh the rail if it's already open.
    if (typeof resetRailState === 'function') resetRailState();
    if (detailsPanelOpen) { loadCustomerDetails(t.phone); }
    // Re-inject AI suggest button
    setTimeout(() => injectAiSuggestButton(), 50);
}

function closeChatTab(ticketId, e) {
    if (e) { e.stopPropagation(); e.preventDefault(); }
    ticketId = String(ticketId);
    const chat = openChats.get(ticketId);
    if (!chat) return;
    if (chat.pollingInterval) clearInterval(chat.pollingInterval);
    openChats.delete(ticketId);

    if (activeChatId === ticketId) {
        // Focus adjacent tab
        const remaining = Array.from(openChats.keys());
        if (remaining.length > 0) {
            focusTab(remaining[remaining.length - 1]);
        } else {
            activeChatId = null;
            document.getElementById('chatEmptyState').style.display = 'flex';
            document.getElementById('chatActiveContent').style.display = 'none';
            // Close details panel if open
            if (detailsPanelOpen) toggleDetailsPanel();
        }
    }
    renderTabs();
    renderSidebarTickets(getFilteredTickets());
}

function renderTabs() {
    const bar = document.getElementById('chatTabs');
    if (!bar) return;
    if (openChats.size === 0) { bar.innerHTML = ''; return; }

    const html = Array.from(openChats.entries()).map(([id, chat]) => {
        const t = chat.ticket;
        const isActive = id === activeChatId;
        return `<div class="chat-tab${isActive ? ' active' : ''}" data-tab-id="${id}">
            <span>${escapeHtml(truncate(t.name, 18))}</span>
            <button class="tab-close" data-close-id="${id}" title="Close">&times;</button>
        </div>`;
    }).join('');

    if (bar.innerHTML !== html) bar.innerHTML = html;

    bar.querySelectorAll('.chat-tab').forEach(tab => {
        tab.addEventListener('click', (e) => {
            if (e.target.closest('.tab-close')) return;
            focusTab(tab.dataset.tabId);
        });
    });
    bar.querySelectorAll('.tab-close').forEach(btn => {
        btn.addEventListener('click', (e) => closeChatTab(btn.dataset.closeId, e));
    });
}

// (duplicate getFilteredTickets removed — the single definition above handles
// search + status tabs + follow-up pill + unread pill in one pass.)

// ══════════════════════════════════════════════════════════
// CHAT MESSAGES
// ══════════════════════════════════════════════════════════
async function loadChatMessages(ticketId, showLoading = true) {
    const chat = openChats.get(String(ticketId));
    if (!chat || chat.messagesLoading) return;
    chat.messagesLoading = true;
    try {
        const data = await portalApi(`/portal/${portalSlug}/chat/${encodeURIComponent(chat.ticket.phone)}`);
        if (data.success) {
            chat.messages = data.messages || [];
            if (String(ticketId) === activeChatId) {
                // Load attachments and merge with messages for inline rendering
                const attachments = await loadAttachmentsForChat(chat.ticket.phone);
                const merged = mergeMessagesWithAttachments(chat.messages, attachments);
                renderChatMessages(merged, showLoading);
            }
        }
    } catch (error) {
        if (showLoading && String(ticketId) === activeChatId) {
            document.getElementById('chatMessages').innerHTML = '<div class="chat-loading">Failed to load messages</div>';
        }
    } finally {
        chat.messagesLoading = false;
    }
}

/**
 * Merge messages and attachments into a single chronologically sorted stream.
 * Messages with media-placeholder content ([image], [video], etc.) are filtered out
 * since the attachment itself will be rendered inline.
 */
function mergeMessagesWithAttachments(messages, attachments) {
    const stream = [];

    // Add messages, filtering out media-placeholder-only content
    for (const msg of (messages || [])) {
        const content = (msg.content || '').trim();
        // Skip messages that are only media placeholders — the attachment renders instead
        if (/^\[(image|video|document|audio|sticker|Sent a \w+)\]$/i.test(content)) continue;
        stream.push({ type: 'message', ...msg });
    }

    // Add attachments as stream items
    for (const att of (attachments || [])) {
        stream.push({ type: 'attachment', ...att });
    }

    // Sort chronologically
    stream.sort((a, b) => {
        const ta = new Date(a.timestamp || a.created_at).getTime();
        const tb = new Date(b.timestamp || b.created_at).getTime();
        return ta - tb;
    });

    return stream;
}

function renderAttachmentsInChat(attachments) {
    // Remove old attachment section if any
    document.getElementById('chatAttachmentsSection')?.remove();
    if (!attachments || attachments.length === 0) return;

    const container = document.getElementById('chatMessages');
    const section = document.createElement('div');
    section.id = 'chatAttachmentsSection';
    section.innerHTML = `<div style="text-align:center;font-size:11px;color:var(--text-tertiary);margin:12px 0 6px;">── Shared Media ──</div>` +
        attachments.map(att => renderAttachment(att)).join('');
    container.appendChild(section);
    container.scrollTop = container.scrollHeight;
}

function renderChatMessages(items, isInitialLoad = true) {
    const container = document.getElementById('chatMessages');
    if (!items || items.length === 0) {
        container.innerHTML = `<div class="chat-loading" style="padding:40px;"><div class="sidebar-empty-text">No messages yet</div></div>`;
        const chat = activeChatId ? openChats.get(String(activeChatId)) : null;
        if (chat) chat.lastMsgCount = 0;
        return;
    }

    // Full render — items is a merged stream of {type:'message',...} and {type:'attachment',...}.
    // Consecutive photos from the same sender collapse into ONE photo bubble,
    // the way a multi-image send looks on WhatsApp.
    MEDIA_GROUPS = [];
    container.innerHTML = groupPhotoItems(items).map(group =>
        group.kind === 'photos' ? renderPhotoGroup(group.items) : renderItem(group.item)
    ).join('');

    const chat = activeChatId ? openChats.get(String(activeChatId)) : null;
    if (chat) chat.lastMsgCount = items.length;
    if (isInitialLoad) container.scrollTop = container.scrollHeight;
}

function renderItem(item) {
    if (item.type === 'attachment') return renderAttachment(item);
    return renderOneMessage(item);
}

// Only plain images join a photo bubble; video and documents keep their own
// framed card because they carry a player / filename.
function isImageAttachment(item) {
    if (item.type !== 'attachment') return false;
    if (item.file_type === 'video' || (item.mime_type && item.mime_type.startsWith('video/'))) return false;
    if (item.file_type && item.file_type !== 'image') return false;
    if (item.file_type === 'document' || (item.mime_type && !item.mime_type.startsWith('image/'))) return false;
    return !!(item.file_url || item.thumbnail_url || item.expired);
}

function groupPhotoItems(items) {
    const groups = [];
    for (const item of items) {
        const last = groups[groups.length - 1];
        if (isImageAttachment(item) && last && last.kind === 'photos'
            && last.items[0].direction === item.direction) {
            last.items.push(item);
        } else {
            groups.push(isImageAttachment(item)
                ? { kind: 'photos', items: [item] }
                : { kind: 'single', item });
        }
    }
    return groups;
}

// ---------- photo bubbles (the picture IS the bubble) ----------
const MEDIA_RANK = { failed: 0, pending: 1, uploading: 1, uploaded: 2, sending: 2, sent: 3, expired: 3, delivered: 4, read: 5, seen: 5 };
const TICK_SINGLE = '<svg class="msg-tick" viewBox="0 0 16 11" width="13" height="10" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M1.6 6l3.3 3.3L13 1.4"/></svg>';
const TICK_DOUBLE = '<svg class="msg-tick" viewBox="0 0 23 11" width="18" height="10" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M1.6 6l3.3 3.3L13 1.4"/><path d="M10.4 9.3l3.3 3.3L22 4.7"/></svg>';

// Groups are registered while the chat renders; the registry resets each render
// so it can never grow past one conversation's worth of images.
let MEDIA_GROUPS = [];
function registerMediaGroup(urls) {
    MEDIA_GROUPS.push(urls.filter(Boolean));
    return MEDIA_GROUPS.length - 1;
}

function photoGroupRank(atts) {
    let worst = 99;
    atts.forEach(a => {
        const r = MEDIA_RANK[a.expired ? 'expired' : (a.upload_status || '')];
        if (r == null || r > 99) return;
        if (r < worst) worst = r;
    });
    return worst;
}

function photoReceiptHtml(atts, timeText, isAgent) {
    const r = photoGroupRank(atts);
    let mark = '';
    if (isAgent) {
        mark = r === 0 ? '<span class="pmb-word">Failed</span>'
            : r === 1 ? '<span class="pmb-word">Uploading\u2026</span>'
            : r === 2 ? '<span class="pmb-word">Sending\u2026</span>'
            : r >= 4 ? TICK_DOUBLE : TICK_SINGLE;
    }
    return `<span class="pmb-receipt">`
        + `<span class="pmb-time">${escapeHtml(timeText)}</span>${mark}</span>`;
}

function photoTileHtml(att, gid, pos, isLast, hidden, receipt) {
    let inner;
    if (att.expired) {
        inner = `<span class="pmb-gone">Photo removed</span>`;
    } else if (att.thumbnail_url || att.file_url) {
        // legacy rows have no stored dimensions, so the tile keeps the grid aspect
        const w = Number(att.width) || 0, h = Number(att.height) || 0;
        const ratio = (w > 0 && h > 0) ? ` style="aspect-ratio:${w}/${h}"` : '';
        // the bubble carries the lighter preview; the viewer loads full size
        inner = `<img src="${escapeHtml(att.thumbnail_url || att.file_url)}" alt="photo" loading="lazy" decoding="async"${ratio}>`;
    } else {
        inner = `<span class="pmb-pending"></span>`;
    }
    const more = (isLast && hidden > 0) ? `<span class="pmb-more">+${hidden}</span>` : '';
    const click = att.expired ? 'disabled' : `onclick="openViewer(${gid},${pos})"`;
    return `<button type="button" class="pmb-tile${att.expired ? ' is-expired' : ''}" title="${escapeHtml(att.expired ? 'Photo expired' : portalMediaLabel(att).txt)}" ${click}>`
        + `${inner}${more}${isLast ? receipt : ''}</button>`;
}

function renderPhotoGroup(atts) {
    const isAgent = atts[0].direction === 'outgoing';
    const time = formatTime(atts[0].created_at);
    const gid = registerMediaGroup(atts.map(a => a.expired ? '' : (a.file_url || a.thumbnail_url || '')));
    const receipt = photoReceiptHtml(atts, time, isAgent);
    const shown = atts.length <= 4 ? atts : atts.slice(0, 4);
    const hidden = atts.length <= 4 ? 0 : atts.length - 4;
    const cls = shown.length === 1 ? ' pmb-1' : shown.length === 2 ? ' pmb-2' : shown.length === 3 ? ' pmb-3' : ' pmb-4';
    const failed = isAgent ? atts.filter(a => !a.expired && a.upload_status === 'failed') : [];
    const retry = failed.length
        ? `<div class="pmb-actions"><button class="pmb-retry" onclick="retrySentMedia(${Number(failed[0].id) || 0})">Retry send</button></div>` : '';
    // WhatsApp treats a batch as one message, so the first caption describes
    // the whole group.
    const caption = (atts.find(a => a.caption) || {}).caption || '';
    return `<div class="chat-message ${isAgent ? 'agent' : 'customer'}">
        <div class="msg-bubble bubble-photos">
            ${caption ? `<div class="pmb-caption">${escapeHtml(caption).replace(/\n/g, '<br>')}</div>` : ''}
            <div class="pmb${cls}" role="group" aria-label="${atts.length} photo${atts.length > 1 ? 's' : ''}">${
                shown.map((att, i) => photoTileHtml(att, gid, i, i === shown.length - 1, i === shown.length - 1 ? hidden : 0, receipt)).join('')
            }</div>${retry}
        </div>
    </div>`;
}

function renderOneMessage(msg) {
    const isAgent = msg.isAdmin;
    const time = formatTime(msg.timestamp);
    const content = escapeHtml(msg.content || '').replace(/\n/g, '<br>');
    return `<div class="chat-message ${isAgent ? 'agent' : 'customer'}">
        <div class="msg-bubble">
            <div class="msg-content">${content}</div>
            <div class="msg-meta">
                ${isAgent ? '<span class="msg-type-badge">Manual</span>' : ''}
                <span class="msg-time">${time}</span>
                ${isAgent ? '<span class="msg-status msg-status-sent">&#10003;</span>' : ''}
            </div>
        </div>
    </div>`;
}

// ════════════════════════════════════════════════════════════
// TICKET THREAD (Help & Tickets / storefront)
// ════════════════════════════════════════════════════════════
// A storefront ticket's whole conversation is the `thread` column: the customer
// writes it in the account's Help & Tickets tab, so that is where the answer has
// to go back to. /tickets/:id/thread and /tickets/:id/reply are the portal's lane
// for it, and the staff view keeps internal events visible on purpose.
async function loadTicketThread(ticketId, showLoading = true) {
    const chat = openChats.get(String(ticketId));
    if (!chat || chat.threadLoading) return;
    chat.threadLoading = true;
    try {
        const data = await portalApi(`/portal/${portalSlug}/tickets/${encodeURIComponent(chat.ticket.id)}/thread`);
        if (!data.success) throw new Error(data.error || 'Failed to load thread');
        chat.entries = data.entries || [];
        chat.media = data.media || [];
        chat.ticket.request = data.ticket || null;
        if (data.ticket && data.ticket.status) chat.ticket.status = data.ticket.status;
        chat.threadLoaded = true;
        chat.lastMsgCount = chat.entries.length;
        if (String(ticketId) === activeChatId) renderTicketThread(chat, showLoading);
    } catch (error) {
        if (showLoading && String(ticketId) === activeChatId) {
            document.getElementById('chatMessages').innerHTML = '<div class="chat-loading">Failed to load ticket thread</div>';
        }
    } finally {
        chat.threadLoading = false;
    }
}

// What the customer actually asked for - the form behind the thread, which the
// WhatsApp view never had a way to show. Blank fields are dropped rather than
// rendered as empty rows.
function threadRequestCard(t) {
    if (!t) return '';
    const rows = [
        ['Order', t.order_id],
        ['Request', t.reason_label],
        ['Details', t.sub_label],
        ['Also said', t.other_text],
        ['Preference', t.preference],
        ['Contact via', t.contact_via],
        ['New address', t.new_address]
    ].filter(r => r[1] && String(r[1]).trim());
    const videoHref = safeHttpUrl(t.video_url);
    const video = videoHref
        ? `<a class="treq-link" href="${videoHref}" target="_blank" rel="noopener">Customer video</a>`
        : '';
    return `<div class="ticket-request-card">
        <div class="treq-head">
            <span class="treq-num">${escapeHtml(t.ticket_number || 'N/A')}</span>
            <span class="treq-status ${escapeHtml(t.status || 'open')}">${escapeHtml(statusLabel(t.status))}</span>
        </div>
        ${rows.map(r => `<div class="treq-row"><span class="treq-k">${escapeHtml(r[0])}</span><span class="treq-v">${escapeHtml(String(r[1]))}</span></div>`).join('')}
        ${video}
    </div>`;
}

// Customer uploads live on the ticket (ticket_attachments), not in the WhatsApp
// media store, so they get their own strip in the same shape as Shared Media.
function threadAttachmentStrip(images) {
    if (!images || !images.length) return '';
    return `<div class="ticket-attach-strip">
        <div class="chat-attach-head">── Ticket Attachments ──</div>
        ${images.map(u => `<div class="msg-attachment" onclick="openLightbox('${escapeJs(u)}', 'image')"><img src="${escapeHtml(u)}" alt="attachment" loading="lazy" decoding="async"></div>`).join('')}
    </div>`;
}

function renderThreadEntry(m) {
    const time = formatTime(m.at);
    const content = escapeHtml(m.text || '').replace(/\n/g, '<br>');
    if (m.role === 'event') {
        return `<div class="ticket-event${m.internal ? ' internal' : ''}"><span>${content}</span>${time ? `<span class="ticket-event-time">${time}</span>` : ''}</div>`;
    }
    const isAgent = m.role === 'agent';
    return `<div class="chat-message ${isAgent ? 'agent' : 'customer'}">
        <div class="msg-bubble">
            <div class="msg-content">${content}</div>
            <div class="msg-meta">
                ${isAgent ? `<span class="msg-type-badge">${m.ask ? 'Ask' : 'Reply'}</span>` : ''}
                <span class="msg-time">${time}</span>
            </div>
        </div>
    </div>`;
}

// Anchor hydrated support_media rows onto the thread entries they belong to,
// reproducing the desk's algorithm (desk.js issueAndConversationCard): entry
// media_ids are authoritative, thread_entry_idx is the legacy fallback, and
// anything left unclaimed belongs to the opening statement (the strip).
function threadMediaByEntry(entries, mediaList) {
    const anchored = (entries || []).map(() => []);
    const byId = {};
    (mediaList || []).forEach(md => { byId[md.id] = md; });
    const claimed = {};
    (entries || []).forEach((m, i) => {
        (m.mediaIds || []).forEach(id => {
            const md = byId[id];
            if (md && !claimed[md.id]) { anchored[i].push(md); claimed[md.id] = true; }
        });
    });
    (mediaList || []).forEach(md => {
        if (claimed[md.id]) return;
        const idx = md.thread_entry_idx;
        if (idx != null && idx >= 0 && idx < anchored.length) {
            anchored[idx].push(md); claimed[md.id] = true;
        }
    });
    return { anchored, claimed };
}

// Map a publicView support_media row onto the attachment shape renderPhotoGroup
// consumes, so a thread photo renders in the same bubble as the WhatsApp lane.
function threadMediaToAttachment(md, role, at, caption) {
    return {
        id: md.id,
        file_url: md.full_url,
        thumbnail_url: md.thumb_url,
        file_type: 'image',
        width: md.width,
        height: md.height,
        direction: role === 'agent' ? 'outgoing' : 'incoming',
        upload_status: md.upload_status,
        delivery_status: md.delivery_status,
        expired: md.expired,
        created_at: at || md.created_at,
        caption: caption || ''
    };
}

// One thread entry: text-only entries keep the plain bubble; entries carrying
// media render as a photo bubble whose caption is the message text (matching
// the desk's combined bubble). Events never carry media.
function renderThreadEntryWithMedia(m, mediaItems) {
    if (m.role === 'event' || !mediaItems || !mediaItems.length) return renderThreadEntry(m);
    const atts = mediaItems.map((md, idx) =>
        threadMediaToAttachment(md, m.role, m.at, idx === 0 ? (m.text || '') : ''));
    return renderPhotoGroup(atts);
}

function renderTicketThread(chat, isInitialLoad = true) {
    const container = document.getElementById('chatMessages');
    if (!container || !chat) return;
    if (!chat.threadLoaded) {
        container.innerHTML = '<div class="chat-loading"><div class="spinner"></div><span>Loading ticket thread...</span></div>';
        return;
    }
    const entries = chat.entries || [];
    const mediaList = chat.media || [];
    // Reset the lightbox registry so photo tiles index into this thread only.
    MEDIA_GROUPS = [];
    const { anchored, claimed } = threadMediaByEntry(entries, mediaList);
    const body = entries.length
        ? entries.map((m, i) => renderThreadEntryWithMedia(m, anchored[i])).join('')
        : '<div class="chat-loading" style="padding:24px;"><div class="sidebar-empty-text">No messages yet</div></div>';

    // Anything already shown inline must not repeat in the attachments strip.
    const shown = new Set();
    anchored.forEach(list => list.forEach(md => {
        if (md.full_url) shown.add(md.full_url);
        if (md.thumb_url) shown.add(md.thumb_url);
    }));
    const requestImages = ((chat.ticket.request && chat.ticket.request.images) || []).filter(u => !shown.has(u));
    const looseUrls = mediaList.filter(md => !claimed[md.id] && md.full_url && !shown.has(md.full_url)).map(md => md.full_url);
    container.innerHTML = threadRequestCard(chat.ticket.request) + body + threadAttachmentStrip(requestImages.concat(looseUrls));
    if (isInitialLoad) container.scrollTop = container.scrollHeight;
}

// Reply into the thread. No WhatsApp send: the Help & Tickets tab the customer is
// already reading is the delivery channel.
async function sendTicketReply(chat, message, mediaIds) {
    const input = document.getElementById('chatInput');
    const container = document.getElementById('chatMessages');
    mediaIds = Array.isArray(mediaIds) ? mediaIds : [];
    const msgDiv = document.createElement('div');
    msgDiv.className = 'chat-message agent';
    msgDiv.innerHTML = `<div class="msg-bubble"><div class="msg-content">${escapeHtml(message).replace(/\n/g, '<br>')}</div><div class="msg-meta"><span class="msg-type-badge">Reply</span><span class="msg-time">${formatTime(new Date().toISOString())}</span><span class="msg-status msg-status-sent">&#10003;</span></div></div>`;
    container.appendChild(msgDiv);
    container.scrollTop = container.scrollHeight;
    if (input) { input.value = ''; input.style.height = 'auto'; }

    try {
        const data = await portalApi(`/portal/${portalSlug}/tickets/${encodeURIComponent(chat.ticket.id)}/reply`, 'POST', { text: message, media_ids: mediaIds });
        if (!data.success) throw new Error(data.error || 'Failed to send reply');
        chat.entries = data.entries || chat.entries;
        if (Array.isArray(data.media)) chat.media = data.media;
        chat.ticket.status = 'awaiting';
        if (chat.ticket.request) chat.ticket.request.status = 'awaiting';
        // The chips are now part of the thread; clear the composer before redraw.
        pendingMedia = [];
        renderMediaPreview();
        // Full re-render (not the optimistic bubble) so a sent photo shows inline.
        renderTicketThread(chat, true);
        loadTickets();
    } catch (error) {
        msgDiv.classList.add('msg-failed');
        const meta = msgDiv.querySelector('.msg-meta');
        if (meta) meta.innerHTML += '<span class="msg-error">Failed</span>';
        showToast(error.message || 'Failed to send reply', 'error');
    }
}

async function sendMessage() {
    const input = document.getElementById('chatInput');
    const message = input.value.trim();
    if (!message || !activeChatId) return;
    const chat = openChats.get(String(activeChatId));
    if (!chat) return;

    // Optimistic
    const container = document.getElementById('chatMessages');
    const msgDiv = document.createElement('div');
    msgDiv.className = 'chat-message agent';
    msgDiv.innerHTML = `<div class="msg-bubble"><div class="msg-content">${escapeHtml(message).replace(/\n/g, '<br>')}</div><div class="msg-meta"><span class="msg-type-badge">Manual</span><span class="msg-time">${formatTime(new Date().toISOString())}</span><span class="msg-status msg-status-sent">&#10003;</span></div></div>`;
    container.appendChild(msgDiv);
    container.scrollTop = container.scrollHeight;
    input.value = ''; input.style.height = 'auto';

    try {
        const data = await portalApi(`/portal/${portalSlug}/chat/send`, 'POST', {
            phone: chat.ticket.phone, message, suggestedText: chat.lastAiReply
        });
        chat.lastAiReply = null;
        if (data.success) {
            await loadChatMessages(activeChatId, false);
        } else {
            msgDiv.classList.add('msg-failed');
            const meta = msgDiv.querySelector('.msg-meta');
            if (meta) meta.innerHTML += '<span class="msg-error">Failed</span>';
        }
    } catch (error) {
        msgDiv.classList.add('msg-failed');
        const meta = msgDiv.querySelector('.msg-meta');
        if (meta) meta.innerHTML += '<span class="msg-error">Failed</span>';
    }
}

// ══════════════════════════════════════════════════════════
// AI REPLY SUGGESTIONS
// ══════════════════════════════════════════════════════════
const aiSuggestPrefetch = new Map();
const AI_PREFETCH_FRESH_MS = 90 * 1000;

function aiSuggestKey(phone, ticketId) { return `${phone}:${ticketId || ''}`; }

async function aiSuggestFetch(phone, ticketId, prefetch = false) {
    const data = await portalApi(`/portal/${portalSlug}/ai/suggest-reply`, 'POST', { phone, ticketId, prefetch });
    if (!data.success) throw new Error(data.error || 'AI suggestions unavailable');
    return data;
}

function prefetchAiSuggestions(phone, ticketId) {
    if (!phone || !portalToken) return;
    const key = aiSuggestKey(phone, ticketId);
    const existing = aiSuggestPrefetch.get(key);
    if (existing && Date.now() - existing.at < AI_PREFETCH_FRESH_MS) return;
    aiSuggestPrefetch.set(key, { promise: aiSuggestFetch(phone, ticketId, true).catch(() => null), at: Date.now() });
}

function injectAiSuggestButton() {
    const inputArea = document.querySelector('#chatActiveContent .chat-input-area');
    if (!inputArea || document.getElementById('aiSuggestReplyBtn')) return;
    const suggestionsBox = document.createElement('div');
    suggestionsBox.id = 'aiSuggestions';
    inputArea.parentNode.insertBefore(suggestionsBox, inputArea);

    const btn = document.createElement('button');
    btn.type = 'button'; btn.id = 'aiSuggestReplyBtn';
    btn.title = 'AI: suggest replies'; btn.innerHTML = '✨';
    const sendBtn = document.getElementById('sendMessageBtn');
    inputArea.insertBefore(btn, sendBtn);

    btn.onclick = async () => {
        if (!activeChatId) { showToast('Open a chat first', 'error'); return; }
        const chat = openChats.get(String(activeChatId));
        if (!chat) return;
        const phone = chat.ticket.phone;
        const ticketId = chat.ticket.id;

        btn.disabled = true; btn.innerHTML = '…';
        suggestionsBox.classList.add('open');
        suggestionsBox.innerHTML = '<div class="ai-suggestions-note">Generating suggestions…</div>';
        try {
            const key = aiSuggestKey(phone, ticketId);
            const pre = aiSuggestPrefetch.get(key);
            let data = (pre && Date.now() - pre.at < AI_PREFETCH_FRESH_MS) ? await pre.promise : null;
            aiSuggestPrefetch.delete(key);
            if (!data || !data.suggestions) data = await aiSuggestFetch(phone, ticketId);

            if (!data.suggestions || !data.suggestions.length) {
                suggestionsBox.innerHTML = '<div class="ai-suggestions-note">No suggestions available.</div>';
            } else {
                suggestionsBox.innerHTML = '<div class="ai-suggestions-note">✨ Tap a draft to insert it:</div>';
                data.suggestions.forEach(s => {
                    const chip = document.createElement('button');
                    chip.type = 'button'; chip.className = 'ai-suggestion-chip';
                    chip.textContent = s;
                    chip.onclick = () => {
                        const inp = document.getElementById('chatInput');
                        if (inp) { inp.value = s; inp.focus(); inp.style.height = 'auto'; inp.style.height = Math.min(inp.scrollHeight, 120) + 'px'; }
                        chat.lastAiReply = s;
                        suggestionsBox.classList.remove('open'); suggestionsBox.innerHTML = '';
                    };
                    suggestionsBox.appendChild(chip);
                });
            }
        } catch (e) {
            suggestionsBox.innerHTML = `<div class="ai-suggestions-note">❌ ${e.message}</div>`;
        } finally { btn.disabled = false; btn.innerHTML = '✨'; }
    };
}

// ══════════════════════════════════════════════════════════
// RESOLVE TICKET
// ══════════════════════════════════════════════════════════
async function resolveCurrentTicket() {
    if (!activeChatId) return;
    const chat = openChats.get(String(activeChatId));
    if (!chat) return;
    const wasFollowUp = chat.ticket.status === 'follow_up';
    if (!confirm(wasFollowUp ? 'Follow-up complete — mark this ticket as resolved?' : 'Mark this ticket as resolved?')) return;
    try {
        const data = await portalApi(`/portal/${portalSlug}/tickets/${chat.ticket.id}`, 'PUT', { status: 'resolved' });
        if (data.success) {
            showToast(wasFollowUp ? 'Follow-up complete — ticket resolved!' : 'Ticket resolved!', 'success');
            chat.ticket.status = 'resolved';
            chat.ticket.followUpAt = '';
            closeChatTab(activeChatId);
            loadTickets();
        } else throw new Error(data.error);
    } catch (error) { showToast(error.message || 'Failed to resolve', 'error'); }
}

// ══════════════════════════════════════════════════════════
// FOLLOW-UP WORKFLOW
// ══════════════════════════════════════════════════════════
let followUpTicketId = null;

function statusLabel(status) {
    if (status === 'follow_up') return 'Follow-Up';
    // Set by a portal/desk reply: the ball is with the customer now.
    if (status === 'awaiting') return 'Awaiting customer';
    return status || 'open';
}

// Chip info for a scheduled follow-up: overdue/due formatting for badges
function followUpDueChip(followUpStr) {
    if (!followUpStr) return null;
    const due = new Date(followUpStr);
    if (isNaN(due.getTime())) return null;
    const now = new Date();
    const diffMs = due - now;
    const overdue = diffMs <= 0;
    let label;
    if (overdue) {
        const mins = Math.floor(-diffMs / 60000);
        if (mins < 60) label = `Overdue ${mins}m`;
        else if (mins < 1440) label = `Overdue ${Math.floor(mins / 60)}h`;
        else label = `Overdue ${Math.floor(mins / 1440)}d`;
    } else {
        const time = formatTime(followUpStr);
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const dueDay = new Date(due); dueDay.setHours(0, 0, 0, 0);
        const dayDiff = Math.round((dueDay - today) / 86400000);
        if (dayDiff === 0) label = `Today ${time}`;
        else if (dayDiff === 1) label = `Tomorrow ${time}`;
        else label = `${due.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${time}`;
    }
    const icon = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>';
    return { label: overdue ? label : `Due ${label}`, overdue, icon };
}

// DB timestamp → value for <input type="datetime-local"> (browser-local time)
function toLocalInputValue(date) {
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 16);
}

function openFollowUpModal() {
    if (!activeChatId) { showToast('Open a chat first', 'error'); return; }
    const chat = openChats.get(String(activeChatId));
    if (!chat) return;
    if (chat.ticket.status === 'resolved' || chat.ticket.status === 'closed') { showToast('Ticket is already resolved', 'error'); return; }
    followUpTicketId = chat.ticket.id;

    document.getElementById('followUpTicketRef').textContent =
        `${chat.ticket.name || 'Customer'} — ${chat.ticket.phone}`;
    document.getElementById('followUpDateTime').value =
        chat.ticket.followUpAt ? toLocalInputValue(new Date(chat.ticket.followUpAt)) : '';
    document.getElementById('followUpNote').value = chat.ticket.followUpNote || '';
    document.getElementById('followUpModal').style.display = 'flex';
}

function closeFollowUpModal() {
    document.getElementById('followUpModal').style.display = 'none';
    followUpTicketId = null;
}

async function saveFollowUp() {
    if (!followUpTicketId) return;
    const chat = openChats.get(String(followUpTicketId));
    if (!chat) { closeFollowUpModal(); return; }

    const dtValue = document.getElementById('followUpDateTime').value;
    const note = (document.getElementById('followUpNote').value || '').trim();
    const followUpAt = dtValue ? new Date(dtValue).toISOString() : '';

    const saveBtn = document.getElementById('followUpSaveBtn');
    saveBtn.disabled = true; saveBtn.textContent = 'Saving…';
    try {
        const data = await portalApi(`/portal/${portalSlug}/tickets/${chat.ticket.id}`, 'PUT', {
            status: 'follow_up',
            follow_up_at: followUpAt || null,
            follow_up_note: note || null
        });
        if (data.success) {
            chat.ticket.status = 'follow_up';
            chat.ticket.followUpAt = followUpAt;
            chat.ticket.followUpNote = note;
            showToast(followUpAt ? 'Follow-up scheduled — ticket moved to the Follow-Up list' : 'Ticket marked for follow-up', 'success');
            closeFollowUpModal();
            focusTab(chat.ticket.id);
            loadTickets();
        } else {
            showToast(data.error || 'Failed to schedule follow-up', 'error');
        }
    } catch (error) {
        showToast(error.message || 'Failed to schedule follow-up', 'error');
    } finally {
        saveBtn.disabled = false; saveBtn.textContent = 'Mark for Follow-Up';
    }
}

// ══════════════════════════════════════════════════════════
// CUSTOMER DETAILS PANEL
// ══════════════════════════════════════════════════════════
function toggleDetailsPanel() {
    const panel = document.getElementById('detailsPanel');
    detailsPanelOpen = !detailsPanelOpen;
    panel.classList.toggle('open', detailsPanelOpen);
    if (detailsPanelOpen && activeChatId) {
        const chat = openChats.get(String(activeChatId));
        if (chat) loadCustomerDetails(chat.ticket.phone);
    }
}

async function loadCustomerDetails(phone, forceRefresh = false) {
    const body = document.getElementById('detailsPanelBody');
    if (!body) return;

    // Check cache
    const cached = detailsCache.get(phone);
    if (!forceRefresh && cached && Date.now() - cached.at < DETAILS_CACHE_FRESH_MS) {
        renderDetailsPanel(cached.data);
        return;
    }

    body.innerHTML = '<div class="chat-loading"><div class="spinner"></div><span>Loading customer details...</span></div>';

    try {
        const data = await portalApi(`/portal/${portalSlug}/customers/${encodeURIComponent(phone)}/details`);
        if (data.success) {
            detailsCache.set(phone, { data, at: Date.now() });
            renderDetailsPanel(data);
        } else {
            body.innerHTML = '<div class="details-placeholder"><p>Failed to load details</p></div>';
        }
    } catch (error) {
        body.innerHTML = '<div class="details-placeholder"><p>Failed to load details</p></div>';
    }
}

function renderDetailsPanel(data) {
    const body = document.getElementById('detailsPanelBody');
    if (!body) return;
    const { customer, orders, returns, returnsConnected } = data;

    // Three collapsible rail cards, desk-style:
    //   · Customer Info       (expanded by default)
    //   · Order History       (collapsed)
    //   · Returns / Exchanges (collapsed)
    // Each head carries .desk-collapsible-bar and calls toggleCollapsible()
    // so the shared S object drives is-expanded / is-collapsed on the card.
    const chevron = '<svg class="desk-card-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    const custCount = customer?.totalOrders || 0;
    const retCount = (returns || []).length;

    let html = '';

    // ── Card 1: Customer Info ──
    html += `<div class="desk-card rail-customer${S.customerExpanded ? ' is-expanded' : ' is-collapsed'}" id="RailCustomerCard">
        <div class="desk-collapsible-bar" role="button" tabindex="0" onclick="toggleCollapsible('customerExpanded','RailCustomerCard')">
            <span class="desk-card-title">Customer Info<span class="desk-collapse-hint">${S.customerExpanded ? 'Click to collapse' : 'Click to expand'}</span></span>
            ${chevron}
        </div>
        <div class="desk-card-body"${S.customerExpanded ? '' : ' style="display:none"'}>
            ${customer.name ? `<div class="rr-row"><span class="rr-k">Name</span><span class="rr-v">${escapeHtml(customer.name)}</span></div>` : ''}
            <div class="rr-row"><span class="rr-k">Phone</span><span class="rr-v">${escapeHtml(customer.phone || '')}</span></div>
            ${customer.email ? `<div class="rr-row"><span class="rr-k">Email</span><span class="rr-v">${escapeHtml(customer.email)}</span></div>` : ''}
            ${customer.city ? `<div class="rr-row"><span class="rr-k">Location</span><span class="rr-v">${escapeHtml(customer.city)}${customer.province ? ', ' + escapeHtml(customer.province) : ''}</span></div>` : ''}
            <div class="rr-stats">
                <div class="rr-stat"><div class="rr-stat-num">${custCount}</div><div class="rr-stat-label">Orders</div></div>
                <div class="rr-stat"><div class="rr-stat-num">${retCount}</div><div class="rr-stat-label">Returns</div></div>
            </div>
        </div>
    </div>`;

    // ── Card 2: Order History ──
    const ordersCount = (orders || []).length;
    html += `<div class="desk-card rail-orders${S.ordersExpanded ? ' is-expanded' : ' is-collapsed'}" id="RailOrdersCard">
        <div class="desk-collapsible-bar" role="button" tabindex="0" onclick="toggleCollapsible('ordersExpanded','RailOrdersCard')">
            <span class="desk-card-title">Order History · ${ordersCount}<span class="desk-collapse-hint">${S.ordersExpanded ? 'Click to collapse' : 'Click to expand'}</span></span>
            ${chevron}
        </div>
        <div class="desk-card-body"${S.ordersExpanded ? '' : ' style="display:none"'}>`;
    if (ordersCount === 0) {
        html += '<div class="rr-empty">No orders on file</div>';
    } else {
        orders.forEach((order, idx) => {
            const statusClass = (order.status || 'pending').toLowerCase().replace(/\s+/g, '_');
            const open = idx === 0 ? ' is-open' : '';
            let itemsHtml = '';
            if (order.items && order.items.length) {
                itemsHtml = order.items.map(item => {
                    const name = escapeHtml(item.name || item.title || 'Item');
                    const qty = item.quantity || item.qty || 1;
                    const price = item.price ? `₹${parseFloat(item.price).toFixed(2)}` : '';
                    return `<div class="rr-order-row"><span class="k">${name} ×${qty}</span><span class="v">${price}</span></div>`;
                }).join('');
            }
            html += `<div class="rr-order-card${open}">
                <div class="rr-order-head" data-order-toggle>
                    <span class="rr-order-id">${escapeHtml(order.order_id || 'N/A')}</span>
                    <span class="rr-order-status ${statusClass}">${escapeHtml(order.status || 'unknown')}</span>
                </div>
                <div class="rr-order-body${idx === 0 ? '' : ' collapsed'}">
                    <div class="rr-order-row"><span class="k">Date</span><span class="v">${formatDate(order.created_at)}</span></div>
                    ${order.total ? `<div class="rr-order-row"><span class="k">Amount</span><span class="v">₹${parseFloat(order.total).toFixed(2)}</span></div>` : ''}
                    ${order.payment_method ? `<div class="rr-order-row"><span class="k">Payment</span><span class="v">${escapeHtml(order.payment_method)}</span></div>` : ''}
                    ${order.delivery_type ? `<div class="rr-order-row"><span class="k">Delivery</span><span class="v">${escapeHtml(order.delivery_type)}</span></div>` : ''}
                    ${order.product_name && !itemsHtml ? `<div class="rr-order-row"><span class="k">Product</span><span class="v">${escapeHtml(order.product_name)}</span></div>` : ''}
                    ${itemsHtml}
                    ${order.awb ? `<div class="rr-order-row"><span class="k">AWB</span><span class="v">${escapeHtml(order.awb)}</span></div>` : ''}
                    ${order.courier_name ? `<div class="rr-order-row"><span class="k">Courier</span><span class="v">${escapeHtml(order.courier_name)}</span></div>` : ''}
                    ${order.tracking_url ? `<div class="rr-order-row"><span class="k">Tracking</span><span class="v"><a href="${escapeHtml(order.tracking_url)}" target="_blank" rel="noopener">Track →</a></span></div>` : ''}
                </div>
            </div>`;
        });
    }
    html += '</div></div>';

    // ── Card 3: Returns & Exchanges ──
    html += `<div class="desk-card rail-returns${S.returnsExpanded ? ' is-expanded' : ' is-collapsed'}" id="RailReturnsCard">
        <div class="desk-collapsible-bar" role="button" tabindex="0" onclick="toggleCollapsible('returnsExpanded','RailReturnsCard')">
            <span class="desk-card-title">Returns / Exchanges · ${retCount}<span class="desk-collapse-hint">${S.returnsExpanded ? 'Click to collapse' : 'Click to expand'}</span></span>
            ${chevron}
        </div>
        <div class="desk-card-body"${S.returnsExpanded ? '' : ' style="display:none"'}>`;
    if (!returnsConnected) {
        html += '<div class="rr-empty">Returns server not connected</div>';
    } else if (retCount === 0) {
        html += '<div class="rr-empty">No return / exchange requests</div>';
    } else {
        returns.forEach(r => {
            const typeClass = (r.type || 'return').toLowerCase();
            const requestId = r.request_id || r.requestId || '';
            const returnsDashboardUrl = requestId
                ? `https://exchange-return-tracking.onrender.com/admin#requestId=${encodeURIComponent(requestId)}`
                : 'https://exchange-return-tracking.onrender.com/admin';
            html += `<div class="rr-return-card" data-returns-url="${escapeHtml(returnsDashboardUrl)}">
                <div class="rr-return-top">
                    <span class="rr-return-type ${typeClass}">${escapeHtml(r.type || 'return')}</span>
                    <span class="rr-return-status">${escapeHtml(r.status || 'unknown')}</span>
                </div>
                <div class="rr-return-order">Order ${escapeHtml(r.order_number || 'N/A')}</div>
                <div class="rr-return-items">
                    ${(r.items || []).map(item => `<div><span>${escapeHtml(item.name || 'Item')}</span><span>×${item.quantity || 1}</span></div>`).join('')}
                </div>
                ${r.created_at ? `<div class="rr-return-date">${formatDate(r.created_at)}</div>` : ''}
            </div>`;
        });
    }
    html += '</div></div>';

    body.innerHTML = html;

    // Order card toggles (per-order accordion inside the Orders card)
    body.querySelectorAll('[data-order-toggle]').forEach(head => {
        head.addEventListener('click', () => {
            const docBody = head.nextElementSibling;
            if (docBody) docBody.classList.toggle('collapsed');
        });
    });

    // Return/exchange card click opens the returns dashboard
    body.querySelectorAll('.rr-return-card').forEach(card => {
        card.addEventListener('click', () => {
            const url = card.dataset.returnsUrl || 'https://exchange-return-tracking.onrender.com/admin';
            window.open(url, '_blank');
        });
    });
}

// ══════════════════════════════════════════════════════════
// UTILITIES
// ══════════════════════════════════════════════════════════
function escapeHtml(text) {
    if (!text) return '';
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}
function escapeJs(text) { if (!text) return ''; return text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '\\"'); }
// video_url is typed straight into the storefront form, so a thread could carry an
// arbitrary string into a staff member's href. escapeHtml leaves quotes alone, so
// links are only rendered once they parse as http(s) and are attribute-safe.
function safeHttpUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    try {
        const u = new URL(raw);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
        return u.href.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    } catch (_) { return ''; }
}
function truncate(text, length) { if (!text) return ''; return text.length > length ? text.substring(0, length) + '...' : text; }
function formatFileSize(bytes) {
    if (!bytes || bytes === 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function formatDate(dateStr) {
    if (!dateStr) return '-';
    const date = new Date(dateStr);
    const now = new Date();
    const diff = now - date;
    if (diff < 60000) return 'Just now';
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}h`;
    if (diff < 604800000) return `${Math.floor(diff / 86400000)}d`;
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function formatTime(dateStr) {
    if (!dateStr) return '';
    const date = new Date(dateStr);
    const istOffsetMs = 5.5 * 60 * 60 * 1000;
    const istDate = new Date(date.getTime() + istOffsetMs);
    let hours = istDate.getUTCHours();
    const minutes = istDate.getUTCMinutes().toString().padStart(2, '0');
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12; hours = hours ? hours : 12;
    return `${hours}:${minutes} ${ampm}`;
}

function showToast(message, type = 'info') {
    const toast = document.getElementById('toast');
    toast.textContent = message;
    toast.className = `toast ${type} show`;
    setTimeout(() => toast.classList.remove('show'), 3000);
}

// ══════════════════════════════════════════════════════════
// EVENT LISTENERS
// ══════════════════════════════════════════════════════════
document.addEventListener('DOMContentLoaded', () => {
    init();

    const chatInput = document.getElementById('chatInput');
    if (chatInput) {
        chatInput.addEventListener('keypress', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
        });
        chatInput.addEventListener('input', () => {
            chatInput.style.height = 'auto';
            chatInput.style.height = Math.min(chatInput.scrollHeight, 120) + 'px';
        });
    }

    document.getElementById('loginForm')?.addEventListener('submit', handleLogin);
    document.getElementById('logoutBtn')?.addEventListener('click', logout);
    document.getElementById('ticketSearch')?.addEventListener('input', filterTickets);
    document.getElementById('statusFilter')?.addEventListener('change', filterTickets);
    document.getElementById('refreshTicketsBtn')?.addEventListener('click', loadTickets);
    document.getElementById('resolveChatBtn')?.addEventListener('click', resolveCurrentTicket);

    // Follow-Up workflow
    document.getElementById('followUpChatBtn')?.addEventListener('click', openFollowUpModal);
    document.getElementById('followUpSaveBtn')?.addEventListener('click', saveFollowUp);
    document.getElementById('followUpCancelBtn')?.addEventListener('click', closeFollowUpModal);
    document.getElementById('followUpModalClose')?.addEventListener('click', closeFollowUpModal);
    document.getElementById('followUpModal')?.addEventListener('click', (e) => {
        if (e.target.id === 'followUpModal') closeFollowUpModal();
    });
    document.getElementById('followUpFilterBtn')?.addEventListener('click', () => {
        document.getElementById('followUpFilterBtn').classList.toggle('active');
        filterTickets();
    });
    document.getElementById('toggleDetailsBtn')?.addEventListener('click', toggleDetailsPanel);
    document.getElementById('closeDetailsBtn')?.addEventListener('click', toggleDetailsPanel);
    document.getElementById('refreshDetailsBtn')?.addEventListener('click', () => {
        if (activeChatId) {
            const chat = openChats.get(String(activeChatId));
            if (chat) { detailsCache.delete(chat.ticket.phone); loadCustomerDetails(chat.ticket.phone, true); }
        }
    });
    document.getElementById('sendMessageBtn')?.addEventListener('click', sendMessage);

    // ── Media attachment handlers ──
    document.getElementById('attachImageBtn')?.addEventListener('click', () => {
        document.getElementById('chatImageInput')?.click();
    });
    document.getElementById('chatImageInput')?.addEventListener('change', handleFileSelect);

    // AI suggestions
    injectAiSuggestButton();

    // Inactivity
    attachInactivityListeners();

    // Unread filter
    document.getElementById('unreadFilterBtn')?.addEventListener('click', () => {
        document.getElementById('unreadFilterBtn')?.classList.toggle('active');
        filterTickets();
    });

    // ── Desk-shaped queue controls ──
    // Status tabs: 5 pills (All / Open / Awaiting / Follow-Up / Resolved) replace
    // the old <select id="statusFilter">. We keep the hidden select as a shim so
    // getFilteredTickets() can read the current value without a second source of
    // truth. Same wiring as the desk's queue tabs.
    document.querySelectorAll('#StatusTabs .desk-tab').forEach(btn => {
        btn.addEventListener('click', () => setStatusTab(btn.dataset.status || ''));
    });
    // Channel dropdown replaces the old 4-button .channel-toggle group. Value
    // feeds loadTickets() which sends ?channel= to /api/portal/:slug/tickets.
    document.getElementById('channelFilter')?.addEventListener('change', (e) => {
        currentChannelFilter = e.target.value || 'all';
        loadTickets();
    });
});

// ══════════════════════════════════════════════════════════
// MEDIA ATTACHMENTS
// ══════════════════════════════════════════════════════════
let pendingMedia = [];
const MEDIA_MAX = 5;
const MEDIA_MAX_BYTES = 10 * 1024 * 1024;
const MEDIA_TYPES = /^image\/(jpeg|jpg|png|webp|heic|heif)$/i;

function newMediaKey() { return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

// Browser -> Cloudinary direct upload (signed), with live byte progress.
function cloudinaryUpload(intent, file, onProgress) {
    return new Promise((resolve, reject) => {
        const up = (intent && intent.upload_params) || {};
        if (!up.cloud_name || !up.signature) { reject(new Error('Upload was not authorised')); return; }
        const url = `https://api.cloudinary.com/v1_1/${encodeURIComponent(up.cloud_name)}/image/upload`;
        const fd = new FormData();
        fd.append('file', file);
        fd.append('api_key', up.api_key);
        fd.append('timestamp', up.timestamp);
        fd.append('signature', up.signature);
        fd.append('public_id', up.public_id);
        if (up.eager) fd.append('eager', up.eager);
        if (up.transformation) fd.append('transformation', up.transformation);
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url, true);
        if (xhr.upload) xhr.upload.onprogress = (e) => {
            if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
        };
        xhr.onload = () => {
            let data = {};
            try { data = JSON.parse(xhr.responseText || '{}'); } catch (_) { data = {}; }
            if (xhr.status >= 200 && xhr.status < 300 && !data.error) resolve(data);
            else reject(new Error((data.error && data.error.message) || `Upload failed (${xhr.status})`));
        };
        xhr.onerror = () => reject(new Error('Network error during upload'));
        xhr.send(fd);
    });
}

// Client-side image compression using Canvas API
// Resizes large images and converts to WebP for massive size savings
async function compressImage(file, maxWidth = 1920, quality = 0.82) {
    if (!file.type.startsWith('image/') || file.type === 'image/gif') return file; // Skip non-images and GIFs
    if (file.size < 200 * 1024) return file; // Skip tiny images (< 200KB)

    return new Promise((resolve) => {
        const img = new Image();
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');

        img.onload = () => {
            let { width, height } = img;
            if (width > maxWidth) {
                height = Math.round((height * maxWidth) / width);
                width = maxWidth;
            }
            canvas.width = width;
            canvas.height = height;
            ctx.drawImage(img, 0, 0, width, height);

            // Convert to WebP for best compression (fallback to JPEG)
            const outputType = 'image/webp';
            canvas.toBlob(
                (blob) => {
                    if (blob && blob.size < file.size) {
                        const compressed = new File([blob], file.name.replace(/\.[^.]+$/, '.webp'), { type: outputType });
                        console.log(`[MEDIA] Compressed ${file.name}: ${(file.size/1024).toFixed(0)}KB → ${(compressed.size/1024).toFixed(0)}KB`);
                        resolve(compressed);
                    } else {
                        resolve(file); // Compression didn't help, use original
                    }
                },
                outputType,
                quality
            );
        };

        img.onerror = () => resolve(file); // On error, just use original
        img.src = URL.createObjectURL(file);
    });
}

function handleFileSelect(e) {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    const room = Math.max(0, MEDIA_MAX - pendingMedia.length);
    if (files.length > room) showToast(`Up to ${MEDIA_MAX} images per message`, 'error');
    files.slice(0, room).forEach((raw) => {
        if (!MEDIA_TYPES.test(raw.type || '')) { showToast(`${raw.name} isn\'t a supported image`, 'error'); return; }
        if (raw.size > MEDIA_MAX_BYTES) { showToast(`${raw.name} is over 10 MB`, 'error'); return; }
        const entry = { key: newMediaKey(), name: raw.name, status: 'pending', progress: 0, media_id: null, file: raw };
        pendingMedia.push(entry);
        // Compress large images client-side (Canvas -> WebP), then run the pipeline.
        compressImage(raw).then((file) => { entry.file = file; startMediaUpload(entry, file); });
    });
    renderMediaPreview();
    e.target.value = '';
}

// Signed intent -> browser upload -> server finalize, for one composer chip.
async function startMediaUpload(m, file) {
    const chat = activeChatId ? openChats.get(String(activeChatId)) : null;
    const channel = (chat && chat.ticket.channel) || 'whatsapp';
    // Thread tickets have no WhatsApp send-media lane, so bind the upload to the
    // ticket up front; the reply endpoint then stamps its thread position.
    const ticketRef = chat && chat.ticket.threadMode === 'thread'
        ? ((chat.ticket.request && chat.ticket.request.ticket_number) || null) : null;
    m.status = 'pending'; m.progress = 0; renderMediaPreview();
    try {
        const intent = await portalApi(`/portal/${portalSlug}/chat/media/intent`, 'POST', { channel, ticket_ref: ticketRef });
        m.media_id = intent.media_id; m.public_id = intent.public_id;
        await runMediaUpload(m, file, intent);
    } catch (e) {
        m.status = 'failed'; m.error = e.message || 'Could not start upload';
        showToast(m.error, 'error');
        renderMediaPreview();
    }
}

async function runMediaUpload(m, file, intent) {
    m.status = 'uploading'; m.progress = 0; renderMediaPreview();
    try {
        await cloudinaryUpload(intent, file, (p) => { m.progress = p; renderMediaPreview(); });
        const r = await portalApi(`/portal/${portalSlug}/chat/media/${m.media_id}/finalize`, 'POST', {});
        if (!r || !r.media) throw new Error((r && r.error) || 'Could not confirm upload');
        m.status = 'uploaded'; m.progress = 100;
        m.thumb_url = r.media.thumb_url; m.full_url = r.media.full_url; m.error = null;
    } catch (e) {
        m.status = 'failed'; m.error = e.message || 'Upload failed';
        showToast(`Image upload failed: ${m.error}`, 'error');
    }
    renderMediaPreview();
}

function retryMediaChip(key) {
    const m = pendingMedia.find((x) => x.key === key);
    if (!m || !m.file) { showToast('Re-select the image to retry', 'error'); return; }
    if (m.media_id) {
        portalApi(`/portal/${portalSlug}/chat/media/${m.media_id}/retry`, 'POST', {})
            .then((fresh) => runMediaUpload(m, m.file, fresh))
            .catch((e) => showToast((e.message) || 'Retry failed', 'error'));
    } else {
        startMediaUpload(m, m.file);
    }
}

function renderMediaPreview() {
    const bar = document.getElementById('imagePreviewBar');
    if (!bar) return;
    if (!pendingMedia.length) { bar.style.display = 'none'; bar.innerHTML = ''; return; }
    bar.style.display = 'flex';
    bar.innerHTML = pendingMedia.map((m) => {
        const label = m.status === 'uploaded' ? 'Ready'
            : m.status === 'uploading' ? `${m.progress}%`
            : m.status === 'failed' ? 'Failed' : 'Queued\u2026';
        const fill = m.status === 'uploading' ? `<div class="media-chip-fill" style="width:${m.progress}%"></div>` : '';
        const thumb = m.thumb_url ? `<img src="${escapeHtml(m.thumb_url)}" alt="">` : fill;
        const retry = m.status === 'failed'
            ? `<button class="media-chip-retry" onclick="retryMediaChip('${m.key}')">Retry</button>` : '';
        return `<div class="media-chip st-${m.status}" title="${escapeHtml(m.error || m.name)}">
            <div class="media-chip-thumb">${thumb}</div>
            <span class="media-chip-status">${label}</span>
            ${retry}
            <button class="media-chip-x" onclick="removePendingMedia('${m.key}')">&times;</button>
        </div>`;
    }).join('');
}

function removePendingMedia(key) {
    pendingMedia = pendingMedia.filter((m) => m.key !== key);
    renderMediaPreview();
}

// Send flow: images ride the Cloudinary lifecycle via send-media; a plain
// message still uses the original chat/send path.
const _originalSendMessage = sendMessage;
sendMessage = async function() {
    const input = document.getElementById('chatInput');
    const message = input?.value.trim() || '';
    const chat = activeChatId ? openChats.get(String(activeChatId)) : null;
    if (!chat) return;

    // Help & Tickets lane: the reply joins the ticket thread instead of going out
    // on WhatsApp, so it never enters the phone-keyed media path below. The attach
    // button already refuses a file on a thread chat; this is the belt-and-braces
    // guard for chips queued before the chat switched lanes.
    if (chat.ticket.threadMode === 'thread') {
        const ready = pendingMedia.filter((m) => m.status === 'uploaded' && m.media_id);
        const busy = pendingMedia.filter((m) => m.status === 'uploading' || m.status === 'pending');
        const failed = pendingMedia.filter((m) => m.status === 'failed');
        if (!ready.length && !message) return;
        if (busy.length) { showToast('Wait for the image uploads to finish', 'error'); return; }
        if (ready.length && failed.length) { showToast('Remove or retry the failed images first', 'error'); return; }
        await sendTicketReply(chat, message, ready.map((m) => m.media_id));
        return;
    }

    const ready = pendingMedia.filter((m) => m.status === 'uploaded' && m.media_id);
    const busy = pendingMedia.filter((m) => m.status === 'uploading' || m.status === 'pending');
    const failed = pendingMedia.filter((m) => m.status === 'failed');

    if (!ready.length && !message) { showToast('Nothing to send', 'error'); return; }
    if (busy.length) { showToast('Wait for the image uploads to finish', 'error'); return; }
    if (ready.length && failed.length) { showToast('Remove or retry the failed images first', 'error'); return; }

    if (ready.length) {
        try {
            const data = await portalApi(`/portal/${portalSlug}/chat/send-media`, 'POST', {
                phone: chat.ticket.phone,
                caption: message,
                media_ids: ready.map((m) => m.media_id)
            });
            if (!data.success) { showToast(data.error || 'Failed to send images', 'error'); return; }
            const errs = (data.sent || []).filter((s) => s.status === 'failed');
            if (errs.length) showToast(`${errs.length} image(s) failed to send`, 'error');
            pendingMedia = [];
            renderMediaPreview();
            if (input) { input.value = ''; input.style.height = 'auto'; }
            await loadChatMessages(activeChatId, false);
        } catch (e) {
            showToast('Failed to send media', 'error');
        }
        return;
    }

    // No images — fall through to the original text send.
    return _originalSendMessage();
};

// Load attachments for a phone and merge into chat display. Returns a single
// array combining the new support_media lifecycle (with live status) and the
// legacy attachments, dropping legacy image rows the lifecycle already shows.
async function loadAttachmentsForChat(phone) {
    try {
        const data = await portalApi(`/portal/${portalSlug}/attachments/${encodeURIComponent(phone)}`);
        if (!data.success) return [];
        const legacy = data.attachments || [];
        const lifecycle = data.media || [];
        const lcUrls = new Set(lifecycle.map((m) => m.file_url).filter(Boolean));
        const legacyUnique = legacy.filter((a) => !(a.file_url && lcUrls.has(a.file_url)));
        return lifecycle.concat(legacyUnique);
    } catch { return []; }
}

// Render an attachment in the chat
function renderAttachment(att) {
    const isAgent = att.direction === 'outgoing';
    const time = formatTime(att.created_at);
    const isLifecycle = att.source === 'support_media';
    const isImage = att.file_type === 'image' || (att.mime_type && att.mime_type.startsWith('image/'));
    const isVideo = att.file_type === 'video' || (att.mime_type && att.mime_type.startsWith('video/'));

    let attachHtml = '';
    if (isLifecycle && att.expired) {
        attachHtml = `<div class="msg-attachment msg-attachment-expired"><span class="file-icon">\ud83d\udcf7</span><span class="file-name">Image removed after case closure</span></div>`;
    } else if (isImage) {
        // Use thumbnail for display (loads faster), full image on click
        const displayUrl = att.thumbnail_url || att.file_url;
        attachHtml = att.file_url
            ? `<div class="msg-attachment" onclick="openLightbox('${escapeJs(att.file_url)}', 'image')"><img src="${escapeHtml(displayUrl)}" alt="attachment" loading="lazy" decoding="async"></div>`
            : `<div class="msg-attachment msg-attachment-expired"><span class="file-icon">\ud83d\udcf7</span><span class="file-name">Image unavailable</span></div>`;
    } else if (isVideo) {
        attachHtml = `<div class="msg-attachment" onclick="openLightbox('${escapeJs(att.file_url)}', 'video')"><video src="${escapeHtml(att.file_url)}" preload="metadata" loading="lazy" style="width:100%;border-radius:8px;"></video></div>`;
    } else {
        attachHtml = `<a class="msg-attachment-file" href="${escapeHtml(att.file_url)}" target="_blank"><span class="file-icon">📄</span><span class="file-name">${escapeHtml(att.file_name || 'File')}</span><span class="file-size">${formatFileSize(att.file_size)}</span></a>`;
    }

    if (att.caption) {
        attachHtml += `<div class="msg-content" style="margin-top:4px;font-size:12px;color:var(--text-secondary);">${escapeHtml(att.caption)}</div>`;
    }

    // Lifecycle images carry a real status chip (Uploading/Sending/Sent/
    // Delivered/Seen/Failed + Retry); legacy agent media keep the old tick.
    let statusHtml = '';
    if (isLifecycle) statusHtml = mediaStatusChip(att, isAgent);
    else if (isAgent) statusHtml = '<span class="msg-status msg-status-sent">&#10003;</span>';

    return `<div class="chat-message ${isAgent ? 'agent' : 'customer'}">
        <div class="msg-bubble">
            ${attachHtml}
            <div class="msg-meta">
                ${isAgent ? '<span class="msg-type-badge">Media</span>' : ''}
                <span class="msg-time">${time}</span>
                ${statusHtml}
            </div>
        </div>
    </div>`;
}

// Map a lifecycle row's raw statuses onto a single display label.
function portalMediaLabel(att) {
    if (att.expired) return { txt: 'Expired', cls: 'expired' };
    const us = att.upload_status, ds = att.delivery_status;
    if (us === 'failed') return { txt: 'Failed', cls: 'failed' };
    if (us === 'sending') return { txt: 'Sending\u2026', cls: 'sending' };
    if (ds === 'read') return { txt: 'Seen', cls: 'seen' };
    if (ds === 'delivered') return { txt: 'Delivered', cls: 'delivered' };
    if (us === 'seen') return { txt: 'Seen', cls: 'seen' };
    if (us === 'sent') return { txt: 'Sent', cls: 'sent' };
    if (us === 'uploaded') return { txt: 'Ready', cls: 'ready' };
    if (us === 'uploading') return { txt: 'Uploading\u2026', cls: 'sending' };
    return { txt: us || '', cls: us || '' };
}

function mediaStatusChip(att, isAgent) {
    if (!isAgent) return '';
    const s = portalMediaLabel(att);
    const retry = s.cls === 'failed'
        ? `<button class="msg-status-retry" onclick="retrySentMedia(${Number(att.id) || 0})">Retry</button>` : '';
    return `<span class="msg-status msg-status-${escapeHtml(s.cls)}">${escapeHtml(s.txt)}</span>${retry}`;
}

// Retry a send-stage failure: re-arm the row (finalize confirms the asset is
// still in Cloudinary) then re-invoke send-media for just that image.
function retrySentMedia(id) {
    const chat = activeChatId ? openChats.get(String(activeChatId)) : null;
    if (!chat || !id) return;
    portalApi(`/portal/${portalSlug}/chat/retry-media/${id}`, 'POST', {})
        .then((r) => {
            if (!r || !r.media) throw new Error((r && r.error) || 'Re-upload required');
            return portalApi(`/portal/${portalSlug}/chat/send-media`, 'POST', {
                phone: chat.ticket.phone, caption: '', media_ids: [id]
            });
        })
        .then(() => loadChatMessages(activeChatId, false))
        .catch((e) => showToast((e.message) || 'Retry failed', 'error'));
}

// Lightbox for full-size image/video viewing
function openLightbox(url, type) {
    const lb = document.createElement('div');
    lb.className = 'media-lightbox';
    lb.onclick = () => lb.remove();
    if (type === 'video') {
        lb.innerHTML = `<video src="${url}" controls autoplay style="max-width:90vw;max-height:90vh;border-radius:8px;"></video><button class="media-lightbox-close">&times;</button>`;
    } else {
        lb.innerHTML = `<img src="${url}" alt="full size"><button class="media-lightbox-close">&times;</button>`;
    }
    document.body.appendChild(lb);
    const x = lb.querySelector('.media-lightbox-close');
    if (x) x.onclick = (e) => { e.stopPropagation(); lb.remove(); };
}

// Fullscreen photo viewer for a message's batch: arrows, counter and Esc
// navigate the photos exactly like tapping a picture in WhatsApp does.
function openViewer(gid, pos) {
    const group = MEDIA_GROUPS[gid] || [];
    if (!group.length) return;
    let i = Math.max(0, Math.min(group.length - 1, Number(pos) || 0));
    const lb = document.createElement('div');
    lb.className = 'media-lightbox';
    function close() {
        document.removeEventListener('keydown', onKey);
        lb.remove();
    }
    function onKey(e) {
        if (e.key === 'Escape') close();
        else if (group.length > 1 && e.key === 'ArrowRight') { i = (i + 1) % group.length; paint(); }
        else if (group.length > 1 && e.key === 'ArrowLeft') { i = (i - 1 + group.length) % group.length; paint(); }
    }
    function paint() {
        lb.innerHTML = `<img src="${escapeHtml(group[i])}" alt="photo">`
            + `<button class="media-lightbox-close" aria-label="Close">&times;</button>`
            + (group.length > 1
                ? `<button class="lb-nav prev" aria-label="Previous photo">&#8249;</button>`
                + `<button class="lb-nav next" aria-label="Next photo">&#8250;</button>`
                + `<div class="lb-count">${i + 1} / ${group.length}</div>` : '');
        const x = lb.querySelector('.media-lightbox-close');
        if (x) x.onclick = (e) => { e.stopPropagation(); close(); };
        const p = lb.querySelector('.lb-nav.prev');
        if (p) p.onclick = (e) => { e.stopPropagation(); i = (i - 1 + group.length) % group.length; paint(); };
        const n = lb.querySelector('.lb-nav.next');
        if (n) n.onclick = (e) => { e.stopPropagation(); i = (i + 1) % group.length; paint(); };
    }
    lb.onclick = (e) => { if (e.target === lb) close(); };
    document.addEventListener('keydown', onKey);
    paint();
    document.body.appendChild(lb);
}
