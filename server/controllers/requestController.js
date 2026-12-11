/**
 * Purchase Request Controller (Engine 1)
 *
 * Implements:
 * - HOD requisition submission (7-column official format, no prices)
 * - Permanent reference number generated and stored inside the transaction
 * - Normal / Urgent priority
 * - Revise & resubmit after a requisition is RETURNED for clarification
 * - List (with current stage) and detail views
 */

const { query, withTransaction } = require('../db');

const PRIORITIES = ['NORMAL', 'URGENT'];
const MAX_ITEMS = 50;

/**
 * Validates and normalises the 7-column item rows.
 * Returns { items } or { error }.
 */
function validateItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return { error: 'At least one request item is required.' };
  }
  if (items.length > MAX_ITEMS) {
    return { error: `A single requisition can contain at most ${MAX_ITEMS} items.` };
  }

  const validated = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i] || {};
    const itemName = String(it.item_name || '').trim();
    const qty = Number(it.quantity);

    if (!itemName) {
      return { error: `Item #${i + 1} is missing a valid equipment name.` };
    }
    if (itemName.length > 150) {
      return { error: `Item #${i + 1}: equipment name must be 150 characters or fewer.` };
    }
    if (!Number.isInteger(qty) || qty <= 0 || qty > 100000) {
      return { error: `Item "${itemName}" must have a whole-number quantity greater than 0.` };
    }

    const location = String(it.location || '').trim();
    const isr = String(it.isr_no_and_date || '').trim();
    if (location.length > 100) return { error: `Item #${i + 1}: location must be 100 characters or fewer.` };
    if (isr.length > 150) return { error: `Item #${i + 1}: ISR No. & Date must be 150 characters or fewer.` };

    validated.push({
      item_id: i + 1,
      item_name: itemName,
      specification: String(it.specification || '').trim(),
      quantity: qty,
      // HOD never sets prices — valuation is done by the InfoCell Coordinator
      estimated_price: 0,
      location,
      purpose: String(it.purpose || '').trim(),
      isr_no_and_date: isr
    });
  }
  return { items: validated };
}

function validateHeader(body) {
  const justification = typeof body.justification === 'string' ? body.justification.trim() : '';
  if (!justification) {
    return { error: 'Justification is required for submitting a purchase request.' };
  }
  const priority = body.priority ? String(body.priority).toUpperCase() : 'NORMAL';
  if (!PRIORITIES.includes(priority)) {
    return { error: 'Priority must be NORMAL or URGENT.' };
  }
  const subject = ((typeof body.subject === 'string' && body.subject.trim()) || 'Approval Request for Departmental Equipment').slice(0, 255);
  const budgetJson = body.budget_details ? JSON.stringify(body.budget_details) : null;
  return { justification, priority, subject, budgetJson };
}

async function insertItems(client, requestId, items) {
  for (const it of items) {
    await client.query(
      `INSERT INTO request_items (request_id, item_id, item_name, specification, quantity, estimated_price, location, purpose, isr_no_and_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9);`,
      [requestId, it.item_id, it.item_name, it.specification, it.quantity, it.estimated_price, it.location, it.purpose, it.isr_no_and_date]
    );
  }
}

/**
 * POST /api/requests  (HOD only)
 * Body: { subject?, justification, budget_details?, priority?, items: [...] }
 */
