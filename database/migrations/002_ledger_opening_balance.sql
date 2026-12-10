-- ============================================================================
-- Migration 002 — Opening balance for machines that have no ledger history
--
-- Machines imported before the asset ledger existed had no entries, so their
-- History panel said "No ledger entries yet". This records one opening
-- ADDITION for every such machine.
--
-- SAFE TO RUN ANY NUMBER OF TIMES: it only inserts rows for assets that have
-- no ledger entries at all, and never changes or deletes anything.
-- These rows carry details.source, so the Inventory Activity page hides them
-- unless "Show Excel import entries" is ticked.
-- ============================================================================

INSERT INTO stock_transactions (asset_id, done_by, txn_type, quantity, from_dept_id, to_dept_id, remarks, details)
SELECT a.asset_id,
       actor.user_id,
       'ADDITION',
       GREATEST(a.quantity, 1),
       a.dept_id,
       a.dept_id,
       'Opening balance from the Inventory Stock Register (recorded when the asset ledger was introduced)',
       jsonb_build_object('source', 'CSE Desktop Data 24-09-2026.xlsx',
                          'isr_sl_no', a.register_sl_no,
                          'bill_no', a.bill_no)
  FROM assets a
 CROSS JOIN LATERAL (
       SELECT user_id FROM users
        ORDER BY (role = 'ADMIN') DESC, (role = 'COORDINATOR') DESC, user_id
        LIMIT 1
 ) actor
 WHERE NOT EXISTS (SELECT 1 FROM stock_transactions t WHERE t.asset_id = a.asset_id);
