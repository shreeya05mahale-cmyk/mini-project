/**
 * Approval Controller (Engine 1 + Engine 3)
 *
 * Implements:
 * - Fetching actionable pending approvals for the logged-in role
 *   (urgent first, then oldest; with "days waiting at this desk")
 * - Strict sequential hierarchy (topological order — no out-of-order approval)
 * - APPROVE, REJECT (circuit breaker) and RETURN-for-clarification decisions
 * - Coordinator valuation with server-side tier validation (cannot downgrade)
 * - Pessimistic row lock (SELECT ... FOR UPDATE) so two officers acting on the
 *   same requisition at the same instant are serialised (Engine 3)
 */

const { query, withTransaction } = require('../db');
const { resolveTier, TIER_ROUTES, PRIOR_STEPS_CLEARED_SQL } = require('../config/approvalRules');

const DECISIONS = ['APPROVED', 'REJECTED', 'RETURNED'];

/**
 * GET /api/approvals/pending
 * A step is actionable ONLY IF:
 * 1. a.approver_role matches user.role
 * 2. a.decision = 'PENDING'
 * 3. pr.status = 'UNDER_APPROVAL'
 * 4. All previous steps are cleared (APPROVED, or RETURNED and since resubmitted).
 */
async function getPendingApprovals(req, res, next) {
  try {
    const user = req.session.user;

    const sql = `
      SELECT
        a.request_id,
        a.approval_id,
        a.step_order,
        a.approver_role,
        pr.ref_no,
        pr.subject,
        pr.justification,
        pr.total_amount,
        pr.priority,
        pr.approval_tier,
        d.name AS dept_name,
        u.name AS requested_by_name,
        TO_CHAR(pr.created_at, 'DD Mon YYYY, HH12:MI AM') AS formatted_date,
        -- Last signature needed? (no later steps queued). The Coordinator is
        -- never final: the downstream route is only created once they value it.
        (a.approver_role <> 'COORDINATOR' AND NOT EXISTS (
          SELECT 1 FROM approvals nxt
           WHERE nxt.request_id = a.request_id AND nxt.step_order > a.step_order
        )) AS is_final_step,
        -- When did the file arrive at this desk? (= previous step's decision time)
        GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - COALESCE(
          (SELECT MAX(p.decided_at) FROM approvals p
            WHERE p.request_id = a.request_id AND p.step_order < a.step_order),
          pr.created_at))) / 86400))::int AS days_waiting
      FROM approvals a
      JOIN purchase_requests pr ON a.request_id = pr.request_id
      JOIN departments d ON pr.dept_id = d.dept_id
      JOIN users u ON pr.requested_by = u.user_id
      WHERE a.approver_role = $1
        AND a.decision = 'PENDING'
        AND pr.status = 'UNDER_APPROVAL'
        AND ${PRIOR_STEPS_CLEARED_SQL}
      ORDER BY (pr.priority = 'URGENT') DESC, pr.created_at ASC;
    `;

    const result = await query(sql, [user.role]);

    res.json({
      success: true,
      pendingCount: result.rows.length,
      approvals: result.rows
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/approvals/:requestId/decision
 * Body: { decision: 'APPROVED' | 'REJECTED' | 'RETURNED', remarks, estimated_cost?, tier? }
 */
async function recordDecision(req, res, next) {
  try {
    const requestId = parseInt(req.params.requestId, 10);
    const { decision, estimated_cost, tier } = req.body;
    const remarks = typeof req.body.remarks === 'string' ? req.body.remarks.trim() : '';
    const user = req.session.user;

    if (!DECISIONS.includes(decision)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid decision: must be APPROVED, REJECTED or RETURNED.'
      });
    }

    if ((decision === 'REJECTED' || decision === 'RETURNED') && !remarks) {
      return res.status(400).json({
        success: false,
        message: decision === 'REJECTED'
          ? 'Remarks are mandatory when rejecting a purchase request.'
          : 'Please state what the HOD must clarify or correct before resubmitting.'
      });
    }

    // Validate the Coordinator's valuation BEFORE opening a transaction
    let tierDecision = null;
    if (user.role === 'COORDINATOR' && decision === 'APPROVED') {
      tierDecision = resolveTier(estimated_cost, tier);
      if (!tierDecision.ok) {
        return res.status(400).json({ success: false, message: tierDecision.message });
      }
    }

    let finalStatus;

    await withTransaction(async (client) => {
      // 1. Lock the requisition row (mutex) — concurrent decisions queue here
      const prRes = await client.query(
        `SELECT request_id, status FROM purchase_requests WHERE request_id = $1 FOR UPDATE;`,
        [requestId]
      );

      if (prRes.rows.length === 0) {
        throw { status: 404, message: 'Purchase request not found.' };
      }

      if (prRes.rows[0].status !== 'UNDER_APPROVAL') {
        throw { status: 409, message: `Cannot decide on request: current status is ${prRes.rows[0].status}.` };
      }

      // 2. Find the pending step for this user's role
      const stepRes = await client.query(
        `SELECT approval_id, step_order, approver_role, decision
           FROM approvals
          WHERE request_id = $1 AND approver_role = $2 AND decision = 'PENDING'
          ORDER BY step_order ASC LIMIT 1;`,
        [requestId, user.role]
      );

      if (stepRes.rows.length === 0) {
        throw { status: 403, message: `No pending approval step for role ${user.role} on request #${requestId}.` };
      }

      const currentStep = stepRes.rows[0];

      // 3. Strict sequential check: every prior step must be cleared
      const priorRes = await client.query(
        `SELECT step_order, approver_role, decision
           FROM approvals
          WHERE request_id = $1 AND step_order < $2 AND decision NOT IN ('APPROVED', 'RETURNED');`,
        [requestId, currentStep.step_order]
      );

      if (priorRes.rows.length > 0) {
        throw {
          status: 409,
          message: `Sequential violation: Step #${priorRes.rows[0].step_order} (${priorRes.rows[0].approver_role}) must be APPROVED first.`
        };
      }

      // 4. Record this officer's decision
      let stepRemarks = remarks || null;
      if (tierDecision && tierDecision.escalated) {
        stepRemarks = `${remarks ? remarks + ' ' : ''}[Escalated from ${tierDecision.minimumTier} to ${tierDecision.tier} by Coordinator]`;
      }

      await client.query(
        `UPDATE approvals
            SET decision = $1, approver_id = $2, remarks = $3, decided_at = NOW()
          WHERE request_id = $4 AND approval_id = $5;`,
        [decision, user.user_id, stepRemarks, requestId, currentStep.approval_id]
      );

      // 5. Coordinator valuation -> dynamic downstream route
      if (tierDecision) {
        const downstreamRoles = TIER_ROUTES[tierDecision.tier];

        await client.query(
          `UPDATE purchase_requests
              SET total_amount = $1, approval_tier = $2, updated_at = NOW()
            WHERE request_id = $3;`,
          [tierDecision.cost, tierDecision.tier, requestId]
        );

        // Replace any not-yet-decided downstream steps with the new route
        await client.query(
          `DELETE FROM approvals WHERE request_id = $1 AND step_order > $2 AND decision = 'PENDING';`,
          [requestId, currentStep.step_order]
        );

        for (let i = 0; i < downstreamRoles.length; i++) {
          const stepOrder = currentStep.step_order + 1 + i;
          await client.query(
            `INSERT INTO approvals (request_id, approval_id, approver_role, step_order, decision)
             VALUES ($1, $2, $3, $4, 'PENDING');`,
            [requestId, stepOrder, downstreamRoles[i], stepOrder]
          );
        }
      }

      // 6. Update overall requisition status
      if (decision === 'REJECTED') {
        // Circuit breaker: stop the chain immediately
        await client.query(
          `UPDATE purchase_requests SET status = 'REJECTED', updated_at = NOW() WHERE request_id = $1;`,
          [requestId]
        );
        finalStatus = 'REJECTED';
      } else if (decision === 'RETURNED') {
        // Send back to HOD: drop the untouched downstream steps; they are
        // regenerated when the Coordinator re-values the revised requisition.
        await client.query(
          `DELETE FROM approvals WHERE request_id = $1 AND step_order > $2 AND decision = 'PENDING';`,
          [requestId, currentStep.step_order]
        );
        await client.query(
          `UPDATE purchase_requests SET status = 'RETURNED', updated_at = NOW() WHERE request_id = $1;`,
          [requestId]
        );
        finalStatus = 'RETURNED';
      } else {
        const remainingRes = await client.query(
          `SELECT COUNT(*) AS count FROM approvals WHERE request_id = $1 AND decision = 'PENDING';`,
          [requestId]
        );
        if (parseInt(remainingRes.rows[0].count, 10) === 0) {
          await client.query(
            `UPDATE purchase_requests SET status = 'APPROVED', updated_at = NOW() WHERE request_id = $1;`,
            [requestId]
          );
          finalStatus = 'APPROVED';
        } else {
          await client.query(`UPDATE purchase_requests SET updated_at = NOW() WHERE request_id = $1;`, [requestId]);
          finalStatus = 'UNDER_APPROVAL';
        }
      }
    });

    let message;
    if (decision === 'APPROVED' && finalStatus === 'APPROVED') {
      message = 'Final approval granted. The requisition is now APPROVED.';
    } else if (decision === 'APPROVED') {
      message = 'Endorsed and forwarded to the next authority. Request status is now: UNDER_APPROVAL';
    } else if (decision === 'REJECTED') {
      message = 'Requisition rejected. Request status is now: REJECTED';
    } else {
      message = 'Requisition returned to the HOD for clarification. Request status is now: RETURNED';
    }
    res.json({
      success: true,
      message,
      request_status: finalStatus,
      ...(tierDecision ? { approval_tier: tierDecision.tier, estimated_cost: tierDecision.cost } : {})
    });

  } catch (err) {
    next(err);
  }
}

module.exports = {
  getPendingApprovals,
  recordDecision
};
