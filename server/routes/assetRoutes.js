/**
 * Asset & Inventory Routes (Engine 2)
 */

const express = require('express');
const router = express.Router();
const assetController = require('../controllers/assetController');
const { requireLogin, requireRole } = require('../middleware/auth');

router.use(requireLogin);

/**
 * @swagger
 * /api/assets:
 *   get:
 *     summary: List assets with optional filtering
 *     tags: [Inventory]
 *     parameters:
 *       - in: query
 *         name: lab
 *         schema:
 *           type: string
 *         description: Filter by Lab name (e.g. "Lab 1", "Lab-2", "Lab 4")
 *       - in: query
 *         name: condition
 *         schema:
 *           type: string
 *           enum: [NEW, GOOD, FAIR, DAMAGED, DISPOSED]
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search by computer name or model
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 50
 *     responses:
 *       200:
 *         description: Filtered list of assets
 */
router.get('/', assetController.getAssets);

/**
 * @swagger
 * /api/assets/summary:
 *   get:
 *     summary: Get asset inventory summary counts
 *     tags: [Inventory]
 *     responses:
 *       200:
 *         description: Summary counts of working/damaged assets and by lab
 */
router.get('/summary', assetController.getInventorySummary);

/**
 * @swagger
 * /api/assets/export.csv:
 *   get:
 *     summary: Download the (filtered) inventory as CSV
 *     description: Accepts the same lab / condition / age / search filters as GET /api/assets.
 *     tags: [Inventory]
 *     responses:
 *       200:
 *         description: CSV file
 */
router.get('/export.csv', assetController.exportAssetsCsv);

/**
 * @swagger
 * /api/assets/activity:
 *   get:
 *     summary: Inventory activity log — every addition, edit and disposal, with who and when
 *     tags: [Inventory]
 *     parameters:
 *       - in: query
 *         name: type
 *         schema: { type: string, enum: [ADDITION, UPDATE, DISPOSAL] }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: include_import
 *         description: Include the opening-balance rows from the Excel import
 *         schema: { type: boolean }
 *     responses:
 *       200:
 *         description: Paginated ledger entries, newest first
 */
router.get('/activity', assetController.getInventoryActivity);

router.get('/:id', assetController.getAssetById);

/**
 * @swagger
 * /api/assets/{id}/history:
 *   get:
 *     summary: Ledger history of one asset (additions, edits, adjustments, disposal)
 *     tags: [Inventory]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Ordered list of stock_transactions for the asset
 */
router.get('/:id/history', assetController.getAssetHistory);

// Inventory modifications strictly restricted to InfoCell COORDINATOR and ADMIN
router.post('/', requireRole('ADMIN', 'COORDINATOR'), assetController.createAsset);
router.put('/:id', requireRole('ADMIN', 'COORDINATOR'), assetController.updateAsset);
// DELETE disposes (writes off) the unit; the record and its ledger trail are kept
router.delete('/:id', requireRole('ADMIN', 'COORDINATOR'), assetController.deleteAsset);

module.exports = router;
