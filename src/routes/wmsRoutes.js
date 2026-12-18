
'use strict';

/**
 * OFFCOMFRT WMS — Phase 1 API.
 *
 * MOUNTED AT /api/admin/wms (server.js). Two consequences of that mount point,
 * both verified against the existing code before this file was written:
 *
 *  1. adminLimiter (server.js: app.use('/api/admin', adminLimiter)) already covers
 *     every route here. No second limiter — stacking them would halve the
 *     effective budget of a warehouse scanner mid-shift.
 *  2. permissionGate from src/middleware/auth.js is NOT reused. It matches on
 *     req.path, which is relative to the router it was mounted on, and ends with
 *     `if (!matched) return next(); // unmapped routes stay open`. Mounted here it
 *     would match nothing and therefore allow everything. The gate below is
 *     WMS-local and fails closed instead.
 *
 * Permissions: the hub scopes (shipped, ship_orders, inventory, …) decide whether
 * an operator may reach an area at all; the dotted WMS verbs in
 * src/services/wms/permissions.js decide the individual action. Both are checked.
 *
 * Reads work whether or not the ledger is enabled — that is the whole point of
 * shadow mode. Writes require wms_ledger_enabled and answer 503 WMS_LEDGER_DISABLED
 * while it is off, so a flag cannot be bypassed by a client. Nothing here writes
 * manual_inventory.quantity.
 *
 * The router is built by a factory so the tests can inject a fake pool and a fake
 * verifier and exercise the real HTTP behaviour (401/403/503/409) without a
 * database. Requiring the module still exports a ready router for server.js.
 */

const express = require('express');

const db = require('../database/db');
const auth = require('../middleware/auth');
const ledgerDb = require('../services/wms/ledger-db');
const reservationsDb = require('../services/wms/reservations-db');
const shortOrdersDb = require('../services/wms/shortOrders-db');
const locationsDb = require('../services/wms/locations-db');
const reconcile = require('../services/wms/reconcile');
const settings = require('../services/wms/settings');
const wmsPerms = require('../services/wms/permissions');
const identity = require('../services/wms/identity');
const wmsDb = require('../services/wms/wmsDb');
const barcodesDb = require('../services/wms/barcodes-db');
const labels = require('../services/wms/labels');
const countsDb = require('../services/wms/counts-db');
const readSide = require('../services/wms/readSide');
const reports = require('../services/wms/reports');
const adjustmentsDb = require('../services/wms/adjustments-db');
const qcDb = require('../services/wms/qc-db');
const transfersDb = require('../services/wms/transfers-db');
const receivingDb = require('../services/wms/receiving-db');
const planningDb = require('../services/wms/planning-db');
const auditDb = require('../services/wms/audit-db');
const packingDb = require('../services/wms/packing-db');
const videosDb = require('../services/wms/videos-db');
const exceptionsDb = require('../services/wms/exceptions-db');
const usersDb = require('../services/wms/users-db');
const performanceDb = require('../services/wms/performance-db');
const integrationsSvc = require('../services/wms/integrations');
const videoStorage = require('../services/wms/videoStorage');
const jobsSvc = require('../services/wms/jobs');
const bcrypt = require('bcryptjs');

const API_VERSION = 'wms-phase1';

