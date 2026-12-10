-- ============================================================================
-- Migration 001 — Improvements (Sprint 3)
--
-- SAFE TO RUN ANY NUMBER OF TIMES. This file only ADDS columns / constraints /
-- triggers. It never drops a table and never deletes a row, so existing
-- requisitions, approvals and all 286 lab machines are preserved.
--
-- Applied automatically when the server starts (server/migrate.js),
-- or manually with:  npm run migrate
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. ASSETS — Inventory Stock Register (ISR) provenance columns.
--    These were used by the code but missing from schema.sql, so a fresh
--    setup could not import the inventory.
-- ----------------------------------------------------------------------------
ALTER TABLE assets ADD COLUMN IF NOT EXISTS vendor_name    VARCHAR(150);
ALTER TABLE assets ADD COLUMN IF NOT EXISTS bill_no        VARCHAR(100);
ALTER TABLE assets ADD COLUMN IF NOT EXISTS bill_date      DATE;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS unit_cost      NUMERIC(12, 2);
ALTER TABLE assets ADD COLUMN IF NOT EXISTS register_sl_no INT;

-- ----------------------------------------------------------------------------
-- 2. PURCHASE_REQUESTS — permanent reference number, urgency, approved tier
-- ----------------------------------------------------------------------------
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS ref_no        VARCHAR(60);
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS priority      VARCHAR(10) NOT NULL DEFAULT 'NORMAL';
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS approval_tier VARCHAR(10);
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS updated_at    TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE purchase_requests DROP CONSTRAINT IF EXISTS chk_pr_priority;
ALTER TABLE purchase_requests ADD  CONSTRAINT chk_pr_priority
  CHECK (priority IN ('NORMAL', 'URGENT'));

ALTER TABLE purchase_requests DROP CONSTRAINT IF EXISTS chk_pr_tier;
ALTER TABLE purchase_requests ADD  CONSTRAINT chk_pr_tier
  CHECK (approval_tier IS NULL OR approval_tier IN ('TIER_1', 'TIER_2', 'TIER_3'));

-- New status RETURNED = sent back to HOD for clarification (not rejected)
ALTER TABLE purchase_requests DROP CONSTRAINT IF EXISTS purchase_requests_status_check;
ALTER TABLE purchase_requests ADD  CONSTRAINT purchase_requests_status_check
  CHECK (status IN ('UNDER_APPROVAL', 'RETURNED', 'APPROVED', 'REJECTED',
                    'ORDERED', 'PARTIALLY_RECEIVED', 'COMPLETED'));

-- Back-fill reference numbers for requisitions created before this migration
UPDATE purchase_requests
   SET ref_no = 'KLE-TECH/INFOCELL/REQ/' || EXTRACT(YEAR FROM created_at)::int
                || '/' || LPAD(request_id::text, 3, '0')
 WHERE ref_no IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_pr_ref_no ON purchase_requests(ref_no);

-- Back-fill the tier for requests the Coordinator already valued
UPDATE purchase_requests
   SET approval_tier = CASE
         WHEN total_amount <= 50000  THEN 'TIER_1'
         WHEN total_amount <= 200000 THEN 'TIER_2'
         ELSE 'TIER_3' END
 WHERE approval_tier IS NULL AND total_amount > 0;

-- ----------------------------------------------------------------------------
-- 3. APPROVALS — allow decision RETURNED (send back for clarification)
-- ----------------------------------------------------------------------------
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_decision_check;
ALTER TABLE approvals ADD  CONSTRAINT approvals_decision_check
  CHECK (decision IN ('PENDING', 'APPROVED', 'REJECTED', 'RETURNED'));

ALTER TABLE approvals DROP CONSTRAINT IF EXISTS chk_decision_consistency;
ALTER TABLE approvals ADD  CONSTRAINT chk_decision_consistency CHECK (
  (decision = 'PENDING') OR
  (decision IN ('APPROVED', 'REJECTED', 'RETURNED') AND approver_id IS NOT NULL AND decided_at IS NOT NULL)
);

-- ----------------------------------------------------------------------------
-- 4. STOCK_TRANSACTIONS — the asset ledger is now actually written to.
--    'UPDATE' records an edit (spec / location / condition change) and carries
--    a before/after snapshot in `details`.
-- ----------------------------------------------------------------------------
ALTER TABLE stock_transactions ADD COLUMN IF NOT EXISTS remarks TEXT;
ALTER TABLE stock_transactions ADD COLUMN IF NOT EXISTS details JSONB;

ALTER TABLE stock_transactions DROP CONSTRAINT IF EXISTS stock_transactions_txn_type_check;
ALTER TABLE stock_transactions ADD  CONSTRAINT stock_transactions_txn_type_check
  CHECK (txn_type IN ('ADDITION', 'ISSUE', 'RETURN', 'TRANSFER', 'ADJUSTMENT', 'DISPOSAL', 'UPDATE'));

ALTER TABLE stock_transactions DROP CONSTRAINT IF EXISTS stock_transactions_quantity_check;
ALTER TABLE stock_transactions ADD  CONSTRAINT stock_transactions_quantity_check
  CHECK (quantity <> 0 OR txn_type IN ('UPDATE', 'DISPOSAL'));

-- Make the ledger truly append-only: rows can be inserted but never edited or
-- deleted. (TRUNCATE used by the restore script is still allowed.)
CREATE OR REPLACE FUNCTION fn_ledger_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'stock_transactions is an append-only audit ledger: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_ledger_immutable ON stock_transactions;
CREATE TRIGGER trg_ledger_immutable
  BEFORE UPDATE OR DELETE ON stock_transactions
  FOR EACH ROW EXECUTE FUNCTION fn_ledger_immutable();

-- ----------------------------------------------------------------------------
-- 5. Helpful indexes
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_assets_condition ON assets(condition);
CREATE INDEX IF NOT EXISTS idx_assets_bill_date ON assets(bill_date);
CREATE INDEX IF NOT EXISTS idx_pr_priority      ON purchase_requests(priority);
