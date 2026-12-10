# Sprint 3 — Bug Fixes & New Features

Branch: `improvements` (based on `main` @ `d4b436d`; the `v1.0-official-ui` tag is untouched).

## Is my data safe?

Yes. Nothing in this branch drops a table or deletes rows:

- Database changes live in `database/migrations/001_improvements.sql`. They **only add** columns, constraints, indexes and a trigger, and are safe to run any number of times.
- The server applies them automatically on start-up (`npm start`). You can also run `npm run migrate`.
- The out-of-scope tables (`quotations`, `purchase_orders`, `goods_receipts`, …) are kept as they are.
- Assets are no longer hard-deleted. **Dispose** writes a unit off and keeps its record and history.

> ⚠️ `database/schema.sql` still starts with `DROP TABLE … CASCADE`. Use it **only** for a brand-new database. To upgrade, run `npm run migrate`.

## How to update an existing laptop

```bash
git fetch && git checkout improvements
npm install
npm start                       # applies the migration, then starts the server
npm run restore:inventory       # optional: re-import 286 PCs + ledger opening balances
```

## Bugs fixed

| # | Bug | Fix | Engine |
|---|-----|-----|--------|
| 1 | Coordinator could send ₹5,00,000 as Tier 1, skipping the VC and PC | Server validates the tier against the cost. The tier can be **escalated** but never set **lower** than the cost requires. Lower tiers are disabled in the UI | E1 |
| 1b | ₹50,000.50 boundary | Strict `>` comparisons, so decimals land in Tier 2 | E1 |
| 2 | Approving with a blank or ₹0 cost routed as Tier 1 | Cost is required, > 0 and numeric | E1 |
| 3 | `schema.sql` was missing 5 `assets` columns, so a fresh setup could not import the inventory | Columns added (schema + migration). The import script runs the migration first | E2 |
| 4 | `stock_transactions` "ledger" was never written | Every add / edit / quantity change / disposal writes a ledger row in the same transaction. A DB trigger makes the ledger append-only | E2 |
| 5 | Auto asset code used count + 1, so codes clashed after a delete (500 error) | MAX(suffix) + 1 under an advisory lock. A duplicate manual code returns a friendly 409 | E2/E3 |
| 6 | Reference number was never stored, and the year 2026 was hard-coded | `ref_no` is saved inside the insert transaction (unique index). Existing requests are back-filled | E1/E2 |
| 7 | `npm run test:concurrency` pointed at a missing file | `scripts/concurrency-test.js` added (see below) | E3 |
| 8 | `/api/requests/abc` returned a 500 error | Numeric id validation returns 400 | E4 |
| 9 | **`import-vendors.js` wiped all 286 PCs** (`TRUNCATE suppliers CASCADE` cascaded through POs → receipts → assets) | Script now only inserts missing vendors | E2 |
| 10 | Editing an asset erased its bill date and the imported make / model / DDR / bit | Bill date sent as `YYYY-MM-DD` (no timezone shift). Specs are **merged**, not replaced | E2 |
| 11 | PCs added from the UI to Lab 2/3/5/7 vanished from the lab filter, and C-Lab 1 counted as Lab 1 | One shared lab-grouping expression (`server/config/labGroups.js`) | E1 |
| 12 | Scrutinize button broke when a justification contained `'` (e.g. "HOD's") | Buttons pass only the id | E4 |
| 13 | "New" or "Fair" machines showed as "Not Working" | Correct badge for each condition | E4 |
| 14 | `.status-badge` styles were never defined | Added to `style.css` | E4 |
| 15 | Quantity −1 below zero was silently clamped | Row lock, then refuse with 409 (non-negative invariant) | E3 |

## New features

**E1 — Workflow**
- **Return for clarification**: any approver can send a requisition back to the HOD with remarks. The HOD clicks **Revise & Resubmit**, edits the letter, and it returns to the Coordinator. The full trail, including the "Returned" stamp, is kept.
- **Priority**: Normal / Urgent on the form. Urgent requisitions are listed first in every inbox.
- **Days waiting** at each approver's desk.
- **Search & filters** on Purchase Requests (text, status, tier, priority, date range), plus a "current stage" column.

**E2 — Inventory & ledger**
- **History panel** in each asset's details: opening balance, every edit (field: old → new), adjustments, disposal, with who and when.
- **Dispose** (write-off with a reason) replaces hard delete. A "Disposed" filter shows written-off units.
- **Machine age** from the bill date. A **Due for Replacement** card and filter (5+ years: currently 79 PCs in Lab 1 and Lab 5).
- **Export CSV** of the filtered list (opens in Excel).

**E3 — Concurrency**: `npm run test:concurrency` demonstrates:
- 8 simultaneous approvals: exactly 1 succeeds (`SELECT … FOR UPDATE`)
- 10 simultaneous "−1" on a quantity of 3: exactly 3 succeed, final quantity is 0, never negative
- 6 simultaneous "Add PC": 6 unique codes (`pg_advisory_xact_lock`)

**E4 — Web**
- Dashboard **Insights** (below Recent Requests): lab health, due for replacement, requests by status and tier, average turnaround. Pure CSS, no CDN, so it works offline.
- **Raise Replacement Requisition** button (HOD, on old or not-working machines). It pre-fills the 7-column form, including the ISR number and date.
- New endpoints are documented in Swagger (`/api-docs`).