function createRouter(overrides = {}) {
    const deps = Object.assign({
        pool: db.pool,
        verifyToken: auth.verifyToken,
        hasPermission: auth.hasPermission,
        logOperatorActivity: auth.logOperatorActivity,
        ledgerDb,
        reservationsDb,
        shortOrdersDb,
        locationsDb,
        reconcile,
        settings,
        wmsPerms,
        identity,
        barcodesDb,
        labels,
        countsDb,
        readSide,
        reports,
        adjustmentsDb,
        qcDb,
        transfersDb,
        receivingDb,
        planningDb,
        auditDb,
        packingDb,
        videosDb,
        exceptionsDb,
        usersDb,
        performanceDb,
        integrationsSvc,
        videoStorage,
        jobsSvc,
        // Four-eyes step-up. approval_pin_hash (provisioned in add_wms_ledger.sql
        // and issued by POST /users/pin) is the DEDICATED step-up credential; when
        // an account has one, it is the only thing that can approve. password_hash
        // (the SAME bcrypt credential the Hub login checks in apiRoutes.js) is used
        // only for accounts that have not provisioned a PIN yet. No second login
        // system and no second credential store exist. The resolved value is the
        // credential KIND, so the approval row can say which one was proved.
        // Tests inject a fake so they never need a real hash.
        verifySupervisor: async (operatorRow, secret, { field = 'any' } = {}) => {
            const pin = operatorRow && operatorRow.approval_pin_hash;
            const password = operatorRow && operatorRow.password_hash;
            const hash = field === 'pin' ? pin : (field === 'password' ? password : (pin || password));
            if (!hash) return false;
            try {
                const match = await bcrypt.compare(String(secret || ''), hash);
                if (!match) return false;
                return field === 'pin' ? 'pin' : (field === 'password' ? 'password' : (pin ? 'pin' : 'password'));
            }
            catch (_e) { return false; }
        },
        isMissingTable: wmsDb.isMissingTable
    }, overrides);

    const router = express.Router();

    // ── error plumbing ─────────────────────────────────────────────────────

    /**
     * One shape for every failure. Database messages are logged, never returned —
     * they carry table and constraint names that have no business reaching a
     * browser console.
     */
    function fail(res, err, fallback = 'WMS request failed') {
        const known = err && err.code && String(err.code).startsWith('WMS_');
        const missing = deps.isMissingTable(err);
        const status = known && Number.isInteger(err.status) ? err.status : (missing ? 503 : 500);
        if (status >= 500) console.error('❌ WMS error:', err.message, err.code || '');
        return res.status(status).json({
            success: false,
            error: known ? err.message : (missing
                ? 'The WMS schema is not installed yet. Apply src/database/add_wms_ledger.sql.'
                : fallback),
            code: known ? err.code : (missing ? 'WMS_SCHEMA_MISSING' : 'WMS_INTERNAL')
        });
    }

    function asyncRoute(handler) {
        return (req, res) => Promise.resolve(handler(req, res)).catch((err) => fail(res, err));
    }

    function bodyOf(req) {
        return req.body && typeof req.body === 'object' ? req.body : {};
    }

    // The first hop of X-Forwarded-For, else the socket IP — recorded on every
    // ledger movement so the audit trail says where the button was pressed.
    function clientIp(req) {
        return (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim() || null;
    }

    // Reuse the caller's Idempotency-Key header (the shared api() always sends one
    // for a non-GET) so a network retry of a scan/approval cannot apply twice.
    function idemKey(req) {
        const b = bodyOf(req);
        return b.idempotencyKey || req.headers['idempotency-key'] || null;
    }

    // §9.7: after any event that can add stock, replay the short queue. Always
    // non-fatal — a replay failure must never turn a successful receiving/QC/
    // adjustment/count write into a 500. Inert unless wms_short_orders_enabled.
    async function safeReplayShortOrders(req) {
        try {
            return await deps.shortOrdersDb.replayPending(deps.pool, { actor: req.wms && req.wms.username });
        } catch (_) {
            return null;
        }
    }

    // ── authentication and the WMS permission gate ─────────────────────────

    router.use(deps.verifyToken);

    // The operator JWT was minted before wms_role existed and carries no WMS claim,
    // so the role is read from the row on every request. Revoking a warehouse
    // account therefore takes effect immediately, not at the next login.
    async function loadWmsIdentity(req) {
        const admin = req.admin || {};
        if (admin.role === 'admin') {
            return { operatorId: null, username: admin.username || 'admin', wmsRole: 'admin', status: 'Active' };
        }
        if (!admin.operatorId) {
            throw Object.assign(new Error('Operator identity missing from the session.'), { code: 'WMS_IDENTITY_REQUIRED', status: 401 });
        }
        const res = await deps.pool.query(
            'SELECT id, username, wms_role, wms_status, is_active FROM hub_operators WHERE id = $1',
            [admin.operatorId]
        );
        const row = res.rows && res.rows[0];
        if (!row || row.is_active === false) {
            throw Object.assign(new Error('This operator account is not active for the WMS.'), { code: 'WMS_ACCOUNT_INACTIVE', status: 403 });
        }
        return {
            operatorId: Number(row.id),
            username: row.username,
            wmsRole: deps.wmsPerms.normalizeRole(row.wms_role),
            status: row.wms_status || 'Active'
        };
    }

    /**
     * @param {string} permission dotted WMS verb, e.g. 'pack.orders'
     * @param {object} [opts]     hub    = legacy hub scope also required
     *                            ledger = require wms_ledger_enabled for this call
     */
    function wmsCan(permission, opts = {}) {
        return async (req, res, next) => {
            try {
                req.wms = await loadWmsIdentity(req);
                if (opts.hub && !deps.hasPermission(req.admin, opts.hub)) {
                    return res.status(403).json({
                        success: false,
                        code: 'WMS_HUB_SCOPE_MISSING',
                        error: `This section also needs the "${opts.hub}" area permission.`
                    });
                }
                if (!deps.wmsPerms.roleHasPermission(req.wms.wmsRole, permission)) {
                    return res.status(403).json({
                        success: false,
                        code: 'WMS_FORBIDDEN',
                        error: `Your WMS role (${req.wms.wmsRole}) may not perform "${permission}".`
                    });
                }
                req.wmsSettings = await deps.settings.loadSettings(deps.pool);
                if (opts.ledger && req.wmsSettings.wms_ledger_enabled !== true) {
                    return res.status(503).json({
                        success: false,
                        code: 'WMS_LEDGER_DISABLED',
                        error: 'The WMS ledger is switched off, so no warehouse stock may be written. Ask an admin to enable it.'
                    });
                }
                return next();
            } catch (err) {
                return fail(res, err, 'Could not check your WMS permissions.');
            }
        };
    }

    // The server-side twin of the plan's navigation gate 'any': every authenticated,
    // active WMS operator passes; there is no dotted verb to hold. It still loads the
    // identity (401/403 like wmsCan) and the settings, but skips roleHasPermission,
    // because 'any' is deliberately not a real capability in the matrix (§D reuse).
    function wmsAny() {
        return async (req, res, next) => {
            try {
                req.wms = await loadWmsIdentity(req);
                req.wmsSettings = await deps.settings.loadSettings(deps.pool);
                return next();
            } catch (err) {
                return fail(res, err, 'Could not check your WMS permissions.');
            }
        };
    }

    // ── meta ───────────────────────────────────────────────────────────────

    /** Health/flag probe. Needs a login, no verb. */
    router.get('/status', asyncRoute(async (req, res) => {
        const s = await deps.settings.loadSettings(deps.pool, { fresh: true });
        let schemaReady = true;
        let schemaError = null;
        try {
            await deps.pool.query('SELECT 1 FROM wms_settings LIMIT 1');
        } catch (err) {
            schemaReady = false;
            schemaError = deps.isMissingTable(err) ? 'tables missing' : 'unavailable';
        }
        res.json({
            success: true,
            version: API_VERSION,
            schemaReady,
            schemaError,
            flags: {
                wms_ledger_enabled: s.wms_ledger_enabled === true,
                // Mirroring requires the ledger; a mirror of an empty ledger is noise.
                wms_mirror_enabled: Boolean(s.wms_mirror_enabled && s.wms_ledger_enabled)
            },
            // Phase 1 promise, restated on the wire so no screen invents its own.
            productionSafety: {
                writesToManualInventory: false,
                mirrorIsCompatibilityOnly: true,
                cutoverRequiresSeparateApproval: true
            },
            settings: s
        });
    }));

    router.get('/permissions/matrix', asyncRoute(async (req, res) => {
        res.json({
            success: true,
            roles: deps.wmsPerms.ROLES,
            roleLabels: deps.wmsPerms.ROLE_LABELS,
            permissions: deps.wmsPerms.PERMISSIONS,
            matrix: deps.wmsPerms.permissionMatrix(),
            me: req.admin ? await loadWmsIdentity(req) : null
        });
    }));

    router.get('/settings', wmsCan('config.edit'), asyncRoute(async (req, res) => {
        res.json({ success: true, settings: req.wmsSettings, defaults: deps.settings.DEFAULTS });
    }));

    router.put('/settings/:key', wmsCan('config.edit'), asyncRoute(async (req, res) => {
        const { value, kind, label, hint } = bodyOf(req);
        const saved = await deps.settings.setSetting(deps.pool, {
            key: req.params.key, value, kind, label, hint, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.setting.update', `${req.params.key}=${saved && saved.value}`);
        res.json({ success: true, setting: saved });
    }));

    // ── stock reads ────────────────────────────────────────────────────────

    /**
     * Never cached. src/services/cache.js holds the Inventory Tower response for an
     * hour; a warehouse screen showing an hour-old bin count sends packers to
     * empty shelves. Every WMS read goes straight to the database.
     */
    router.get('/skus', wmsCan('catalog.view'), asyncRoute(async (req, res) => {
        const page = await deps.ledgerDb.getStockOverview(deps.pool, {
            limit: req.query.limit,
            offset: req.query.offset,
            cursor: req.query.cursor,
            search: req.query.search,
            buffer: req.wmsSettings.default_buffer,
            onlyWithLedger: String(req.query.ledgerOnly) === 'true'
        });
        res.json({ success: true, count: page.rows.length, buffer: req.wmsSettings.default_buffer, nextCursor: page.nextCursor || null, items: page.rows });
    }));

    // ── Phase 4 read side ──────────────────────────────────────────────
    //
    // Dashboard is the plan §14.1 aggregate. Reads work whether or not the ledger
    // is enabled (shadow mode); it never writes. Gated by reports.view, matching
    // the navigation table.
    router.get('/dashboard', wmsCan('reports.view'), asyncRoute(async (req, res) => {
        const snapshot = await deps.readSide.dashboardSnapshot(deps.pool, {
            reconcile: deps.reconcile, settings: req.wmsSettings
        });
        res.json(Object.assign({ success: true }, snapshot));
    }));

    // Phase 4C read side. Gate 'any' — every signed-in WMS operator reads the live
    // order/exchange queue they already work with. Pure reads, keyset-paginated.
    router.get('/orders', wmsAny(), asyncRoute(async (req, res) => {
        const page = await deps.readSide.ordersOverview(deps.pool, {
            limit: req.query.limit, cursor: req.query.cursor,
            status: req.query.status, search: req.query.search
        });
        res.json(Object.assign({ success: true }, page));
    }));

    router.get('/exchanges', wmsAny(), asyncRoute(async (req, res) => {
        const page = await deps.readSide.exchangesOverview(deps.pool, {
            limit: req.query.limit, cursor: req.query.cursor,
            status: req.query.status, carrier: req.query.carrier, label: req.query.label
        });
        res.json(Object.assign({ success: true }, page));
    }));

    // Phase 4D read side, made real in Phase 5. Forecast = ledger-backed Available/
    // Physical plus, once the planning tables exist, the live calculateForecast()
    // engine over the demand series, open POs and demand-event uplift (§11).
    router.get('/forecast', wmsCan('forecast.edit'), asyncRoute(async (req, res) => {
        const page = await deps.readSide.forecastOverview(deps.pool, {
            limit: req.query.limit, cursor: req.query.cursor, settings: req.wmsSettings
        });
        res.json(Object.assign({ success: true }, page));
    }));

    /** The report catalogue (§12): name, group and whether its source exists yet. */
    router.get('/reports', wmsCan('reports.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, reports: deps.reports.listReports() });
    }));

    /** One report, built live. { columns, rows, totalRows } or { available:false }. */
    router.get('/reports/:name', wmsCan('reports.view'), asyncRoute(async (req, res) => {
        const out = await deps.reports.runReport(deps.pool, req.params.name, req.query);
        if (out === null) {
            throw Object.assign(new Error('No such report.'), { code: 'WMS_UNKNOWN_REPORT', status: 404 });
        }
        res.json(Object.assign({ success: true }, out));
    }));

    router.get('/skus/:skuKey', wmsCan('catalog.view'), asyncRoute(async (req, res) => {
        const skuKey = deps.identity.normalizeSkuKey(req.params.skuKey);
        const reservations = await deps.reservationsDb.listActiveReservations(deps.pool, skuKey);
        const reserved = reservations.reduce((t, r) => t + r.qty, 0);
        const buffer = Number(req.wmsSettings.default_buffer);
        const [skuId, view, locations] = await Promise.all([
            deps.identity.resolveSkuId(deps.pool, skuKey),
            deps.ledgerDb.getStockView(deps.pool, skuKey, { reserved, buffer }),
            deps.ledgerDb.getLocationBalances(deps.pool, skuKey)
        ]);
        res.json({
            success: true,
            skuId,
            skuKey,
            reserved,
            buffer,
            reservations,
            locations,
            formulas: {
                physical: 'Sellable + Packing + QCHold + Damaged',
                available: 'Sellable − Reserved',
                shopify: 'max(0, Available − Buffer)'
            },
            ...view
        });
    }));

    router.get('/skus/:skuKey/ledger', wmsCan('catalog.view'), asyncRoute(async (req, res) => {
        const page = await deps.ledgerDb.getLedgerPage(deps.pool, deps.identity.normalizeSkuKey(req.params.skuKey), {
            limit: req.query.limit, offset: req.query.offset, type: req.query.type,
            actor: req.query.actor, ref: req.query.ref, from: req.query.from, to: req.query.to
        });
        res.json({ success: true, ...page });
    }));

    // ── barcodes and labels (Phase 2, plan §6) ────────────────────────────
    //
    // Minting a label is catalogue identity, not a stock movement, so these routes
    // are gated ONLY by their dotted permission (labels.print / barcode.replace) and
    // deliberately NOT by opts.ledger — a barcode can (and should) be printed while
    // the ledger flag is still off. None of them touch manual_inventory.quantity.

    router.get('/skus/:skuKey/barcode', wmsCan('labels.print'), asyncRoute(async (req, res) => {
        const skuKey = deps.identity.normalizeSkuKey(req.params.skuKey);
        const active = await deps.barcodesDb.getActiveBarcode(deps.pool, skuKey);
        const history = await deps.barcodesDb.listBarcodes(deps.pool, skuKey);
        res.json({ success: true, skuKey, active, history });
    }));

    /** Return the SKU's live label, minting it on first use, and render the ZPL. */
    router.post('/skus/:skuKey/barcode', wmsCan('labels.print'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const skuKey = deps.identity.normalizeSkuKey(req.params.skuKey);
        const { barcode, minted } = await deps.barcodesDb.ensureBarcode(deps.pool, {
            skuKey, actor: req.wms.username, reason: body.reason || null
        });
        const sku = await deps.identity.lookupSkuByKey(deps.pool, skuKey);
        const zpl = deps.labels.buildSkuLabelZpl({
            productName: sku.productName, size: sku.size, colour: body.colour || '',
            skuKey, barcodeValue: barcode.value, copies: body.copies || 1
        });
        await deps.barcodesDb.recordPrint(deps.pool, {
            actor: req.wms.username, kind: 'sku', skuKey, barcodeValue: barcode.value,
            copies: body.copies || 1, reason: body.reason || null
        });
        deps.logOperatorActivity(req, 'wms.barcode.mint', `${skuKey} ${barcode.value}`);
        res.status(minted ? 201 : 200).json({ success: true, minted, barcode, zpl });
    }));

    router.post('/skus/:skuKey/barcode/replace', wmsCan('barcode.replace'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const skuKey = deps.identity.normalizeSkuKey(req.params.skuKey);
        const result = await deps.barcodesDb.replaceBarcode(deps.pool, {
            skuKey, actor: req.wms.username, reason: body.reason
        });
        const sku = await deps.identity.lookupSkuByKey(deps.pool, skuKey);
        const zpl = deps.labels.buildSkuLabelZpl({
            productName: sku.productName, size: sku.size, colour: body.colour || '',
            skuKey, barcodeValue: result.current.value, copies: body.copies || 1
        });
        await deps.barcodesDb.recordPrint(deps.pool, {
            actor: req.wms.username, kind: 'sku', skuKey, barcodeValue: result.current.value,
            copies: body.copies || 1, reason: body.reason || 'replaced'
        });
        deps.logOperatorActivity(req, 'wms.barcode.replace', `${skuKey} ${result.previous || 'none'}→${result.current.value}`);
        res.json({ success: true, ...result, zpl });
    }));

    /** Reprint from the label queue by an explicit code, or print a location label. */
    router.post('/labels/print', wmsCan('labels.print'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const copies = body.copies || 1;
        if (body.kind === 'location') {
            const zpl = deps.labels.buildLocationLabelZpl({ code: body.code, barcodeValue: body.barcodeValue, copies });
            await deps.barcodesDb.recordPrint(deps.pool, { actor: req.wms.username, kind: 'location', barcodeValue: body.barcodeValue, copies, reason: body.reason || null });
            deps.logOperatorActivity(req, 'wms.label.print_location', String(body.barcodeValue || body.code || ''));
            return res.json({ success: true, kind: 'location', zpl });
        }
        if (!body.barcodeValue) {
            throw Object.assign(new Error('Provide a barcodeValue (or kind:location) to print.'), { code: 'WMS_BAD_REQUEST', status: 422 });
        }
        const resolved = await deps.barcodesDb.resolveBarcode(deps.pool, body.barcodeValue);
        const sku = await deps.identity.lookupSkuByKey(deps.pool, resolved.skuKey);
        const zpl = deps.labels.buildSkuLabelZpl({
            productName: sku.productName, size: sku.size, colour: body.colour || '',
            skuKey: resolved.skuKey, barcodeValue: resolved.value, copies
        });
        await deps.barcodesDb.recordPrint(deps.pool, { actor: req.wms.username, kind: 'sku', skuKey: resolved.skuKey, barcodeValue: resolved.value, copies, reason: body.reason || null });
        deps.logOperatorActivity(req, 'wms.label.print', resolved.value);
        res.json({ success: true, kind: 'sku', skuKey: resolved.skuKey, barcodeValue: resolved.value, zpl });
    }));

    /** Scanner read: turn a raw scan into a SKU (§6.5 routing, feeds §7 counts and §9 packing). */
    router.get('/barcode/:value', wmsCan('catalog.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...(await deps.barcodesDb.resolveBarcode(deps.pool, req.params.value)) });
    }));

    /**
     * The label print log (§14 Barcode labels, third tab: "print log + reprint
     * reason"). Read-only over wms_label_prints, reusing the existing
     * barcodesDb.listPrints — no new table, no new auth, no stock write.
     */
    router.get('/labels/prints', wmsCan('labels.print'), asyncRoute(async (req, res) => {
        const prints = await deps.barcodesDb.listPrints(deps.pool, {
            limit: req.query.limit, skuKey: req.query.skuKey || null
        });
        res.json({ success: true, prints });
    }));

    // ── locations ──────────────────────────────────────────────────────────

    router.get('/locations', wmsCan('catalog.view'), asyncRoute(async (req, res) => {
        const items = await deps.locationsDb.listLocations(deps.pool, {
            status: req.query.status || null,
            kind: req.query.kind || null,
            withStock: String(req.query.stock) !== 'false',
            limit: req.query.limit
        });
        res.json({ success: true, count: items.length, items });
    }));

    router.get('/locations/:code', wmsCan('catalog.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, location: await deps.locationsDb.getLocation(deps.pool, req.params.code) });
    }));

    router.post('/locations', wmsCan('locations.edit', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        if (body.rack && body.shelfCount) {
            const rack = await deps.locationsDb.createRack(deps.pool,
                { rackNumber: body.rack, shelfCount: body.shelfCount }, { actor: req.wms.username });
            deps.logOperatorActivity(req, 'wms.location.create_rack', `R${body.rack} × ${body.shelfCount}`);
            return res.status(201).json({ success: true, rack });
        }
        const created = await deps.locationsDb.createLocation(deps.pool, body, { actor: req.wms.username });
        deps.logOperatorActivity(req, 'wms.location.create', String(body.code || ''));
        return res.status(created.created ? 201 : 200).json({ success: true, ...created });
    }));

    router.patch('/locations/:code/status', wmsCan('locations.edit', { ledger: true }), asyncRoute(async (req, res) => {
        const location = await deps.locationsDb.setLocationStatus(deps.pool, req.params.code, {
            status: bodyOf(req).status, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.location.status', `${req.params.code} → ${location.status}`);
        res.json({ success: true, location });
    }));

    // ── movements ──────────────────────────────────────────────────────────

    /**
     * The direct ledger verb. Deliberately admin/supervisor only: the operational
     * flows (receiving, packing, QC, transfer) record movements through their own
     * endpoints, and this one exists for correcting a known mistake.
     */
    router.post('/ledger/move', wmsCan('ledger.move', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.ledgerDb.move(deps.pool, {
            skuKey: body.skuKey,
            type: body.type,
            qty: body.qty,
            from: body.from || null,
            to: body.to || null,
            refType: body.refType || 'Manual',
            ref: body.ref || null,
            reason: body.reason,
            actor: req.wms.username,
            actorRole: req.wms.wmsRole,
            ip: (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim(),
            idempotencyKey: body.idempotencyKey
        });
        deps.logOperatorActivity(req, 'wms.ledger.move', `${body.type} ${body.qty} ${body.skuKey}`);
        res.status(result.replayed ? 200 : 201).json({
            success: true, replayed: result.replayed,
            movement: result.movement, totals: result.totals, changed: result.changed
        });
    }));

    router.get('/ledger/reconcile', wmsCan('audit.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...(await deps.reconcile.reconcile(deps.pool, { limit: req.query.limit })) });
    }));

    /**
     * Read-only opening-balance comparison against legacy manual_inventory.
     * This is the evidence a cutover decision has to be made on — see
     * docs/WMS_PHASE1_BASELINE.md.
     */
    router.get('/ledger/baseline', wmsCan('reports.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...(await deps.ledgerDb.openingBaseline(deps.pool, { limit: req.query.limit })) });
    }));

    /**
     * Seed Sellable from legacy quantities. Dry run unless `dryRun:false` AND the
     * exact acknowledgement string are supplied, and the ledger flag must be on too.
     * Each seed row is idempotent per (sku, location), so a rerun is a no-op.
     */
    router.post('/ledger/seed-opening', wmsCan('adjustment.approve', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.ledgerDb.seedOpeningSellable(deps.pool, {
            dryRun: body.dryRun !== false,
            acknowledge: body.acknowledge,
            locationCode: body.locationCode,
            limit: body.limit,
            actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.ledger.seed_opening',
            result.dryRun ? 'dry run' : `seeded ${result.written}`);
        res.json({ success: true, ...result });
    }));

    // ── reservations and the packing lifecycle ─────────────────────────────

    router.post('/reservations', wmsCan('orders.create_manual', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        let result;
        try {
            result = await deps.reservationsDb.reserveOrder(deps.pool, {
                orderRef: body.orderRef, source: body.source || null, items: body.items, actor: req.wms.username
            });
        } catch (err) {
            // All-or-nothing shortage: reserve nothing (unchanged), but when the
            // §9.7 queue is enabled record the order as Short so it replays once
            // stock arrives. With the flag off the 409 propagates untouched.
            if (err && err.code === 'WMS_SHORT_STOCK' && await deps.settings.isShortOrdersEnabled(deps.pool)) {
                await deps.shortOrdersDb.recordShort(deps.pool, {
                    orderRef: body.orderRef, source: body.source || null, items: body.items,
                    detail: err.message, actor: req.wms.username
                }).catch(() => { /* the 409 is the honest answer regardless */ });
            }
            throw err;
        }
        deps.logOperatorActivity(req, 'wms.reservation.create', String(body.orderRef || ''));
        res.status(201).json({ success: true, ...result });
    }));

    router.get('/reservations/active', wmsCan('catalog.view'), asyncRoute(async (req, res) => {
        if (!req.query.sku) {
            throw Object.assign(new Error('The sku query parameter is required.'), { code: 'WMS_BAD_REQUEST', status: 422 });
        }
        const skuKey = deps.identity.normalizeSkuKey(req.query.sku);
        const items = await deps.reservationsDb.listActiveReservations(deps.pool, skuKey);
        res.json({ success: true, skuKey, reserved: items.reduce((t, r) => t + r.qty, 0), items });
    }));

    /** Reservation consumed, Sellable → Packing. */
    router.post('/reservations/pack-start', wmsCan('pack.orders', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.reservationsDb.startPacking(deps.pool, {
            orderRef: body.orderRef, skuKey: body.skuKey, qty: body.qty,
            packingLocationCode: body.packingLocationCode, reason: body.reason,
            idempotencyKey: body.idempotencyKey, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.packing.start', `${body.orderRef} ${body.skuKey} ×${body.qty}`);
        res.json({ success: true, ...result });
    }));

    /** Packing → outside the building; warehouse stock drops by the packed quantity. */
    router.post('/reservations/pack-complete', wmsCan('pack.orders', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.reservationsDb.completePacking(deps.pool, {
            orderRef: body.orderRef, skuKey: body.skuKey, qty: body.qty,
            packingLocationCode: body.packingLocationCode, idempotencyKey: body.idempotencyKey,
            actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.packing.complete', `${body.orderRef} ${body.skuKey} ×${body.qty}`);
        res.json({ success: true, ...result });
    }));

    /** Return packed units to the exact shelves they came from. */
    router.post('/reservations/abort', wmsCan('pack.supervise', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.reservationsDb.abortPacking(deps.pool, {
            orderRef: body.orderRef, skuKey: body.skuKey || null, reason: body.reason, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.packing.abort', String(body.orderRef || ''));
        res.json({ success: true, ...result });
    }));

    /** Cancellation before packing: release the reservation, move no stock. */
    router.post('/reservations/cancel', wmsCan('pack.orders', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        let result, cancelErr = null;
        try {
            result = await deps.reservationsDb.cancelOrder(deps.pool, {
                orderRef: body.orderRef, skuKey: body.skuKey || null, actor: req.wms.username
            });
        } catch (err) { cancelErr = err; }
        // Also drop the §9.7 short projection if this order is sitting in the queue
        // (inert when the flag is off, so the original 404 still propagates).
        const shortSync = await deps.shortOrdersDb.syncCancel(deps.pool, { orderRef: body.orderRef, actor: req.wms.username })
            .catch(() => ({ updated: false }));
        if (cancelErr) {
            // A short order has no reservation to release; that is expected. Only
            // report success when it really was in the short queue.
            if (!(shortSync && shortSync.updated)) throw cancelErr;
            deps.logOperatorActivity(req, 'wms.reservation.release', `${body.orderRef || ''} (short)`);
            return res.json({ success: true, orderRef: String(body.orderRef || ''), released: 0, shortCancelled: true });
        }
        deps.logOperatorActivity(req, 'wms.reservation.release', String(body.orderRef || ''));
        res.json({ success: true, ...result });
    }));

    // ── §9.7 short-order queue (WMS-owned projection, flag-gated) ──────────
    router.get('/short-orders', wmsCan('catalog.view'), asyncRoute(async (req, res) => {
        const listing = await deps.shortOrdersDb.listShort(deps.pool, { limit: req.query.limit });
        res.json({ success: true, ...listing });
    }));

    router.get('/short-orders/:ref/events', wmsCan('catalog.view'), asyncRoute(async (req, res) => {
        const events = await deps.shortOrdersDb.orderEvents(deps.pool, req.params.ref, { limit: req.query.limit });
        res.json({ success: true, orderRef: String(req.params.ref), events });
    }));

    // Manual replay of the queue. Booked through the same reservation verb as a
    // normal reserve (no new permission); returns how many orders recovered.
    router.post('/short-orders/replay', wmsCan('orders.create_manual', { ledger: true }), asyncRoute(async (req, res) => {
        const result = await deps.shortOrdersDb.replayPending(deps.pool, { actor: req.wms.username });
        deps.logOperatorActivity(req, 'wms.short_orders.replay', `recovered ${result.recovered || 0}`);
        res.json({ success: true, ...result });
    }));

    // ── stock counts (Phase 3, plan §7) ────────────────────────────────────
    //
    // Scanning a count records readings in wms_count_* and changes no live stock,
    // so those routes are gated only by count.run (NOT opts.ledger) — a shelf can
    // be counted while the ledger flag is still off. Approval is the one step that
    // writes stock (GoLive INITIAL_STOCK) or queues adjustments, so it requires
    // the ledger and the count.approve verb; a GoLive count additionally refuses
    // its own author (§7.1).

    router.get('/counts', wmsCan('count.run'), asyncRoute(async (req, res) => {
        res.json({ success: true, items: await deps.countsDb.listSessions(deps.pool, { state: req.query.state || null, limit: req.query.limit }) });
    }));

    router.post('/counts', wmsCan('count.run'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        let goLiveAlreadyApproved = false;
        if (body.kind === 'GoLive') {
            const prior = await deps.pool.query("SELECT 1 FROM wms_count_sessions WHERE kind = 'GoLive' AND state = 'Approved' LIMIT 1");
            goLiveAlreadyApproved = Boolean(prior.rows && prior.rows.length);
        }
        const session = await deps.countsDb.createSession(deps.pool, {
            kind: body.kind, actor: req.wms.username,
            blind: body.blind !== false, scope: body.scope,
            countMode: req.wmsSettings.count_mode === true, goLiveAlreadyApproved
        });
        deps.logOperatorActivity(req, 'wms.count.create', `${session.no} ${session.kind}`);
        res.status(201).json({ success: true, session });
    }));

    router.get('/counts/:id', wmsCan('count.run'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...(await deps.countsDb.getCount(deps.pool, Number(req.params.id))) });
    }));

    router.post('/counts/:id/shelf', wmsCan('count.run'), asyncRoute(async (req, res) => {
        const location = await deps.countsDb.selectShelf(deps.pool, {
            sessionId: Number(req.params.id), code: bodyOf(req).code || bodyOf(req).location, actor: req.wms.username
        });
        res.json({ success: true, location });
    }));

    router.post('/counts/:id/scan', wmsCan('count.run'), asyncRoute(async (req, res) => {
        const result = await deps.countsDb.scan(deps.pool, {
            sessionId: Number(req.params.id), barcode: bodyOf(req).barcode, actor: req.wms.username, idempotencyKey: bodyOf(req).idempotencyKey
        });
        res.json({ success: true, ...result });
    }));

    router.post('/counts/:id/remove-one', wmsCan('count.run'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const line = await deps.countsDb.removeOne(deps.pool, {
            sessionId: Number(req.params.id), skuKey: body.skuKey, locationId: body.locationId, actor: req.wms.username
        });
        res.json({ success: true, line });
    }));

    router.post('/counts/:id/submit', wmsCan('count.run'), asyncRoute(async (req, res) => {
        const session = await deps.countsDb.submit(deps.pool, { sessionId: Number(req.params.id), actor: req.wms.username });
        deps.logOperatorActivity(req, 'wms.count.submit', String(session.no || req.params.id));
        res.json({ success: true, session });
    }));

    router.post('/counts/:id/recount', wmsCan('count.approve'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const line = await deps.countsDb.recount(deps.pool, {
            sessionId: Number(req.params.id), skuKey: body.skuKey, locationId: body.locationId,
            recount: body.recount != null ? body.recount : body.final, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.count.recount', `${req.params.id} ${body.skuKey}`);
        res.json({ success: true, line });
    }));

    router.post('/counts/:id/approve', wmsCan('count.approve', { ledger: true }), asyncRoute(async (req, res) => {
        const result = await deps.countsDb.approve(deps.pool, { sessionId: Number(req.params.id), actor: req.wms.username });
        // A go-live approval turns count mode off as part of itself (§7.1 / §7.4).
        if (result.session.kind === 'GoLive') {
            try { await deps.settings.setSetting(deps.pool, { key: 'count_mode', value: false, kind: 'boolean', actor: req.wms.username }); } catch (_) { /* non-fatal */ }
        }
        deps.logOperatorActivity(req, 'wms.count.approve', `${result.session.no} ${result.movements}m/${result.adjustmentsQueued}a`);
        await safeReplayShortOrders(req);
        res.json({ success: true, ...result });
    }));

    router.post('/counts/:id/reject', wmsCan('count.approve'), asyncRoute(async (req, res) => {
        const session = await deps.countsDb.reject(deps.pool, { sessionId: Number(req.params.id), actor: req.wms.username, reason: bodyOf(req).reason });
        deps.logOperatorActivity(req, 'wms.count.reject', String(session.no || req.params.id));
        res.json({ success: true, session });
    }));

    // ── Phase 5 warehouse writes ───────────────────────────────────────────
    //
    // Every stock-changing flow below books through the GOVERNED ledger only
    // (adjustments/qc/transfers/receiving all call ledger-db), never a direct
    // balance UPDATE and never manual_inventory.quantity. Reads work in shadow
    // mode; anything that moves stock is gated opts.ledger so the flag cannot be
    // bypassed. Bookkeeping flows that touch no live stock (raising an adjustment,
    // receiving scans, POs, planning) are gated by their dotted verb alone.

    // ── stock adjustments (§8.4) ──
    // REQUEST and APPROVE are separate verbs and separate people. A request only
    // enqueues (no stock write); approval is what moves stock, through an
    // ADJUSTMENT movement, and refuses its own author four-eyes inside the service.
    router.get('/adjustments', wmsCan('adjustment.request'), asyncRoute(async (req, res) => {
        const page = await deps.adjustmentsDb.list(deps.pool, {
            state: req.query.state || null, skuKey: req.query.sku || null,
            limit: req.query.limit, cursor: req.query.cursor
        });
        res.json({ success: true, reasons: deps.adjustmentsDb.ADJ_REASONS, ...page });
    }));

    router.get('/adjustments/pending-count', wmsCan('adjustment.request'), asyncRoute(async (req, res) => {
        res.json({ success: true, pending: await deps.adjustmentsDb.pendingCount(deps.pool) });
    }));

    router.get('/adjustments/:id', wmsCan('adjustment.request'), asyncRoute(async (req, res) => {
        const adjustment = await deps.adjustmentsDb.get(deps.pool, req.params.id);
        if (!adjustment) throw Object.assign(new Error('No such adjustment.'), { code: 'WMS_NOT_FOUND', status: 404 });
        res.json({ success: true, adjustment });
    }));

    router.post('/adjustments', wmsCan('adjustment.request'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const adjustment = await deps.adjustmentsDb.request(deps.pool, {
            skuKey: body.skuKey, location: body.location, bucket: body.bucket,
            systemQty: body.systemQty, countedQty: body.countedQty, reason: body.reason,
            remarks: body.remarks, evidence: body.evidence, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.adjustment.request', String(adjustment.no || adjustment.id));
        res.status(201).json({ success: true, adjustment });
    }));

    router.post('/adjustments/:id/approve', wmsCan('adjustment.approve', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const adjustment = await deps.adjustmentsDb.decide(deps.pool, {
            id: req.params.id, actor: req.wms.username, actorRole: req.wms.wmsRole,
            decision: 'Approved', reason: body.reason || null, ip: clientIp(req)
        });
        deps.logOperatorActivity(req, 'wms.adjustment.approve', String(adjustment.no || adjustment.id));
        await safeReplayShortOrders(req);
        res.json({ success: true, adjustment });
    }));

    router.post('/adjustments/:id/reject', wmsCan('adjustment.approve'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const adjustment = await deps.adjustmentsDb.decide(deps.pool, {
            id: req.params.id, actor: req.wms.username, actorRole: req.wms.wmsRole,
            decision: 'Rejected', reason: body.reason || null
        });
        deps.logOperatorActivity(req, 'wms.adjustment.reject', String(adjustment.no || adjustment.id));
        res.json({ success: true, adjustment });
    }));

    // ── returns QC and damaged stock (§8.2) ──
    // Both tabs are DERIVED FROM BALANCES, never a queue table. Every decision is
    // one governed movement. A return can only reach Sellable through QC_PASS, so
    // an un-inspected return is structurally never sellable stock.
    router.get('/qc/hold', wmsCan('qc.decide'), asyncRoute(async (req, res) => {
        res.json({ success: true, items: await deps.qcDb.listQcHold(deps.pool, { limit: req.query.limit }) });
    }));

    router.get('/qc/damaged', wmsCan('qc.decide'), asyncRoute(async (req, res) => {
        res.json({ success: true, items: await deps.qcDb.listDamaged(deps.pool, { limit: req.query.limit }) });
    }));

    router.post('/qc/decide', wmsCan('qc.decide', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.qcDb.decide(deps.pool, {
            skuKey: body.skuKey, location: body.location, decision: body.decision,
            qty: body.qty, putAway: body.putAway, destination: body.destination,
            notes: body.notes, actor: req.wms.username, actorRole: req.wms.wmsRole,
            idempotencyKey: idemKey(req), ip: clientIp(req)
        });
        deps.logOperatorActivity(req, 'wms.qc.decide', `${body.decision} ${body.skuKey} ×${body.qty}`);
        await safeReplayShortOrders(req);
        res.json({ success: true, ...result });
    }));

    router.post('/qc/write-off', wmsCan('qc.decide', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.qcDb.writeOff(deps.pool, {
            skuKey: body.skuKey, location: body.location, qty: body.qty, reason: body.reason,
            actor: req.wms.username, actorRole: req.wms.wmsRole, idempotencyKey: idemKey(req), ip: clientIp(req)
        });
        deps.logOperatorActivity(req, 'wms.qc.write_off', `${body.skuKey} ×${body.qty}`);
        res.json({ success: true, ...result });
    }));

    router.post('/qc/return-manufacturer', wmsCan('qc.decide', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.qcDb.returnToManufacturer(deps.pool, {
            skuKey: body.skuKey, location: body.location, bucket: body.bucket,
            qty: body.qty, reason: body.reason, actor: req.wms.username, actorRole: req.wms.wmsRole,
            idempotencyKey: idemKey(req), ip: clientIp(req)
        });
        deps.logOperatorActivity(req, 'wms.qc.return_manufacturer', `${body.skuKey} ×${body.qty}`);
        res.json({ success: true, ...result });
    }));

    router.post('/qc/damage-found', wmsCan('qc.decide', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.qcDb.markDamaged(deps.pool, {
            skuKey: body.skuKey, location: body.location, qty: body.qty,
            destination: body.destination, what: body.what, actor: req.wms.username, actorRole: req.wms.wmsRole,
            idempotencyKey: idemKey(req), ip: clientIp(req)
        });
        deps.logOperatorActivity(req, 'wms.qc.damage_found', `${body.skuKey} ×${body.qty}`);
        await safeReplayShortOrders(req);
        res.json({ success: true, ...result });
    }));

    // ── bin transfers (§8.3) ──
    router.post('/transfers', wmsCan('stock.transfer', { ledger: true }), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.transfersDb.transfer(deps.pool, {
            skuKey: body.skuKey, qty: body.qty, fromLocation: body.fromLocation,
            toLocation: body.toLocation, bucket: body.bucket, reason: body.reason,
            actor: req.wms.username, actorRole: req.wms.wmsRole, idempotencyKey: idemKey(req), ip: clientIp(req)
        });
        deps.logOperatorActivity(req, 'wms.transfer', `${body.skuKey} ${body.fromLocation}→${body.toLocation} ×${body.qty}`);
        res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
    }));

    // What a shelf currently holds — feeds the transfer form's unit cap and the
    // Locations screen's per-bin view. Reuses the ledger balances, no new table.
    router.get('/locations/:code/stock', wmsCan('catalog.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, code: req.params.code, items: await deps.transfersDb.locationStock(deps.pool, req.params.code, { limit: req.query.limit }) });
    }));

    // ── inward receiving (§8.1) ──
    // Opening a session, scanning and correcting readings record no live stock,
    // so they need only inward.receive. Only CONFIRM writes the ledger, and it is
    // gated opts.ledger; an unapproved over-receipt is refused by the service.
    router.get('/receiving', wmsCan('inward.receive'), asyncRoute(async (req, res) => {
        const page = await deps.receivingDb.list(deps.pool, {
            state: req.query.state || null, limit: req.query.limit, cursor: req.query.cursor
        });
        res.json({ success: true, types: deps.receivingDb.INWARD_TYPES, ...page });
    }));

    router.post('/receiving', wmsCan('inward.receive'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const session = await deps.receivingDb.create(deps.pool, {
            type: body.type, poId: body.poId, location: body.location, notes: body.notes, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.receiving.create', String(session.no || session.id));
        res.status(201).json({ success: true, session });
    }));

    router.get('/receiving/:id', wmsCan('inward.receive'), asyncRoute(async (req, res) => {
        const view = await deps.receivingDb.get(deps.pool, req.params.id);
        if (!view) throw Object.assign(new Error('No such receiving session.'), { code: 'WMS_NOT_FOUND', status: 404 });
        res.json({ success: true, ...view });
    }));

    router.post('/receiving/:id/scan', wmsCan('inward.receive'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.receivingDb.scan(deps.pool, {
            sessionId: req.params.id, barcode: body.barcode, damaged: Boolean(body.damaged),
            actor: req.wms.username, idempotencyKey: idemKey(req)
        });
        res.json({ success: true, ...result });
    }));

    router.post('/receiving/:id/remove-one', wmsCan('inward.receive'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.receivingDb.removeOne(deps.pool, {
            sessionId: req.params.id, lineId: body.lineId, actor: req.wms.username, idempotencyKey: idemKey(req)
        });
        res.json({ success: true, ...result });
    }));

    router.post('/receiving/:id/approve-excess', wmsCan('inward.approve_excess'), asyncRoute(async (req, res) => {
        const session = await deps.receivingDb.approveExcess(deps.pool, { sessionId: req.params.id, actor: req.wms.username });
        deps.logOperatorActivity(req, 'wms.receiving.approve_excess', String(session.no || session.id));
        res.json({ success: true, session });
    }));

    router.post('/receiving/:id/state', wmsCan('inward.receive'), asyncRoute(async (req, res) => {
        const session = await deps.receivingDb.setState(deps.pool, req.params.id, bodyOf(req).state, req.wms.username);
        deps.logOperatorActivity(req, 'wms.receiving.state', `${session.no || req.params.id} → ${session.state}`);
        res.json({ success: true, session });
    }));

    router.post('/receiving/:id/confirm', wmsCan('inward.receive', { ledger: true }), asyncRoute(async (req, res) => {
        const result = await deps.receivingDb.confirm(deps.pool, {
            sessionId: req.params.id, actor: req.wms.username, actorRole: req.wms.wmsRole, ip: clientIp(req)
        });
        deps.logOperatorActivity(req, 'wms.receiving.confirm', `${result.session.no} ${result.movements}m`);
        await safeReplayShortOrders(req);
        res.json({ success: true, ...result });
    }));

    // ── purchase orders (§11.3) ──
    // POs never touch stock: they feed the forecast's on-order figure and are the
    // pre-fill a receiving session books against. Gated po.edit, not ledger.
    router.get('/purchase-orders', wmsCan('po.edit'), asyncRoute(async (req, res) => {
        const page = await deps.planningDb.listPurchaseOrders(deps.pool, {
            state: req.query.state || null, limit: req.query.limit, cursor: req.query.cursor
        });
        res.json({ success: true, states: deps.planningDb.PO_STATES, ...page });
    }));

    router.post('/purchase-orders', wmsCan('po.edit'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.planningDb.createPurchaseOrder(deps.pool, {
            manufacturerId: body.manufacturerId, expectedDate: body.expectedDate,
            notes: body.notes, lines: body.lines, state: body.state, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.po.create', String(result.po.no));
        res.status(201).json({ success: true, ...result });
    }));

    router.get('/purchase-orders/:id', wmsCan('po.edit'), asyncRoute(async (req, res) => {
        const result = await deps.planningDb.getPurchaseOrder(deps.pool, req.params.id);
        if (!result) throw Object.assign(new Error('No such purchase order.'), { code: 'WMS_NOT_FOUND', status: 404 });
        res.json({ success: true, ...result });
    }));

    router.post('/purchase-orders/:id/state', wmsCan('po.edit'), asyncRoute(async (req, res) => {
        const po = await deps.planningDb.setPurchaseOrderState(deps.pool, req.params.id, { state: bodyOf(req).state, actor: req.wms.username });
        deps.logOperatorActivity(req, 'wms.po.state', `${po.no} → ${po.state}`);
        res.json({ success: true, po });
    }));

    // ── manufacturers (§11.4) ──
    router.get('/manufacturers', wmsCan('po.edit'), asyncRoute(async (req, res) => {
        res.json({ success: true, items: await deps.planningDb.listManufacturers(deps.pool) });
    }));

    router.post('/manufacturers', wmsCan('po.edit'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const manufacturer = await deps.planningDb.createManufacturer(deps.pool, {
            name: body.name, leadTimeDays: body.leadTimeDays, moq: body.moq, notes: body.notes, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.manufacturer.create', String(manufacturer.name));
        res.status(201).json({ success: true, manufacturer });
    }));

    router.patch('/manufacturers/:id', wmsCan('po.edit'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const manufacturer = await deps.planningDb.updateManufacturer(deps.pool, req.params.id, {
            leadTimeDays: body.leadTimeDays, moq: body.moq, status: body.status, notes: body.notes, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.manufacturer.update', String(req.params.id));
        res.json({ success: true, manufacturer });
    }));

    // Attach planning overrides (default manufacturer, lead time, safety stock,
    // reorder point, buffer, cost) to a SKU. Feeds the forecast, writes no stock.
    router.post('/skus/:skuKey/planning', wmsCan('po.edit'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const planning = await deps.planningDb.upsertSkuPlanning(deps.pool, {
            skuKey: req.params.skuKey, manufacturerId: body.manufacturerId,
            leadTimeDays: body.leadTimeDays, safetyStock: body.safetyStock,
            reorderPoint: body.reorderPoint, shopifyBuffer: body.shopifyBuffer,
            cost: body.cost, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.sku.planning', String(req.params.skuKey));
        res.json({ success: true, planning });
    }));

    // ── demand events (§11.4) ──
    router.get('/demand-events', wmsCan('forecast.edit'), asyncRoute(async (req, res) => {
        res.json({ success: true, items: await deps.planningDb.listDemandEvents(deps.pool) });
    }));

    router.post('/demand-events', wmsCan('forecast.edit'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const event = await deps.planningDb.createDemandEvent(deps.pool, {
            name: body.name, multiplier: body.multiplier, startsOn: body.startsOn,
            endsOn: body.endsOn, affectedSkuKeys: body.affectedSkuKeys, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.demand_event.create', String(event.name));
        res.status(201).json({ success: true, event });
    }));

    router.post('/demand-events/:id/cancel', wmsCan('forecast.edit'), asyncRoute(async (req, res) => {
        const event = await deps.planningDb.cancelDemandEvent(deps.pool, req.params.id, { actor: req.wms.username });
        deps.logOperatorActivity(req, 'wms.demand_event.cancel', String(req.params.id));
        res.json({ success: true, event });
    }));

    // ── sales history (§11.2) ──
    // The demand series the forecast reads. Upserts by (sku, day); a re-import of
    // the same day replaces it. Writes no stock; feeds reorder calculations.
    router.post('/sales-history/import', wmsCan('forecast.edit'), asyncRoute(async (req, res) => {
        const body = bodyOf(req);
        const result = await deps.planningDb.importSalesHistory(deps.pool, body.rows || body, { actor: req.wms.username, source: body.source || 'csv' });
        deps.logOperatorActivity(req, 'wms.sales_history.import', `${result.upserted} upserted`);
        res.json({ success: true, ...result });
    }));

    // ── audit log (§14 Insight) ──
    // Read-only over the append-only wms_audit. Keyset-paged, filterable.
    router.get('/audit', wmsCan('audit.view'), asyncRoute(async (req, res) => {
        const page = await deps.auditDb.listAudit(deps.pool, {
            actor: req.query.actor || null, entity: req.query.entity || null,
            action: req.query.action || null, from: req.query.from || null,
            to: req.query.to || null, limit: req.query.limit, cursor: req.query.cursor
        });
        res.json({ success: true, ...page });
    }));

    // ── shadow mode ────────────────────────────────────────────────────────

    /**
     * Recompute the Shopify number from the four buckets and store it beside the
     * legacy number. Writes wms_stock_snapshot only — never manual_inventory.
     */
    router.post('/shadow/snapshot', wmsCan('reports.view', { ledger: true }), asyncRoute(async (req, res) => {
        const result = await deps.reconcile.computeShadowSnapshot(deps.pool, {
            defaultBuffer: req.wmsSettings.default_buffer, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.shadow.snapshot', `${result.skus} skus, ${result.diverging} diverging`);
        res.json({ success: true, ...result });
    }));

    router.get('/shadow/divergences', wmsCan('reports.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...(await deps.reconcile.getShadowDivergences(deps.pool, { limit: req.query.limit })) });
    }));

    router.get('/shadow/reservations', wmsCan('reports.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...(await deps.reconcile.reconcileReservations(deps.pool, { staleHours: req.query.staleHours })) });
    }));

    // ══════════════════════════════════════════════════════════════════════
    // PHASE 6 — PACKING, VIDEO, EXCEPTIONS, ROLES, INTEGRATIONS (§9, §10, §13)
    // ══════════════════════════════════════════════════════════════════════
    // Reads work in shadow mode. Every route that MOVES STOCK (start/complete/
    // abort, exception Abort) is gated with { ledger: true } so a disabled
    // wms_ledger_enabled flag answers 503 and no production stock can be written
    // through Phase 6 while the flags are off. Scan/ack/poll touch only the
    // session bookkeeping, so they need pack.orders but not the ledger gate.

    // ── packing stations (§9.3) ────────────────────────────────────────────
    router.post('/stations', wmsCan('locations.edit'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        const result = await deps.packingDb.openStation(deps.pool, {
            code: b.code, name: b.name, packingLocationCode: b.packingLocationCode,
            device: b.device, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.station.open', String(b.code || ''));
        res.status(201).json({ success: true, ...result });
    }));

    router.get('/stations', wmsCan('catalog.view'), asyncRoute(async (req, res) => {
        const items = await deps.packingDb.listStations(deps.pool, { includeInactive: req.query.includeInactive === 'true' });
        res.json({ success: true, items });
    }));

    // ── the packing session (§9.2, §9.4, §9.5) ─────────────────────────────
    router.post('/packing/start', wmsCan('pack.orders', { ledger: true }), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        const result = await deps.packingDb.startSession(deps.pool, {
            orderRef: b.orderRef, stationCode: b.stationCode, actor: req.wms.username, idempotencyKey: idemKey(req)
        });
        deps.logOperatorActivity(req, 'wms.packing.session.start', String(b.orderRef || ''));
        res.json({ success: true, ...result });
    }));

    router.post('/packing/scan', wmsCan('pack.orders'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        const result = await deps.packingDb.recordScan(deps.pool, {
            sessionId: b.sessionId, barcodeValue: b.barcodeValue, offsetMs: b.offsetMs,
            actor: req.wms.username, idempotencyKey: idemKey(req)
        });
        res.json({ success: true, scan: result });
    }));

    router.post('/packing/ack', wmsCan('pack.orders'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        res.json({ success: true, ...(await deps.packingDb.acknowledgeScan(deps.pool, { sessionId: b.sessionId, actor: req.wms.username })) });
    }));

    router.post('/packing/poll', wmsCan('pack.orders'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        res.json({ success: true, ...(await deps.packingDb.pollStation(deps.pool, { stationId: b.stationId, stationCode: b.stationCode, actor: req.wms.username })) });
    }));

    router.post('/packing/complete', wmsCan('pack.orders', { ledger: true }), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        const result = await deps.packingDb.completeSession(deps.pool, { sessionId: b.sessionId, actor: req.wms.username });
        deps.logOperatorActivity(req, 'wms.packing.session.complete', String(b.sessionId || ''));
        res.json({ success: true, ...result });
    }));

    router.post('/packing/abort', wmsCan('pack.orders', { ledger: true }), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        const result = await deps.packingDb.abortSession(deps.pool, { sessionId: b.sessionId, reason: b.reason, actor: req.wms.username });
        deps.logOperatorActivity(req, 'wms.packing.session.abort', String(b.sessionId || ''));
        res.json({ success: true, ...result });
    }));

    router.get('/packing/sessions', wmsCan('catalog.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, items: await deps.packingDb.listOpenSessions(deps.pool, { limit: req.query.limit }) });
    }));

    router.get('/packing/session/:id', wmsCan('catalog.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...(await deps.packingDb.getSession(deps.pool, req.params.id)) });
    }));

    // ── packing video (§10). Bytes go browser → R2; only URLs/hashes pass here.
    router.post('/videos/start', wmsCan('pack.orders'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        res.json({ success: true, ...(await deps.videosDb.startVideo(deps.pool, {
            orderRef: b.orderRef, sessionId: b.sessionId, stationId: b.stationId, actor: req.wms.username,
            codec: b.codec, width: b.width, height: b.height, bitRateKbps: b.bitRateKbps, partDurationMs: b.partDurationMs
        })) });
    }));

    router.post('/videos/part/presign', wmsCan('pack.orders'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        const found = await deps.videosDb.getVideo(deps.pool, { orderRef: b.orderRef });
        const signed = deps.videoStorage.presignPart({
            orderRef: found.video.orderRef, videoId: found.video.id, partNo: Number(b.partNo),
            expiresSec: Math.min(Math.max(Number(b.expiresSec) || 900, 30), 3600)
        });
        res.json({ success: true, ...signed });
    }));

    router.post('/videos/part', wmsCan('pack.orders'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        res.json({ success: true, ...(await deps.videosDb.uploadPart(deps.pool, {
            videoId: b.videoId, orderRef: b.orderRef, partNo: b.partNo, sha256: b.sha256,
            etag: b.etag, sizeBytes: b.sizeBytes, offsetMs: b.offsetMs, actor: req.wms.username
        })) });
    }));

    router.post('/videos/complete', wmsCan('pack.orders'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        res.json({ success: true, ...(await deps.videosDb.completeVideo(deps.pool, { videoId: b.videoId, orderRef: b.orderRef, parts: b.parts, actor: req.wms.username })) });
    }));

    router.post('/videos/fail', wmsCan('pack.orders'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        res.json({ success: true, ...(await deps.videosDb.failVideo(deps.pool, { videoId: b.videoId, orderRef: b.orderRef, reason: b.reason, actor: req.wms.username })) });
    }));

    router.post('/videos/delivered', wmsCan('pack.orders'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        res.json({ success: true, ...(await deps.videosDb.markDelivered(deps.pool, { orderRef: b.orderRef, deliveredAt: b.deliveredAt, actor: req.wms.username })) });
    }));

    router.get('/videos', wmsCan('video.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...(await deps.videosDb.listVideos(deps.pool, { search: req.query.search, status: req.query.status, limit: req.query.limit, cursor: req.query.cursor })) });
    }));

    router.get('/videos/:orderRef', wmsCan('video.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...(await deps.videosDb.getVideo(deps.pool, { orderRef: req.params.orderRef })) });
    }));

    // Every view/download is audited inside presignView (§10.3, §19).
    router.post('/videos/view', wmsCan('video.view'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        res.json({ success: true, ...(await deps.videosDb.presignView(deps.pool, { orderRef: b.orderRef, kind: b.kind === 'download' ? 'download' : 'view', actor: req.wms.username, ip: clientIp(req) })) });
    }));

    router.post('/videos/legal-hold', wmsCan('video.view'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        res.json({ success: true, ...(await deps.videosDb.setLegalHold(deps.pool, { orderRef: b.orderRef, hold: b.hold === true, actor: req.wms.username, reason: b.reason })) });
    }));

    // ── exceptions and four-eyes (§9.6) ────────────────────────────────────
    router.post('/exceptions', wmsCan('pack.orders'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        const result = await deps.exceptionsDb.raiseException(deps.pool, {
            orderRef: b.orderRef, sessionId: b.sessionId, stationId: b.stationId, type: b.type, note: b.note, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.exception.raise', String(b.type || ''));
        res.status(201).json({ success: true, ...result });
    }));

    router.get('/exceptions', wmsCan('pack.orders'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...(await deps.exceptionsDb.listExceptions(deps.pool, { status: req.query.status || 'Open', limit: req.query.limit, cursor: req.query.cursor })) });
    }));

    // Abort moves stock → ledger gated. The supervisor secret is verified against
    // their dedicated approval PIN (Hub password only until one is issued) and
    // never logged or stored. Attempts are throttled by wms_stepup_throttle.
    router.post('/exceptions/:id/resolve', wmsCan('pack.supervise', { ledger: true }), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        const result = await deps.exceptionsDb.resolveException(deps.pool, {
            exceptionId: req.params.id, resolution: b.resolution, note: b.note,
            supervisorUsername: b.supervisorUsername, supervisorSecret: b.supervisorSecret,
            supervisorEmail: b.supervisorEmail,
            emailRequired: req.wmsSettings && req.wmsSettings.supervisor_email_required === true,
            verifySupervisor: deps.verifySupervisor, actor: req.wms.username
        });
        deps.logOperatorActivity(req, 'wms.exception.resolve', `${req.params.id} ${b.resolution}`);
        res.json({ success: true, ...result });
    }));

    // ── users and roles over hub_operators (§17). NO second login. ──────────
    router.get('/users', wmsCan('users.manage'), asyncRoute(async (req, res) => {
        const roster = await deps.usersDb.listOperators(deps.pool);
        // The roster cannot say who is reading it; the client needs that to know on
        // which row to offer the self-service approval-PIN form.
        res.json({ success: true, ...roster, me: req.wms.username });
    }));

    router.post('/users/role', wmsCan('users.manage'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        const result = await deps.usersDb.setRole(deps.pool, { operatorId: b.operatorId, username: b.username, role: b.role, actor: req.wms.username });
        deps.logOperatorActivity(req, 'wms.user.role', `${b.username || b.operatorId}=${b.role}`);
        res.json({ success: true, ...result });
    }));

    router.post('/users/status', wmsCan('users.manage'), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        const result = await deps.usersDb.setStatus(deps.pool, { operatorId: b.operatorId, username: b.username, status: b.status, actor: req.wms.username });
        deps.logOperatorActivity(req, 'wms.user.status', `${b.username || b.operatorId}=${b.status}`);
        res.json({ success: true, ...result });
    }));

    router.get('/roles', wmsCan('users.manage'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...deps.usersDb.matrix() });
    }));

    // §9.6/§19: an operator issues their OWN approval PIN (and may save the WMS
    // contact email here too). Identity only — no verb — because a supervisor who
    // cannot sign in to the Hub screen must still be able to set the credential
    // they will approve with. The route never accepts another operator's name and
    // never echoes a secret or a hash back.
    router.post('/users/pin', wmsAny(), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        const result = await deps.usersDb.setApprovalCredential(deps.pool, {
            username: req.wms.username, actor: req.wms.username,
            secret: b.secret, currentSecret: b.currentSecret, email: b.email
        });
        deps.logOperatorActivity(req, 'wms.user.pin', result.pinChanged ? 'set' : 'email');
        res.json({ success: true, ...result });
    }));

    // Self-revoke needs no verb; revoking someone else is an admin action.
    router.post('/users/pin/clear', wmsAny(), asyncRoute(async (req, res) => {
        const b = bodyOf(req);
        const target = String(b.username || '').trim();
        const isSelf = !target || target === req.wms.username;
        if (!isSelf && !deps.wmsPerms.roleHasPermission(req.wms.wmsRole, 'users.manage')) {
            return res.status(403).json({ success: false, code: 'WMS_FORBIDDEN', error: 'Only an admin can revoke another operator\'s approval PIN.' });
        }
        const result = await deps.usersDb.clearApprovalCredential(deps.pool, {
            username: isSelf ? req.wms.username : target, actor: req.wms.username, byAdmin: !isSelf
        });
        deps.logOperatorActivity(req, 'wms.user.pin', `cleared ${target || req.wms.username}`);
        res.json({ success: true, ...result });
    }));

    // ── packer performance (§14 Insight). Read-only. ───────────────────────
    router.get('/performance/packers', wmsCan('reports.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...(await deps.performanceDb.packerSummary(deps.pool, { from: req.query.from, to: req.query.to })) });
    }));

    router.get('/performance/scans', wmsCan('reports.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...(await deps.performanceDb.wrongScansFor(deps.pool, { username: req.query.username, limit: req.query.limit })) });
    }));

    // ── integrations: actual status, never a fake success (§14, §19) ────────
    router.get('/integrations', wmsCan('config.edit'), asyncRoute(async (req, res) => {
        res.json({ success: true, ...(await deps.integrationsSvc.integrationStatus(deps.pool)) });
    }));

    // ── §22 jobs and health ───────────────────────────────────────────────
    // The schedule lives in wmsJobsCron.js; this is the window into it. Listing is a
    // report read. Running one by hand needs config.edit — and video_purge refuses
    // even then, because §10.3 forbids an operator-triggered delete of evidence.
    router.get('/jobs', wmsCan('reports.view'), asyncRoute(async (req, res) => {
        res.json({ success: true, jobs: await deps.jobsSvc.listRuns(deps.pool) });
    }));

    router.post('/jobs/:name/run', wmsCan('config.edit'), asyncRoute(async (req, res) => {
        const out = await deps.jobsSvc.runJob(deps.pool, req.params.name, { actor: req.wms.username, now: new Date() });
        deps.logOperatorActivity(req, 'wms.job.run', `${out.job}=${out.status}`);
        res.json({ success: true, job: out });
    }));

    // §22: `/wms/health` answers DB, R2, cache and last-reconcile status. It reads
    // the job run ledger instead of re-running work, so polling it is cheap. The
    // API index is kept on both paths so a client pinning `version` still works.
    router.get(['/', '/health'], asyncRoute(async (req, res) => {
        const index = { success: true, version: API_VERSION, endpoints: describeRoutes(router) };
        if (req.path === '/') return res.json(index);
        res.json(Object.assign(index, await deps.jobsSvc.healthSnapshot(deps.pool)));
    }));

    return router;
}

/** Route table, so the UI and the tests can see what actually exists. */
function describeRoutes(router) {
    const out = [];
    for (const layer of router.stack || []) {
        if (!layer.route) continue;
        for (const method of Object.keys(layer.route.methods)) {
            out.push(`${method.toUpperCase()} /api/admin/wms${layer.route.path}`);
        }
    }
    return out;
}

const defaultRouter = createRouter();
defaultRouter.createRouter = createRouter;
defaultRouter.describeRoutes = describeRoutes;
defaultRouter.API_VERSION = API_VERSION;

module.exports = defaultRouter;