async function createRequest(req, res, next) {
  try {
    const user = req.session.user;

    if (user.role !== 'HOD') {
      return res.status(403).json({
        success: false,
        message: 'Permission denied: Only Department HODs can initiate purchase requisitions.'
      });
    }

    const header = validateHeader(req.body);
    if (header.error) return res.status(400).json({ success: false, message: header.error });

    const itemCheck = validateItems(req.body.items);
    if (itemCheck.error) return res.status(400).json({ success: false, message: itemCheck.error });

    const created = await withTransaction(async (client) => {
      // 1. Insert requisition header
      const prRes = await client.query(
        `INSERT INTO purchase_requests (dept_id, requested_by, subject, justification, budget_details, total_amount, status, priority)
         VALUES ($1, $2, $3, $4, $5, 0, 'UNDER_APPROVAL', $6)
         RETURNING request_id;`,
        [user.dept_id, user.user_id, header.subject, header.justification, header.budgetJson, header.priority]
      );
      const requestId = prRes.rows[0].request_id;

      // 2. Permanent reference number derived from the unique request_id and
      //    the current year — stored, so it can never collide or change.
      const refRes = await client.query(
        `UPDATE purchase_requests
            SET ref_no = 'KLE-TECH/INFOCELL/REQ/' || EXTRACT(YEAR FROM created_at)::int || '/' || LPAD(request_id::text, 3, '0')
          WHERE request_id = $1
          RETURNING ref_no;`,
        [requestId]
      );

      // 3. Line items
      await insertItems(client, requestId, itemCheck.items);

      // 4. Approval steps: HOD auto-endorses, Coordinator queued for scrutiny
      await client.query(
        `INSERT INTO approvals (request_id, approval_id, approver_id, approver_role, step_order, decision, remarks, decided_at)
         VALUES ($1, 1, $2, 'HOD', 1, 'APPROVED', 'Request initiated and endorsed by HOD', NOW());`,
        [requestId, user.user_id]
      );
      await client.query(
        `INSERT INTO approvals (request_id, approval_id, approver_role, step_order, decision)
         VALUES ($1, 2, 'COORDINATOR', 2, 'PENDING');`,
        [requestId]
      );

      return { requestId, refNo: refRes.rows[0].ref_no };
    });

    res.status(201).json({
      success: true,
      message: `Purchase Requisition ${created.refNo} submitted successfully and forwarded to InfoCell Coordinator.`,
      request_id: created.requestId,
      ref_no: created.refNo,
      priority: header.priority,
      total_amount: 0
    });

  } catch (err) {
    next(err);
  }
}

/**
 * PUT /api/requests/:id/resubmit  (HOD of the same department)
 * Revises a RETURNED requisition and sends it back to the Coordinator.
 * The full trail (including the "returned" remark) is preserved.
 */
async function resubmitRequest(req, res, next) {
  try {
    const user = req.session.user;
    const requestId = parseInt(req.params.id, 10);

    if (user.role !== 'HOD') {
      return res.status(403).json({ success: false, message: 'Only the originating HOD can revise a requisition.' });
    }

    const header = validateHeader(req.body);
    if (header.error) return res.status(400).json({ success: false, message: header.error });

    const itemCheck = validateItems(req.body.items);
    if (itemCheck.error) return res.status(400).json({ success: false, message: itemCheck.error });

    const refNo = await withTransaction(async (client) => {
      const prRes = await client.query(
        `SELECT request_id, dept_id, status, ref_no FROM purchase_requests WHERE request_id = $1 FOR UPDATE;`,
        [requestId]
      );
      if (prRes.rows.length === 0) throw { status: 404, message: 'Purchase request not found.' };

      const pr = prRes.rows[0];
      if (pr.dept_id !== user.dept_id) throw { status: 403, message: 'Access denied to other department requests.' };
      if (pr.status !== 'RETURNED') {
        throw { status: 409, message: `Only requisitions returned for clarification can be revised (current status: ${pr.status}).` };
      }

      await client.query(
        `UPDATE purchase_requests
            SET subject = $1, justification = $2, budget_details = $3, priority = $4,
                status = 'UNDER_APPROVAL', updated_at = NOW()
          WHERE request_id = $5;`,
        [header.subject, header.justification, header.budgetJson, header.priority, requestId]
      );

      await client.query(`DELETE FROM request_items WHERE request_id = $1;`, [requestId]);
      await insertItems(client, requestId, itemCheck.items);

      const maxRes = await client.query(
        `SELECT COALESCE(MAX(step_order), 0) AS max_step, COALESCE(MAX(approval_id), 0) AS max_id
           FROM approvals WHERE request_id = $1;`,
        [requestId]
      );
      const nextStep = Math.max(parseInt(maxRes.rows[0].max_step, 10), parseInt(maxRes.rows[0].max_id, 10)) + 1;

      await client.query(
        `INSERT INTO approvals (request_id, approval_id, approver_id, approver_role, step_order, decision, remarks, decided_at)
         VALUES ($1, $2, $3, 'HOD', $2, 'APPROVED', 'Revised as requested and resubmitted by HOD', NOW());`,
        [requestId, nextStep, user.user_id]
      );
      await client.query(
        `INSERT INTO approvals (request_id, approval_id, approver_role, step_order, decision)
         VALUES ($1, $2, 'COORDINATOR', $2, 'PENDING');`,
        [requestId, nextStep + 1]
      );

      return pr.ref_no;
    });

    res.json({
      success: true,
      message: `Requisition ${refNo} revised and resubmitted to the InfoCell Coordinator.`,
      request_id: requestId,
      ref_no: refNo
    });
  } catch (err) {
    next(err);
  }
}

