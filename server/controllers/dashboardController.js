/**
 * Dashboard & Notifications Controller (Engine 4)
 * 
 * Computes live operational metrics and notifications on the fly
 * without maintaining a separate notifications table.
 */

const { query } = require('../db');
const { PRIOR_STEPS_CLEARED_SQL } = require('../config/approvalRules');
const { LAB_GROUP_SQL } = require('../config/labGroups');

/**
 * Get dynamic notifications for the currently logged-in user.
 * 
 * Rules:
 * - Approvers: Count steps where approver_role matches user.role, decision is PENDING,
 *   and all previous steps (step_order < current) are APPROVED.
 * - Storekeeper: Count purchase orders with status ISSUED or PARTIALLY_RECEIVED awaiting delivery.
 * - HOD: Count requests submitted by this HOD updated or approved within the last 7 days.
 */
async function getNotifications(req, res, next) {
  try {
    const user = req.session.user;
    let pendingApprovals = 0;
    let pendingDeliveries = 0;
    const notificationMessages = [];

    // 1. Pending Approvals check (Actionable steps for this user's role)
    const approvalsSql = `
      SELECT COUNT(*) AS count
      FROM approvals a
      JOIN purchase_requests pr ON a.request_id = pr.request_id
      WHERE a.approver_role = $1
        AND a.decision = 'PENDING'
        AND pr.status = 'UNDER_APPROVAL'
        AND ${PRIOR_STEPS_CLEARED_SQL};
    `;
    const appResult = await query(approvalsSql, [user.role]);
    pendingApprovals = parseInt(appResult.rows[0].count, 10);

    if (pendingApprovals > 0) {
      notificationMessages.push({
        type: 'APPROVAL_WAITING',
        text: `You have ${pendingApprovals} purchase request approval${pendingApprovals > 1 ? 's' : ''} waiting for your decision.`
      });
    }

    // 2. Pending Deliveries check for Store / Coordinator
    if (['STORE', 'COORDINATOR', 'ADMIN'].includes(user.role)) {
      const poSql = `
        SELECT COUNT(*) AS count 
        FROM purchase_orders 
        WHERE status IN ('ISSUED', 'PARTIALLY_RECEIVED');
      `;
      const poResult = await query(poSql);
      pendingDeliveries = parseInt(poResult.rows[0].count, 10);

      if (pendingDeliveries > 0 && user.role === 'STORE') {
        notificationMessages.push({
          type: 'DELIVERY_WAITING',
          text: `${pendingDeliveries} Purchase Order${pendingDeliveries > 1 ? 's' : ''} awaiting goods delivery at the Central Store.`
        });
      }
    }

    // 3. Status updates for HOD's own requests (including REJECTIONS with remarks)
    if (user.role === 'HOD') {
      // Check for rejected requests
      const rejectedSql = `
        SELECT 
          pr.request_id, 
          pr.subject,
          pr.total_amount,
          a.approver_role,
          a.remarks AS rejection_remarks,
          u.name AS rejected_by_name
        FROM purchase_requests pr
        JOIN approvals a ON pr.request_id = a.request_id AND a.decision = 'REJECTED'
        LEFT JOIN users u ON a.approver_id = u.user_id
        WHERE pr.requested_by = $1 AND pr.status = 'REJECTED'
        ORDER BY a.decided_at DESC
        LIMIT 3;
      `;
      const rejResult = await query(rejectedSql, [user.user_id]);
      rejResult.rows.forEach(r => {
        const roleLabel = r.approver_role === 'COORDINATOR' ? 'InfoCell Coordinator' : r.approver_role;
        notificationMessages.push({
          type: 'REQUEST_REJECTED',
          requestId: r.request_id,
          text: `⚠️ Notice: Requisition #REQ-${String(r.request_id).padStart(3, '0')} was REJECTED by ${roleLabel}. Reason: "${r.rejection_remarks || 'Requirements not aligned with standards'}"`
        });
      });

      // Requisitions returned for clarification (action needed by HOD)
      const returnedRes = await query(`
        SELECT pr.request_id, pr.ref_no,
               (SELECT a.remarks FROM approvals a
                 WHERE a.request_id = pr.request_id AND a.decision = 'RETURNED'
                 ORDER BY a.decided_at DESC LIMIT 1) AS return_remarks
          FROM purchase_requests pr
         WHERE pr.dept_id = $1 AND pr.status = 'RETURNED'
         ORDER BY pr.updated_at DESC
         LIMIT 5;
      `, [user.dept_id]);
      returnedRes.rows.forEach(r => {
        notificationMessages.push({
          type: 'REQUEST_RETURNED',
          requestId: r.request_id,
          text: `Requisition ${r.ref_no} was returned for clarification: "${r.return_remarks || 'Please review and resubmit'}"`
        });
      });

      // Also approved/ordered updates
      const hodUpdatesSql = `
        SELECT request_id, status, total_amount
        FROM purchase_requests
        WHERE requested_by = $1 AND status IN ('APPROVED', 'ORDERED', 'COMPLETED')
        ORDER BY created_at DESC
        LIMIT 3;
      `;
      const hodResult = await query(hodUpdatesSql, [user.user_id]);
      hodResult.rows.forEach(r => {
        notificationMessages.push({
          type: 'REQUEST_UPDATE',
          requestId: r.request_id,
          text: `Your requisition #REQ-${String(r.request_id).padStart(3, '0')} for ₹${Number(r.total_amount).toLocaleString('en-IN')} is now ${r.status}.`
        });
      });
    }

    res.json({
      success: true,
      notifications: {
        pendingApprovals,
        pendingDeliveries,
        messages: notificationMessages
      }
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Get aggregate dashboard statistics tailored to user role.
 */
async function getStats(req, res, next) {
  try {
    const user = req.session.user;

    // Requests count
    const reqCountRes = await query('SELECT COUNT(*) AS total FROM purchase_requests;');
    const totalRequests = parseInt(reqCountRes.rows[0].total, 10);

    // Active POs
    const poCountRes = await query(`
      SELECT COUNT(*) AS total 
      FROM purchase_orders 
      WHERE status IN ('ISSUED', 'PARTIALLY_RECEIVED');
    `);
    const activePOs = parseInt(poCountRes.rows[0].total, 10);

    // Assets count and total valuation
    const assetRes = await query(`
      SELECT 
        COUNT(*) AS total_assets,
        COALESCE(SUM(quantity), 0) AS total_units
      FROM assets
      WHERE condition <> 'DISPOSED';
    `);

    // Pending approvals waiting for current user
    const approvalsSql = `
      SELECT COUNT(*) AS count
      FROM approvals a
      JOIN purchase_requests pr ON a.request_id = pr.request_id
      WHERE a.approver_role = $1
        AND a.decision = 'PENDING'
        AND pr.status = 'UNDER_APPROVAL'
        AND ${PRIOR_STEPS_CLEARED_SQL};
    `;
    const appResult = await query(approvalsSql, [user.role]);
    const myPendingApprovals = parseInt(appResult.rows[0].count, 10);

    // Latest 3 purchase requests
    const recentSql = `
      SELECT 
        pr.request_id,
        pr.ref_no,
        pr.priority,
        d.name AS dept_name,
        u.name AS requested_by_name,
        pr.total_amount,
        pr.status,
        TO_CHAR(pr.created_at, 'DD Mon YYYY') AS formatted_date
      FROM purchase_requests pr
      JOIN departments d ON pr.dept_id = d.dept_id
      JOIN users u ON pr.requested_by = u.user_id
      ORDER BY pr.created_at DESC, pr.request_id DESC
      LIMIT 3;
    `;
    const recentRes = await query(recentSql);

    // Highlight for the newest requisition, only once it is decided
    // (APPROVED or REJECTED). Nothing is shown while it is still pending.
    let latestDecision = null;
    const latest = recentRes.rows[0];
    if (latest && ['APPROVED', 'REJECTED'].includes(latest.status)) {
      const decRes = await query(
        `SELECT a.approver_role, a.remarks, u.name AS approver_name,
                TO_CHAR(a.decided_at, 'DD Mon YYYY, HH12:MI AM') AS decided_at,
                pr.subject, pr.approval_tier
           FROM approvals a
           JOIN purchase_requests pr ON pr.request_id = a.request_id
           LEFT JOIN users u ON u.user_id = a.approver_id
          WHERE a.request_id = $1 AND a.decision = $2
          ORDER BY a.decided_at DESC, a.step_order DESC
          LIMIT 1;`,
        [latest.request_id, latest.status]
      );
      if (decRes.rows.length) {
        latestDecision = { ...latest, ...decRes.rows[0] };
      }
    }

    res.json({
      success: true,
      stats: {
        totalRequests,
        activePOs,
        totalAssets: parseInt(assetRes.rows[0].total_assets, 10),
        totalUnits: parseInt(assetRes.rows[0].total_units, 10),
        myPendingApprovals
      },
      recentRequests: recentRes.rows,
      latestDecision
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/dashboard/analytics
 * Aggregates for the dashboard charts:
 * - requisitions by status and by approval tier
 * - average time from submission to final decision
 * - lab-wise machine health (working / not working)
 * - machines due for replacement (5+ years since bill date)
 */
async function getAnalytics(req, res, next) {
  try {
    const user = req.session.user;
    const deptFilter = user.role === 'HOD' ? 'WHERE pr.dept_id = $1' : '';
    const deptParams = user.role === 'HOD' ? [user.dept_id] : [];

    const byStatus = await query(
      `SELECT pr.status, COUNT(*)::int AS count
         FROM purchase_requests pr ${deptFilter}
        GROUP BY pr.status ORDER BY pr.status;`,
      deptParams
    );

    const byTier = await query(
      `SELECT COALESCE(pr.approval_tier, 'UNVALUED') AS tier, COUNT(*)::int AS count,
              COALESCE(SUM(pr.total_amount), 0)::float AS value
         FROM purchase_requests pr ${deptFilter}
        GROUP BY 1 ORDER BY 1;`,
      deptParams
    );

    const turnaround = await query(
      `SELECT ROUND(AVG(EXTRACT(EPOCH FROM (last_decision - pr.created_at)) / 86400)::numeric, 1)::float AS avg_days,
              COUNT(*)::int AS decided
         FROM purchase_requests pr
         JOIN LATERAL (
           SELECT MAX(a.decided_at) AS last_decision FROM approvals a WHERE a.request_id = pr.request_id
         ) ld ON true
        WHERE pr.status IN ('APPROVED', 'REJECTED')
        ${user.role === 'HOD' ? 'AND pr.dept_id = $1' : ''};`,
      deptParams
    );

    const labHealth = await query(
      `SELECT ${LAB_GROUP_SQL} AS lab_group,
              COUNT(*) FILTER (WHERE condition IN ('GOOD', 'NEW', 'FAIR'))::int AS working,
              COUNT(*) FILTER (WHERE condition = 'DAMAGED')::int AS not_working,
              COUNT(*) FILTER (WHERE bill_date IS NOT NULL AND bill_date <= CURRENT_DATE - INTERVAL '5 years')::int AS due_replacement
         FROM assets
        WHERE condition <> 'DISPOSED'
        GROUP BY 1
        ORDER BY 1;`
    );

    const totals = labHealth.rows.reduce((acc, r) => {
      acc.working += r.working;
      acc.not_working += r.not_working;
      acc.due_replacement += r.due_replacement;
      return acc;
    }, { working: 0, not_working: 0, due_replacement: 0 });

    res.json({
      success: true,
      requestsByStatus: byStatus.rows,
      requestsByTier: byTier.rows,
      turnaround: turnaround.rows[0],
      labHealth: labHealth.rows.filter(r => r.lab_group !== 'Other'),
      assetTotals: totals
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getNotifications,
  getStats,
  getAnalytics
};
