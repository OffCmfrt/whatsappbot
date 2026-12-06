# WMS Staging Test Guide (manual acceptance, Phases 1–6)

You are testing **PR #42** on a **staging** database. Nothing here is safe to run
against production, and nothing below should change production stock: both write
flags ship `false`, and the whole point of this pass is to watch that promise hold.

Budget: about 3 hours with two people (one packs, one supervises — four-eyes rules
out testing every approval alone).

---

## 0. Before you start (10 min)

1. **Confirm you are on staging, not prod.** The app must be started with a staging
   `DATABASE_URL`. If you cannot prove which database you are pointed at, stop.
2. Pull the branch: `feature/wms-business-logic-foundation` (PR #42 head).
3. `npm install` — no new runtime dependency was added for the WMS.
4. Start it: `npm start`. On boot, `initializeDatabase()` applies
   `add_wms_ledger.sql`, then Phase 5 and Phase 6 DDL. Watch the console for:
   - `WMS tables init skipped: <reason>` → the WMS schema did **not** create. Fix
     this before going further; every later step depends on it.
   - `Initializing WMS Video Retention Cron (hourly)` → the §22 schedule is live.
   - No line is printed for the rest of §22 unless `wmsJobsCron` failed; it starts
     silently. `GET /api/admin/wms/health` (step 9) is the authoritative check.
5. Sign in to the Shoppers Hub with an **admin** account. Open the **Inventory**
   section. You should see 24 screens in 8 groups:
   `Overview · Catalogue · Warehouse · Orders and packing · Planning · Insight · Admin`.

**Two accounts needed later:** one `packer` (cannot approve their own exceptions)
and one `packing_head`/admin (can). Create them on **Users and roles** in step 11.

---

## 1. The one thing that matters most: production stock is untouched (10 min)

Do this **before** anything else, because it is the promise the whole project rests on.

1. Open **Settings**. Confirm `wms_ledger_enabled = false` and
   `wms_mirror_enabled = false`.
2. Try to move stock anyway: **Receiving** → start an inward for any SKU → submit.
   **Expected:** HTTP `503 WMS_LEDGER_DISABLED`. Nothing is written.
3. Note the Shopify stock level of one SKU, then complete a full pack cycle (step 7)
   with the flags still off.
   **Expected:** the Shopify/`manual_inventory` number is **unchanged**. The ledger
   tracks reality; it does not correct it until you deliberately cut over.
4. **Products and SKUs** → confirm the on-hand column still reads the legacy number.

If any of these behave differently, **stop and report it** — everything else is
secondary to this.

---

## 2. Identity, roles and the sidebar (10 min)

1. **Users and roles** lists your Hub operators — the *same* accounts that log into
   the Hub. There is no second user table and no separate login. **This is
   deliberate:** the WMS must never invent an identity.
2. Set a WMS role on the test packer (`Packer`) and on the supervisor
   (`Packing head`). Confirm the printed permission matrix matches what each can do.
3. Log in as the packer. **Expected:** Locations, Orders, Exchanges, Packing station
   and a few read-only screens. No Admin group, no Settings, no Users.
   An empty sidebar group disappears rather than rendering as an empty section.
4. Try the **last active admin** guard: demote or disable the only admin.
   **Expected:** refused. You cannot lock yourself out.

---

## 3. Catalogue: locations, SKUs, barcode labels (20 min)

1. **Locations** → create a zone/rack/bin. Then try to delete it while it holds
   stock. **Expected:** refused or blocked; locations are never silently removed.
2. **Products and SKUs** → search by name/SKU, open one SKU.
3. **Barcode labels** — three tabs, and this is the screen that was previously
   reported as a gap, so check it properly:
   - **SKU labels**: lists real SKUs from the catalogue; generate/preview a label.
   - **Location labels**: only existing locations are offered, and one without a
     barcode cannot be printed.
   - **Print log**: reads `/labels/prints` and shows the recorded reason for each
     print.
   **Expected:** all three tabs load data. No "Phase 2 UI closeout" placeholder text.
4. Print a label and confirm a row appears in **Print log** and in **Audit log**.

---

## 4. Receiving and QC (20 min) — requires flag ON

Turn `wms_ledger_enabled` ON in **Settings** now (staging only). Record the exact
time — you will want it for the audit trail.

1. **Purchase orders** → create a PO with two lines and an expected date.
2. **Receiving** → receive line 1 fully, line 2 partially, and mark 2 units Damaged.
   **Expected:** Sellable gains only the good units; Damaged gains the rest; the PO
   shows partial; every movement appears in the ledger with *you* as the actor.
3. **Returns QC** → take a returned unit through pass and fail decisions.
   **Expected:** QC Pass moves to Sellable, QC Fail moves to Damaged/Write-off, and
   the quantities you saw on screen are what the ledger says.
4. **Adjustments** → request one, then approve it **as a different person**.
   **Expected:** self-approval is refused. Approval asks for your **supervisor
   secret** (step 10).

Leave the flag ON for the rest of the pass.

---

## 5. Stock counts (15 min)

1. **Stock counts** → start a count for one zone, scan some bins, submit.
2. **Expected:** variances are listed with a reason required for each; a submitted
   count writes `ADJUSTMENT` movements, never an edited quantity.
3. Turn on **count mode** in Settings and confirm reservations are deferred while a
   physical count is running, then turn it off.

---

## 6. Transfers (10 min)

1. **Transfers** → move N units from bin A to bin B.
2. **Expected:** A loses exactly N, B gains exactly N, and the two movements are
   linked by the same transfer reference in the ledger. More than what is on the
   shelf is refused.

---

## 7. The packing station — the core workflow (30 min)

Use the packer account for steps and the supervisor for approvals.

1. **Orders** → find a real staged order → **Pack**.
2. **Packing station**: scan each item.
   - Wrong SKU → classified `wrong sku`, refused.
   - One unit too many → `excess`.
   - Unknown barcode → `unknown`.
   - Scan the same label twice quickly → debounced, counted once.
3. Record the packing video (multipart upload) and confirm it shows as uploading.
4. Try **Complete** while: a unit is unscanned, an exception is open, a scan was
   never acknowledged, or the session version is stale (open it in two tabs).
   **Expected:** every one of those is blocked **server-side**, not just greyed out
   in the browser. This is the important part — the UI cannot be trusted to gate.
5. Complete a valid pack. **Expected:** Sellable → Packing → out; `manual_inventory`
   unchanged.
6. Start another order, scan one item, then **Abort**.
   **Expected:** every unit returns to the **exact shelf** it came from, not just to
   a generic Sellable pool.
7. Reload the page mid-session and reopen the same order.
   **Expected:** the open session replays; it does not double-pack.

---

## 8. Video retention and legal hold (10 min)

1. **Packing videos** → open a video, confirm watching it is audited.
2. Find one delivered order past its retention window, set **legal hold** on it.
3. Wait for the top of the hour (the purge is hourly) or run it once by hand:
   **Expected:** the un-held expired videos are tombstoned; the legal-held one
   survives; undelivered/RTO footage is untouched.
4. Try to delete a video from the UI. **Expected:** there is no delete button and no
   delete endpoint — by design (§10.3). Evidence cannot be destroyed by an operator.

---

## 9. Exceptions, the supervisor PIN and the throttle (25 min) — item 2 of the audit

This is the flow most likely to have been mis-reported, so test it exactly.

1. As the **packer**, raise an exception on an open pack session (e.g. *Inventory
   shortage*). It appears in **Exceptions** as `Open`.
2. As the **same packer**, try to approve your own exception.
   **Expected:** refused — four-eyes.
3. As the supervisor, click **Resolve** — a step-up prompt appears. Ask for the
   **Hub password** first.
   **Expected:** it resolves *if that account has no dedicated PIN yet*.
4. Now provision a real PIN: **Users and roles** → *Approval PIN* → set one
   (6–128 characters). Then **as the packer**, try to set the PIN on the supervisor's
   account. **Expected:** refused — a PIN is self-service only.
5. Set a PIN whose value is identical to your login password.
   **Expected:** refused with "must be different from your Hub login password" —
   that difference is what makes an approval provable.
6. With a PIN now set, try to resolve an exception using the **login password**.
   **Expected:** refused. The PIN is the *only* credential for that account.
   **Note what this proves:** your Hub login still works normally, and your identity
   is unchanged. The PIN is a second, separate credential — never a second account.
7. Check the throttle: enter five wrong PINs on one exception.
   **Expected:** attempts count down and are shown; on the sixth try you get
   `429` with "Try again in 900 seconds", **even with the correct PIN**. The
   exception is still `Open`.
8. Open **Audit log** and confirm every one of those refusals is recorded — with the
   reason (`WMS_BAD_CREDENTIALS`, `WMS_STEP_UP_LOCKED`) and **never the secret**.
9. Wait 15 minutes (or have an admin revoke the PIN) and confirm access returns and
   the counter row is cleared on the next good secret.

### The email factor (§9.6)

10. In **Settings**, turn `supervisor_email_required` **ON** with no address saved.
    Try to approve. **Expected:** `409` telling you to add the address in
    **Users and roles** — it does not silently pass, and it does not email anyone.
11. Save a contact email on the supervisor, then approve with a *different* typed
    address. **Expected:** `401` mismatch. With a malformed address → `422`.
12. Turn the setting back **OFF** for the rest of testing. **Expected:** approvals
    work on the PIN alone again, and the **provisioned** address (not the typed one)
    is what the evidence row records.
13. Confirm this never touched Hub login: sign out and back in normally.

---

## 10. Planning: forecast, POs, manufacturers, demand (20 min)

1. **Forecast and reorder** → confirm the suggested order quantity uses
   `max(0, Sellable − Active reserved − buffer)` and that the per-SKU buffer beats
   the Settings default.
2. Set a buffer larger than sellable. **Expected:** the suggestion is `0`, never
   negative.
3. **Purchase orders** → with an expected date in the past, run the daily check
   (step 11) and confirm the PO is listed as overdue.
4. **Manufacturers** and **Demand events** → both should read real rows, not stubs.
5. **Integrations** → Shopify/Zoho status is reported, and **no write to either
   system is attempted by the WMS**.

---

## 11. Jobs and health — §22 (15 min)

1. **Settings** → Jobs (or `GET /api/admin/wms/jobs`). **Expected:** all **seven**
   §22 rows listed, including jobs that have never run, each showing its cadence,
   last status, last detail and run count.
2. Run each of the six manually-runnable jobs from the UI.
   **Expected:** each returns, explains itself in one sentence, and increments its
   run count. Running one twice shows two runs, not a replacement.
3. Try to run **`video_purge`**. **Expected:** `403 WMS_JOB_SCHEDULE_ONLY` —
   the purge is schedule-only precisely because it deletes evidence.
4. `GET /api/admin/wms/health`. **Expected exactly these keys:**
   `ok, db, r2, cache, lastReconcile, imbalances, failedUploads`
   plus the extras (`reconcileStatus`, `idleSessions`, `overduePos`, `labelQueue`,
   `mirrorEnabled`, `mirrorWouldChange`, `flags`, `neverRun`, `storage`).
   - `db` should be `up`.
   - `r2` **must** say `mock` (or `not_configured`) — never a claim of real storage.
   - `neverRun` lists jobs that genuinely have not ticked.
5. `POST /api/admin/wms/jobs/:name/run` must require `config.edit`. Try it as the
   packer. **Expected:** `403`.

---

## 12. Cut over the mirror — **only if you intend to** (15 min)

Do not do this unless you are ready for the WMS number to become the live number.

1. Confirm the ledger reconciles with **zero differences** first (run
   `balance_reconcile`).
2. Turn `wms_mirror_enabled` ON (it requires the ledger flag to be on too).
3. Check **Settings → Jobs → manual_inventory sync**: the next tick writes the
   derived number into `manual_inventory.quantity` for the SKUs that differ, capped
   at 500 SKUs per run, and audits each one naming the SKU, the actor and the reason.
4. Watch **Products and SKUs**: the legacy quantity is now the mirrored number.
5. **Rollback is a flag flip.** Turn `wms_mirror_enabled` OFF and confirm nothing
   further is written. Already-written values do not automatically revert — restore
   from your staging snapshot if you need the old numbers back.

---

## 13. Reports, performance, audit (10 min)

1. **Reports** and **Packer performance** → numbers should agree with the ledger you
   just exercised, and with what the Screens above showed.
2. **Audit log** → filter to today. You should find, with correct actors:
   role changes, flag changes, every movement, every print, every approval **and
   every refusal**, and every video view.
3. Try to delete or edit any audit row. **Expected:** impossible. It is append-only
   (WMS invariant 2) and the database refuses the `DELETE` itself.

---

## 14. Finish (5 min)

1. Turn **both** flags back to `false` unless you completed step 12 on purpose.
2. Re-run the whole WMS suite against your staging clone if you want the machine's
   opinion too:
   - `npm run test:wms` — everything. The six database-backed files **skip** without
     a test URL, so the honest count is 611 passed / 71 skipped.
   - `npm run test:wms:live` — only the six database-backed files, and it needs
     `WMS_TEST_DB_URL`. It writes fixture rows, so use a scratch schema or a staging
     clone. The suite refuses to run if the URL is identical to `SUPABASE_DB_URL`, and
     refuses a remote host it cannot compare against production unless you set
     `WMS_TEST_DB_CONFIRM_NON_PROD=true`. With it set: 94 passed.

---

## What will NOT be verified here, and why

- **Real Cloudflare R2.** The storage adapter is a **mock** until you supply staging
  credentials. Every "uploaded", "purged" and "stored" message in the app is honest
  about that, and `/health` reports `r2: "mock"`. Do not treat a successful mock
  upload as bytes existing anywhere durable.
- **Production data.** By design and by your instruction, nothing here has been run
  against production, no production migration has been applied, and the stock flags
  ship off.

## Report-back format

For each numbered step above, note `pass` / `fail` / `skipped` and paste the exact
error text for anything that surprised you. The most valuable failures are steps
1, 7.4, 9.6 and 9.7 — those are the safety guarantees.