const LIST_COLUMNS = `
  pr.request_id,
  pr.ref_no,
  d.name AS dept_name,
  u.name AS requested_by_name,
  pr.subject,
  pr.justification,
  pr.total_amount,
  pr.status,
  pr.priority,
  pr.approval_tier,
  pr.created_at,
  TO_CHAR(pr.created_at, 'DD Mon YYYY, HH12:MI AM') AS formatted_date,
  (SELECT a.approver_role FROM approvals a
    WHERE a.request_id = pr.request_id AND a.decision = 'PENDING'
    ORDER BY a.step_order LIMIT 1) AS pending_with,
  (SELECT COUNT(*) FROM request_items ri WHERE ri.request_id = pr.request_id)::int AS item_count,
  FLOOR(EXTRACT(EPOCH FROM (NOW() - pr.created_at)) / 86400)::int AS days_open
`;

/**
 * GET /api/requests
 * HOD sees their own department's requests; other roles see all.
 */
async function getRequests(req, res, next) {
  try {
    const user = req.session.user;
    const params = [];
    let where = '';

    if (user.role === 'HOD') {
      where = 'WHERE pr.dept_id = $1';
      params.push(user.dept_id);
    }

    const result = await query(
      `SELECT ${LIST_COLUMNS}
         FROM purchase_requests pr
         JOIN departments d ON pr.dept_id = d.dept_id
         JOIN users u ON pr.requested_by = u.user_id
         ${where}
        ORDER BY pr.request_id DESC;`,
      params
    );

    res.json({ success: true, requests: result.rows });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/requests/:id
 * Header, line items and the full approval trail.
 */
async function getRequestDetail(req, res, next) {
  try {
    const id = parseInt(req.params.id, 10);
    const user = req.session.user;

    const prRes = await query(
      `SELECT
        pr.*,
        d.name AS dept_name,
        u.name AS requested_by_name,
        u.email AS requested_by_email,
        TO_CHAR(pr.created_at, 'DD Mon YYYY, HH12:MI AM') AS formatted_date
       FROM purchase_requests pr
       JOIN departments d ON pr.dept_id = d.dept_id
       JOIN users u ON pr.requested_by = u.user_id
       WHERE pr.request_id = $1;`,
      [id]
    );

    if (prRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Purchase request not found' });
    }

    const request = prRes.rows[0];

    if (user.role === 'HOD' && request.dept_id !== user.dept_id) {
      return res.status(403).json({ success: false, message: 'Access denied to other department requests' });
    }

    const itemsRes = await query(
      `SELECT * FROM request_items WHERE request_id = $1 ORDER BY item_id ASC;`,
      [id]
    );

    const appRes = await query(
      `SELECT
        a.approval_id,
        a.step_order,
        a.approver_role,
        a.decision,
        a.remarks,
        u.name AS approver_name,
        TO_CHAR(a.decided_at, 'DD Mon YYYY, HH12:MI AM') AS formatted_decided_at
       FROM approvals a
       LEFT JOIN users u ON a.approver_id = u.user_id
       WHERE a.request_id = $1
       ORDER BY a.step_order ASC;`,
      [id]
    );

    res.json({
      success: true,
      request,
      items: itemsRes.rows,
      approvals: appRes.rows
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/requests/next-ref
 * Provisional upcoming reference number, read from the id sequence (so it is
 * correct even after rows are deleted). The number that is actually stored is
 * assigned inside the insert transaction.
 */
async function getNextRef(req, res, next) {
  try {
    const result = await query(
      `SELECT CASE WHEN is_called THEN last_value + 1 ELSE last_value END AS next_id,
              EXTRACT(YEAR FROM NOW())::int AS year
         FROM purchase_requests_request_id_seq;`
    );
    const nextId = parseInt(result.rows[0].next_id, 10);
    const refNo = `KLE-TECH/INFOCELL/REQ/${result.rows[0].year}/${String(nextId).padStart(3, '0')}`;
    res.json({ success: true, next_id: nextId, ref_no: refNo, provisional: true });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  createRequest,
  resubmitRequest,
  getRequests,
  getRequestDetail,
  getNextRef
};
