/**
 * Asset & Inventory Controller (Engine 2 + Engine 3)
 *
 * Implements:
 * - Multi-field search / lab / condition / age filtering with pagination
 * - Lab-wise summary (single shared lab-grouping expression)
 * - Create (one row + one code per unit) / edit / dispose — every change is written to the
 *   append-only stock_transactions ledger in the SAME transaction (Engine 2)
 * - Row-level locks (SELECT ... FOR UPDATE) and an advisory lock for asset-code
 *   generation so concurrent edits cannot corrupt data (Engine 3)
 * - Per-asset history and CSV export
 *
 * Assets are never hard-deleted: "Dispose" writes the unit off (condition =
 * DISPOSED, quantity = 0) and keeps the record and its ledger trail.
 */

const { query, withTransaction } = require('../db');
const { LAB_GROUP_SQL, labGroupSql } = require('../config/labGroups');

const CONDITIONS = ['NEW', 'GOOD', 'FAIR', 'DAMAGED', 'DISPOSED'];
const EDITABLE_CONDITIONS = ['NEW', 'GOOD', 'FAIR', 'DAMAGED'];
const REPLACEMENT_AGE_YEARS = 5;
const MAX_COST = 9999999999.99;

const ASSET_COLUMNS = `
  a.asset_id,
  a.asset_code,
  a.name,
  a.type,
  a.location,
  ${labGroupSql('a.location')} AS lab_group,
  a.condition,
  a.quantity,
  a.vendor_name,
  a.bill_no,
  TO_CHAR(a.bill_date, 'YYYY-MM-DD') AS bill_date,
  TO_CHAR(a.bill_date, 'DD Mon YYYY') AS formatted_bill_date,
  CASE WHEN a.bill_date IS NULL THEN NULL
       ELSE ROUND((EXTRACT(EPOCH FROM AGE(CURRENT_DATE, a.bill_date)) / 31557600)::numeric, 1)::float
  END AS age_years,
  a.unit_cost,
  a.register_sl_no,
  a.specifications,
  d.name AS dept_name
`;

/**
 * Builds the WHERE clause shared by the list and the CSV export.
 */