## Tests

```bash
npm run test:all
```

| Script | Result |
|--------|--------|
| test-e2e-suite | ✅ |
| test-inventory-rbac | ✅ (demo asset code made unique per run) |
| test-new-form | ✅ |
| test-workflow | ✅ (now sends the Coordinator's cost, which is required after bug fix 2) |
| verify-letter-workflow | ✅ (was already failing before; updated to the current API) |
| test-improvements (new, 53 checks) | ✅ |
| concurrency-test (new) | ✅ |

## Unchanged by design

- HOD has no Approvals Inbox, sees the "Department: CSE" card, and is redirected from `/approvals.html`.
- Official greetings, hidden Admin/Store users, and the scope ending at APPROVED / REJECTED.
- Inventory add / edit / dispose remain COORDINATOR / ADMIN only (enforced in the backend).

---

# Round 2 — Team feedback (19 items)

| # | Request | What changed |
|---|---------|--------------|
| 1 | Purchase Requests count card not needed | Removed from the dashboard |
| 2 | Show only the latest 3 recent requests | Dashboard shows the latest 3 (was 6) |
| 3 | "Requested by" not needed (only the HOD requests) | Column removed from Purchase Requests, the dashboard and the Approvals Inbox (still shown inside the letter) |
| 4 | Why 5 years for replacement? | Explanation only, no change (see the reply). It is one setting if you want a different number |
| 5 | Remove ISR No. & Date from the requisition form | Column removed from the form and the letter view. The DB column is kept, so old data is not lost. "Raise Replacement" now puts the ISR reference in Purpose |
| 6 | Button margin issues | Inventory action buttons are evenly spaced in one row. Small buttons, tags and asset codes no longer wrap onto two lines |
| 7 | Details only through the Details button | Clicking a row no longer opens the details. Only the Details button does |
| 8 | Age shown under unit price | Separate **Age** column |
| 9 | What is the asset ledger for? | It now powers the new Inventory Activity page (item 10) |
| 10 | History of inventory changes: what, when, who | New **Inventory Activity** page (sidebar plus a button on Inventory). Every addition, edit (old → new for each field) and disposal, with date and person. Search, action and date filters. Read-only for all roles. The ledger cannot be edited or deleted (DB trigger) |
| 11 | All fields mandatory when adding | Make/model, lab, units, condition, processor, generation, RAM, storage, monitor, OS, licensing, antivirus, vendor, bill no., bill date and unit cost are required, in the form **and** on the server. Editing an old imported record does not force them |
| 12 | Remove "Remarks from Stock Register" and "ISR #" from the add form | Removed (existing values stay in the database and still show in Details) |
| 13 | Total only went up by 1 when adding several | Fixed by item 14: adding 3 units adds 3 to every total |
| 14 | **Several units shared one asset code** | Each unit now gets its **own asset code** and its own record. "Number of units: 3" creates 3 machines (e.g. Lab4-PC7, Lab4-PC8, Lab4-PC9), each with its own history |
| 15 | Remove quantity (1 code = 1 unit) | Qty column, quantity editing and the `PATCH /api/assets/:id/quantity` endpoint removed |
| 16–18 | Final approver saw "Endorse & Forward" | The last signatory for each tier (Registrar for Tier 1, VC for Tier 2, PC for Tier 3) now sees **"Grant Final Approval"**, a "Final Authority" note, a matching confirmation ("Grant FINAL approval?…") and a matching success message. Earlier approvers still see "Endorse & Forward" |
| 19 | Highlight the latest request once decided | Green (approved) or red (rejected, with grounds) box above Recent Requests for the newest requisition. Hidden while it is pending |

## Tests (round 2)

- `test-e2e-suite` step 9 now checks "3 units → 3 codes → total +3 → dispose → back to the start" instead of the removed quantity +/- buttons.
- `concurrency-test`:
  - Test B is now 10 simultaneous disposals of one machine: exactly 1 succeeds, with 1 ledger row.
  - Test C is now 4 coordinators each adding 3 PCs at once: 12 unique codes.
- `test-improvements` now has 86 checks, covering mandatory fields, one code per unit, the activity log, final-step wording for all three tiers, latest 3, and the decision highlight.

---

# Round 3 — Fixes after testing

> Most issues reported in round 3 (Activity "Asset not found", 2 units → only 1 code, registrar seeing "Endorse & Forward", no highlight, 5 recent requests) came from the **server still running the old code**. Always stop the server (Ctrl + C) and run `npm start` again after applying a patch.

| # | Change |
|---|--------|
| 1 | Removed the "(latest 3)" label. The list itself shows the latest 3 |
| 4 | New migration `002_ledger_opening_balance.sql` records an opening entry for every machine imported before the ledger existed, so History is never empty. It only adds rows and is safe to re-run |
| 6 | **ISR Entry No.** is back in the add-asset form and required. The wording is now **Inventory Stock Register** everywhere in the app |
| 10 | Removed the red "Departmental Notice … REJECTED" banner from Purchase Requests. The purple "Returned for clarification" notice stays, because the HOD has to act on it |
