/**
 * Approvals Routes (Engine 1)
 */

const express = require('express');
const router = express.Router();
const approvalController = require('../controllers/approvalController');
const { requireLogin, requireRole } = require('../middleware/auth');
const { validateIdParam } = require('../middleware/validate');

router.use(requireLogin);

/**
 * @swagger
 * /api/approvals/pending:
 *   get:
 *     summary: Get actionable pending approvals for logged-in user's role
 *     tags: [Approvals]
 *     responses:
 *       200:
 *         description: List of pending approval tasks
 */
router.get('/pending', approvalController.getPendingApprovals);

/**
 * @swagger
 * /api/approvals/{requestId}/decision:
 *   post:
 *     summary: Record a decision (approve, reject, or return to HOD for clarification)
 *     description: |
 *       The Coordinator must send estimated_cost when approving. The tier is validated
 *       server-side: it may be escalated but never set lower than the cost requires.
 *     tags: [Approvals]
 *     parameters:
 *       - in: path
 *         name: requestId
 *         required: true
 *         schema:
 *           type: integer
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [decision]
 *             properties:
 *               decision:
 *                 type: string
 *                 enum: [APPROVED, REJECTED, RETURNED]
 *               remarks:
 *                 type: string
 *               estimated_cost:
 *                 type: number
 *                 example: 180000
 *               tier:
 *                 type: string
 *                 enum: [TIER_1, TIER_2, TIER_3]
 *     responses:
 *       200:
 *         description: Decision recorded and chain advanced
 *       400:
 *         description: Missing remarks, missing cost, or tier lower than the cost requires
 *       409:
 *         description: Out-of-order decision or requisition no longer under approval
 */
router.post(
  '/:requestId/decision',
  requireRole('COORDINATOR', 'REGISTRAR', 'VC', 'PC'),
  validateIdParam('requestId'),
  approvalController.recordDecision
);

module.exports = router;