function buildFilters(q) {
  const conditions = [];
  const params = [];
  const add = (sqlWithPlaceholder, value) => {
    params.push(value);
    conditions.push(sqlWithPlaceholder.replace(/\?/g, `$${params.length}`));
  };

  if (q.lab) add(`${labGroupSql('a.location')} = ?`, String(q.lab));

  if (q.condition) {
    const c = String(q.condition).toUpperCase();
    if (c === 'WORKING') conditions.push(`a.condition IN ('GOOD', 'NEW', 'FAIR')`);
    else add(`a.condition = ?`, c);
  }
  // Disposed units are hidden unless explicitly requested
  if (!q.condition || String(q.condition).toUpperCase() !== 'DISPOSED') {
    conditions.push(`a.condition <> 'DISPOSED'`);
  }

  if (q.age === 'old') {
    conditions.push(`a.bill_date IS NOT NULL AND a.bill_date <= CURRENT_DATE - INTERVAL '${REPLACEMENT_AGE_YEARS} years'`);
  }

  if (q.search) {
    add(`(a.asset_code ILIKE ? OR a.name ILIKE ? OR a.vendor_name ILIKE ? OR a.location ILIKE ?
          OR a.register_sl_no::text ILIKE ? OR a.bill_no ILIKE ? OR a.specifications::text ILIKE ?)`,
        `%${String(q.search).slice(0, 100)}%`);
  }

  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

/**
 * GET /api/assets?lab=&condition=&age=old&search=&page=&limit=
 */
async function getAssets(req, res, next) {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500);
    const offset = (page - 1) * limit;

    const { where, params } = buildFilters(req.query);

    const countRes = await query(`SELECT COUNT(*) AS total FROM assets a ${where};`, params);
    const total = parseInt(countRes.rows[0].total, 10);

    const result = await query(
      `SELECT ${ASSET_COLUMNS}
         FROM assets a
         JOIN departments d ON a.dept_id = d.dept_id
         ${where}
        ORDER BY a.asset_id ASC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2};`,
      [...params, limit, offset]
    );

    res.json({
      success: true,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      assets: result.rows
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/assets/summary
 */
async function getInventorySummary(req, res, next) {
  try {
    const totalRes = await query(`
      SELECT
        COUNT(*) FILTER (WHERE condition <> 'DISPOSED')::int                         AS total_pcs,
        COUNT(*) FILTER (WHERE condition IN ('GOOD', 'NEW', 'FAIR'))::int             AS working_pcs,
        COUNT(*) FILTER (WHERE condition = 'DAMAGED')::int                           AS not_working_pcs,
        COUNT(*) FILTER (WHERE condition = 'DISPOSED')::int                          AS disposed_pcs,
        COUNT(*) FILTER (WHERE condition <> 'DISPOSED' AND bill_date IS NOT NULL
                           AND bill_date <= CURRENT_DATE - INTERVAL '${REPLACEMENT_AGE_YEARS} years')::int AS due_replacement
      FROM assets;
    `);

    const labsRes = await query(`
      SELECT ${LAB_GROUP_SQL} AS lab_group, COUNT(*)::int AS count
        FROM assets
       WHERE condition <> 'DISPOSED'
       GROUP BY 1
       ORDER BY 1;
    `);

    res.json({
      success: true,
      summary: totalRes.rows[0],
      byLab: labsRes.rows,
      replacementAgeYears: REPLACEMENT_AGE_YEARS
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/assets/:id   (numeric id or asset code)
 */
async function getAssetById(req, res, next) {
  try {
    const result = await query(
      `SELECT ${ASSET_COLUMNS}
         FROM assets a
         JOIN departments d ON a.dept_id = d.dept_id
        WHERE a.asset_id::text = $1 OR a.asset_code = $1;`,
      [String(req.params.id)]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Asset not found' });
    }
    res.json({ success: true, asset: result.rows[0] });
  } catch (err) {
    next(err);
  }
}

/**
 * Validates and normalises an asset payload.
 * Returns { data } or { error }.
 *
 * On CREATE every registry field is mandatory (make/model, lab, condition,
 * number of units, processor, generation, RAM, storage, monitor, OS,
 * licensing, antivirus, vendor, ISR entry no., bill no, bill date, unit cost).
 * On EDIT, fields that are not sent keep their current value, so older
 * imported records with blank fields can still be edited.
 */
const REQUIRED_SPEC_FIELDS = [
  ['processor', 'Processor'],
  ['generation', 'Generation'],
  ['ram', 'RAM & type'],
  ['hdd', 'Storage (HDD / SSD)'],
  ['monitor', 'Monitor'],
  ['os', 'Operating system']
];
const MAX_UNITS_PER_ADD = 100;

function validateAssetPayload(body, { isCreate }) {
  const str = (v) => (typeof v === 'string' ? v.trim() : '');

  const name = str(body.name);
  if (!name) return { error: 'Make & model name is required.' };
  if (name.length > 150) return { error: 'Asset name must be 150 characters or fewer.' };

  const location = str(body.location);
  if (isCreate && !location) return { error: 'Lab / location is required.' };
  if (location.length > 100) return { error: 'Location must be 100 characters or fewer.' };

  const condition = body.condition ? String(body.condition).toUpperCase() : null;
  if (isCreate && !condition) return { error: 'Operating condition is required.' };
  if (condition && !EDITABLE_CONDITIONS.includes(condition)) {
    return { error: `Condition must be one of ${EDITABLE_CONDITIONS.join(', ')}. Use "Dispose" to write a unit off.` };
  }

  // Each asset code is ONE physical unit. "quantity" on create means
  // "how many units to register" — one row (and one code) is created per unit.
  let units = 1;
  if (isCreate) {
    units = body.quantity === undefined || body.quantity === '' ? NaN : Number(body.quantity);
    if (!Number.isInteger(units) || units < 1 || units > MAX_UNITS_PER_ADD) {
      return { error: `Number of units must be a whole number from 1 to ${MAX_UNITS_PER_ADD}.` };
    }
  }

  const rawCost = body.unit_cost;
  let unitCost = rawCost === undefined || rawCost === null || rawCost === '' ? null : Number(rawCost);
  if (unitCost !== null && (!Number.isFinite(unitCost) || unitCost < 0 || unitCost > MAX_COST)) {
    return { error: 'Unit cost must be a valid non-negative amount.' };
  }
  if (isCreate && !(unitCost > 0)) return { error: 'Unit cost (₹) is required and must be greater than 0.' };

  let registerSlNo = body.register_sl_no === undefined || body.register_sl_no === null || body.register_sl_no === '' ? null : Number(body.register_sl_no);
  if (registerSlNo !== null && (!Number.isInteger(registerSlNo) || registerSlNo < 0)) {
    return { error: 'ISR (Inventory Stock Register) entry number must be a whole number.' };
  }

  if (isCreate && !(registerSlNo > 0)) return { error: 'ISR (Inventory Stock Register) entry number is required.' };

  const vendorName = str(body.vendor_name).slice(0, 150);
  if (isCreate && !vendorName) return { error: 'Supplier / vendor is required.' };

  const billNo = str(body.bill_no).slice(0, 100);
  if (isCreate && !billNo) return { error: 'Invoice / bill number is required.' };

  const billDate = body.bill_date ? String(body.bill_date).slice(0, 10) : null;
  if (isCreate && !billDate) return { error: 'Invoice / bill date is required.' };
  if (billDate && !/^\d{4}-\d{2}-\d{2}$/.test(billDate)) {
    return { error: 'Bill date must be in YYYY-MM-DD format.' };
  }
  if (billDate && billDate > new Date().toISOString().slice(0, 10)) {
    return { error: 'Bill date cannot be in the future.' };
  }

  const specs = body.specifications && typeof body.specifications === 'object' && !Array.isArray(body.specifications)
    ? { ...body.specifications } : {};

  if (isCreate) {
    for (const [key, label] of REQUIRED_SPEC_FIELDS) {
      if (!str(specs[key])) return { error: `${label} is required.` };
    }
    for (const key of ['licensed', 'antivirus']) {
      if (typeof specs[key] !== 'boolean') {
        return { error: `${key === 'licensed' ? 'Software licensing' : 'Antivirus protection'} must be selected.` };
      }
    }
  }
  for (const [key] of REQUIRED_SPEC_FIELDS) {
    if (typeof specs[key] === 'string') specs[key] = specs[key].trim().slice(0, 200);
  }

  return {
    data: {
      name,
      location,
      condition,
      units,
      unit_cost: unitCost,
      vendor_name: vendorName || null,
      bill_no: billNo || null,
      bill_date: billDate,
      register_sl_no: registerSlNo,
      specifications: specs
    }
  };
}

async function writeLedger(client, { assetId, userId, type, quantity, remarks, details, deptId }) {
  await client.query(
    `INSERT INTO stock_transactions (asset_id, done_by, txn_type, quantity, from_dept_id, to_dept_id, remarks, details)
     VALUES ($1, $2, $3, $4, $5, $5, $6, $7);`,
    [assetId, userId, type, quantity, deptId || null, remarks || null, details ? JSON.stringify(details) : null]
  );
}

/**
 * POST /api/assets   (COORDINATOR, ADMIN)
 * Registers `quantity` units. Every unit becomes its own row with its own
 * asset code (quantity 1), e.g. adding 3 PCs to Lab 4 creates
 * Lab4-PC44, Lab4-PC45 and Lab4-PC46.
 */
async function createAsset(req, res, next) {
  try {
    const check = validateAssetPayload(req.body, { isCreate: true });
    if (check.error) return res.status(400).json({ success: false, message: check.error });
    const a = check.data;
    const user = req.session.user;
    const suppliedCode = typeof req.body.asset_code === 'string' ? req.body.asset_code.trim() : '';
    if (suppliedCode.length > 60) return res.status(400).json({ success: false, message: 'Asset code must be 60 characters or fewer.' });
    if (suppliedCode && a.units > 1) {
      return res.status(400).json({ success: false, message: 'A custom asset code can only be given when adding a single unit. Leave it blank to auto-generate one code per unit.' });
    }

    const created = await withTransaction(async (client) => {
      const codes = [];
      if (suppliedCode) {
        codes.push(suppliedCode);
      } else {
        // Serialise code generation per lab prefix so two coordinators adding
        // PCs to the same lab at the same moment can never get the same code.
        const prefix = `${a.location.replace(/[^a-zA-Z0-9]/g, '')}-PC`;
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1));`, [prefix]);
        const maxRes = await client.query(
          `SELECT COALESCE(MAX(substring(asset_code FROM '^' || $1 || '([0-9]+)$')::int), 0) AS max_no
             FROM assets WHERE asset_code ~ ('^' || $1 || '[0-9]+$');`,
          [prefix]
        );
        const start = parseInt(maxRes.rows[0].max_no, 10) + 1;
        for (let i = 0; i < a.units; i++) codes.push(`${prefix}${start + i}`);
      }

      const rows = [];
      for (const code of codes) {
        const ins = await client.query(
          `INSERT INTO assets (
             asset_code, name, type, location, condition, quantity, unit_cost,
             vendor_name, bill_no, bill_date, register_sl_no, specifications, dept_id
           )
           VALUES ($1, $2, 'DURABLE', $3, $4, 1, $5, $6, $7, $8, $9, $10, 1)
           RETURNING *, TO_CHAR(bill_date, 'YYYY-MM-DD') AS bill_date;`,
          [code, a.name, a.location, a.condition, a.unit_cost, a.vendor_name, a.bill_no, a.bill_date,
           a.register_sl_no, JSON.stringify(a.specifications)]
        );
        const row = ins.rows[0];
        await writeLedger(client, {
          assetId: row.asset_id, userId: user.user_id, type: 'ADDITION', quantity: 1,
          deptId: row.dept_id,
          remarks: codes.length > 1
            ? `Unit ${rows.length + 1} of ${codes.length} registered at ${row.location}`
            : `Unit registered at ${row.location}`,
          details: { asset_code: row.asset_code, condition: row.condition, bill_no: row.bill_no }
        });
        rows.push(row);
      }
      return rows;
    });

    const codeList = created.length > 3
      ? `${created[0].asset_code} … ${created[created.length - 1].asset_code}`
      : created.map(r => r.asset_code).join(', ');
    res.status(201).json({
      success: true,
      message: created.length === 1
        ? `Asset ${created[0].asset_code} added to ${created[0].location} successfully.`
        : `${created.length} units added to ${created[0].location}: ${codeList}.`,
      count: created.length,
      asset: created[0],
      assets: created
    });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ success: false, message: `Asset code '${req.body.asset_code}' already exists. Leave it blank to auto-generate.` });
    }
    next(err);
  }
}

const TRACKED_FIELDS = ['name', 'location', 'condition', 'unit_cost', 'vendor_name', 'bill_no', 'bill_date', 'register_sl_no'];

/**
 * PUT /api/assets/:id   (COORDINATOR, ADMIN)
 * Specifications are MERGED into the existing JSONB, so imported keys such as
 * make / model / ddr / bit are never lost by an edit.
 */
async function updateAsset(req, res, next) {
  try {
    const check = validateAssetPayload(req.body, { isCreate: false });
    if (check.error) return res.status(400).json({ success: false, message: check.error });
    const a = check.data;
    const user = req.session.user;

    const updated = await withTransaction(async (client) => {
      const curRes = await client.query(
        `SELECT *, TO_CHAR(bill_date, 'YYYY-MM-DD') AS bill_date
           FROM assets WHERE asset_id::text = $1 OR asset_code = $1 FOR UPDATE;`,
        [String(req.params.id)]
      );
      if (curRes.rows.length === 0) throw { status: 404, message: 'Asset not found.' };
      const cur = curRes.rows[0];
      if (cur.condition === 'DISPOSED') throw { status: 409, message: `Asset ${cur.asset_code} has been disposed and can no longer be edited.` };

      // Keep the existing value for anything the client did not send
      const has = (k) => Object.prototype.hasOwnProperty.call(req.body, k);
      const merged = {
        name: a.name,
        location: a.location || cur.location,
        condition: a.condition || cur.condition,
        unit_cost: has('unit_cost') ? (a.unit_cost ?? 0) : cur.unit_cost,
        vendor_name: has('vendor_name') ? (a.vendor_name || 'KLE Tech University Store') : cur.vendor_name,
        bill_no: has('bill_no') ? a.bill_no : cur.bill_no,
        bill_date: has('bill_date') ? a.bill_date : cur.bill_date,
        register_sl_no: has('register_sl_no') ? a.register_sl_no : cur.register_sl_no
      };

      const upd = await client.query(
        `UPDATE assets SET
           name = $1, location = $2, condition = $3, unit_cost = $4,
           vendor_name = $5, bill_no = $6, bill_date = $7, register_sl_no = $8,
           specifications = COALESCE(specifications, '{}'::jsonb) || $9::jsonb
         WHERE asset_id = $10
         RETURNING *, TO_CHAR(bill_date, 'YYYY-MM-DD') AS bill_date;`,
        [merged.name, merged.location, merged.condition, merged.unit_cost, merged.vendor_name,
         merged.bill_no, merged.bill_date, merged.register_sl_no, JSON.stringify(a.specifications), cur.asset_id]
      );
      const row = upd.rows[0];

      // Ledger: record exactly what changed
      const changes = {};
      for (const f of TRACKED_FIELDS) {
        const before = cur[f] === null || cur[f] === undefined ? null : String(cur[f]);
        const after = row[f] === null || row[f] === undefined ? null : String(row[f]);
        if (before !== after) changes[f] = { from: cur[f], to: row[f] };
      }
      const specBefore = cur.specifications || {};
      const specAfter = row.specifications || {};
      for (const k of Object.keys(specAfter)) {
        if (JSON.stringify(specBefore[k]) !== JSON.stringify(specAfter[k])) {
          changes[`spec.${k}`] = { from: specBefore[k] ?? null, to: specAfter[k] };
        }
      }

      if (Object.keys(changes).length > 0) {
        const summary = Object.keys(changes).map(k => k.replace('spec.', '')).join(', ');
        await writeLedger(client, {
          assetId: row.asset_id, userId: user.user_id, type: 'UPDATE', quantity: 0,
          deptId: row.dept_id, remarks: `Edited: ${summary}`, details: changes
        });
      }
      return row;
    });

    res.json({
      success: true,
      message: `Asset ${updated.asset_code} updated successfully.`,
      asset: updated
    });
  } catch (err) {
    next(err);
  }
}

/**
 * DELETE /api/assets/:id   Body/query: { reason? }
 * Disposes (writes off) the unit instead of erasing it.
 */
async function deleteAsset(req, res, next) {
  try {
    const user = req.session.user;
    const reasonRaw = (req.body && req.body.reason) || req.query.reason || '';
    const reason = String(reasonRaw).trim().slice(0, 500) || 'Written off from registry';

    const row = await withTransaction(async (client) => {
      const curRes = await client.query(
        `SELECT asset_id, asset_code, quantity, condition, dept_id, location FROM assets
          WHERE asset_id::text = $1 OR asset_code = $1 FOR UPDATE;`,
        [String(req.params.id)]
      );
      if (curRes.rows.length === 0) throw { status: 404, message: 'Asset not found.' };
      const cur = curRes.rows[0];
      if (cur.condition === 'DISPOSED') throw { status: 409, message: `Asset ${cur.asset_code} is already disposed.` };

      await client.query(
        `UPDATE assets SET condition = 'DISPOSED', quantity = 0 WHERE asset_id = $1;`,
        [cur.asset_id]
      );
      await writeLedger(client, {
        assetId: cur.asset_id, userId: user.user_id, type: 'DISPOSAL', quantity: -cur.quantity,
        deptId: cur.dept_id, remarks: reason,
        details: { previous_condition: cur.condition, previous_quantity: cur.quantity, location: cur.location }
      });
      return cur;
    });

    res.json({
      success: true,
      message: `Asset ${row.asset_code} disposed and removed from active inventory. Its record and history are retained in the ledger.`
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/assets/:id/history — ledger trail for one asset (newest first)
 */
async function getAssetHistory(req, res, next) {
  try {
    const assetRes = await query(
      `SELECT asset_id, asset_code FROM assets WHERE asset_id::text = $1 OR asset_code = $1;`,
      [String(req.params.id)]
    );
    if (assetRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Asset not found.' });

    const hist = await query(
      `SELECT t.txn_id, t.txn_type, t.quantity, t.remarks, t.details,
              u.name AS done_by_name, u.role AS done_by_role,
              TO_CHAR(t.txn_date, 'DD Mon YYYY, HH12:MI AM') AS formatted_date
         FROM stock_transactions t
         JOIN users u ON t.done_by = u.user_id
        WHERE t.asset_id = $1
        ORDER BY t.txn_date DESC, t.txn_id DESC;`,
      [assetRes.rows[0].asset_id]
    );

    res.json({ success: true, asset_code: assetRes.rows[0].asset_code, history: hist.rows });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/assets/activity?type=&search=&from=&to=&include_import=&page=&limit=
 * Inventory-wide audit trail (who changed what, when) read from the
 * append-only stock_transactions ledger. The 286 "opening balance" rows from
 * the Excel import are hidden unless include_import=true.
 */
const ACTIVITY_TYPES = ['ADDITION', 'UPDATE', 'DISPOSAL', 'ADJUSTMENT', 'TRANSFER', 'ISSUE', 'RETURN'];

async function getInventoryActivity(req, res, next) {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 200);
    const conds = [];
    const params = [];
    const add = (sql, v) => { params.push(v); conds.push(sql.replace('?', `$${params.length}`)); };

    if (req.query.type) {
      const t = String(req.query.type).toUpperCase();
      if (!ACTIVITY_TYPES.includes(t)) return res.status(400).json({ success: false, message: 'Unknown activity type.' });
      add('t.txn_type = ?', t);
    }
    if (String(req.query.include_import) !== 'true') {
      conds.push(`NOT (t.txn_type = 'ADDITION' AND t.details ? 'source')`);
    }
    if (req.query.search) {
      params.push(`%${String(req.query.search).slice(0, 100)}%`);
      const n = `$${params.length}`;
      conds.push(`(a.asset_code ILIKE ${n} OR a.name ILIKE ${n} OR u.name ILIKE ${n} OR t.remarks ILIKE ${n})`);
    }
    const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
    if (isDate(req.query.from)) add(`t.txn_date >= ?::date`, req.query.from);
    if (isDate(req.query.to)) add(`t.txn_date < (?::date + 1)`, req.query.to);

    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const from = `FROM stock_transactions t
                  JOIN assets a ON a.asset_id = t.asset_id
                  JOIN users u ON u.user_id = t.done_by`;

    const countRes = await query(`SELECT COUNT(*)::int AS total ${from} ${where};`, params);
    const total = countRes.rows[0].total;

    const rows = await query(
      `SELECT t.txn_id, t.txn_type, t.quantity, t.remarks, t.details,
              a.asset_id, a.asset_code, a.name AS asset_name, a.location, ${labGroupSql('a.location')} AS lab_group,
              u.name AS done_by_name, u.role AS done_by_role,
              TO_CHAR(t.txn_date, 'DD Mon YYYY, HH12:MI AM') AS formatted_date
         ${from} ${where}
        ORDER BY t.txn_date DESC, t.txn_id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2};`,
      [...params, limit, (page - 1) * limit]
    );

    const summary = await query(
      `SELECT
         COUNT(*) FILTER (WHERE txn_type = 'ADDITION' AND NOT (details ? 'source'))::int AS added,
         COUNT(*) FILTER (WHERE txn_type = 'UPDATE')::int AS edited,
         COUNT(*) FILTER (WHERE txn_type = 'DISPOSAL')::int AS disposed
       FROM stock_transactions;`
    );

    res.json({
      success: true,
      total,
      page,
      limit,
      totalPages: Math.max(Math.ceil(total / limit), 1),
      summary: summary.rows[0],
      activity: rows.rows
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/assets/export.csv — same filters as the list, no pagination.
 */
async function exportAssetsCsv(req, res, next) {
  try {
    const { where, params } = buildFilters(req.query);
    const result = await query(
      `SELECT ${ASSET_COLUMNS}
         FROM assets a
         JOIN departments d ON a.dept_id = d.dept_id
         ${where}
        ORDER BY a.asset_id ASC;`,
      params
    );

    const cols = [
      ['Asset Code', r => r.asset_code],
      ['Make / Model', r => r.name],
      ['Lab', r => r.lab_group],
      ['Location (register)', r => r.location],
      ['Condition', r => r.condition],
      ['Processor', r => (r.specifications || {}).processor],
      ['Generation', r => (r.specifications || {}).generation],
      ['RAM', r => [(r.specifications || {}).ram, (r.specifications || {}).ddr].filter(Boolean).join(' ')],
      ['Storage', r => (r.specifications || {}).hdd],
      ['Monitor', r => (r.specifications || {}).monitor],
      ['OS', r => [(r.specifications || {}).os, (r.specifications || {}).bit].filter(Boolean).join(' ')],
      ['Licensed', r => ((r.specifications || {}).licensed ? 'Yes' : 'No')],
      ['Antivirus', r => ((r.specifications || {}).antivirus ? 'Yes' : 'No')],
      ['Vendor', r => r.vendor_name],
      ['ISR Sl No', r => r.register_sl_no],
      ['Bill No', r => r.bill_no],
      ['Bill Date', r => r.bill_date],
      ['Age (years)', r => r.age_years],
      ['Unit Cost (INR)', r => r.unit_cost],
      ['Remarks', r => (r.specifications || {}).remarks]
    ];

    const cell = (v) => {
      if (v === null || v === undefined) return '';
      let s = String(v);
      // Prevent spreadsheet formula injection
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    const lines = [cols.map(c => cell(c[0])).join(',')];
    for (const r of result.rows) lines.push(cols.map(c => cell(c[1](r))).join(','));

    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="KLE-InfoCell-Inventory-${stamp}.csv"`);
    // BOM so Excel opens ₹ / UTF-8 correctly
    res.send('﻿' + lines.join('\r\n'));
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getAssets,
  getInventorySummary,
  getAssetById,
  createAsset,
  updateAsset,
  deleteAsset,
  getAssetHistory,
  getInventoryActivity,
  exportAssetsCsv,
  CONDITIONS
};
