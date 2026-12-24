/**
 * scripts/concurrency-test.js  —  Engine 3 (OS): Concurrency Control demo
 *
 * Fires many requests at the SAME instant (Promise.all) and proves that the
 * pessimistic locks keep the data consistent:
 *
 *  Test A  Race on an approval step
 *          8 simultaneous "APPROVE" calls by the Registrar on one requisition.
 *          SELECT ... FOR UPDATE on purchase_requests serialises them, so
 *          exactly ONE succeeds and the step is signed exactly once.
 *
 *  Test B  Race on disposing the same machine
 *          10 simultaneous "Dispose" calls on one unit. The row lock on assets
 *          serialises them: exactly 1 succeeds, 9 are refused, and the ledger
 *          gets exactly ONE disposal entry (no double write-off).
 *
 *  Test C  Race on asset-code generation
 *          4 coordinators each add 3 PCs to the same lab at the same moment.
 *          The advisory lock (pg_advisory_xact_lock) makes all 12 codes unique.
 *
 * Run (server must be running):  npm run test:concurrency
 */

const { query, pool } = require('../server/db');

const BASE = process.env.TEST_BASE_URL || 'http://localhost:3000';
let failures = 0;

async function call(method, path, body, cookie) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  let json = {};
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

async function login(email) {
  const res = await fetch(BASE + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123' })
  });
  if (res.status !== 200) throw new Error(`Login failed for ${email}`);
  return res.headers.get('set-cookie').split(';')[0];
}

function expect(label, ok, detail = '') {
  console.log(`   [${ok ? 'PASS' : 'FAIL'}] ${label}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

function tally(results) {
  return results.reduce((m, r) => { m[r.status] = (m[r.status] || 0) + 1; return m; }, {});
}

async function testApprovalRace(hod, coord, registrar) {
  console.log('\nTest A — 8 simultaneous Registrar approvals on one requisition');
  const created = await call('POST', '/api/requests', {
    justification: 'Concurrency demo requisition',
    items: [{ item_name: 'Network Switch', specification: '24-port managed', quantity: 1, location: 'Lab 4', purpose: 'Demo' }]
  }, hod);
  const id = created.body.request_id;
  await call('POST', `/api/approvals/${id}/decision`, { decision: 'APPROVED', remarks: 'ok', estimated_cost: 30000 }, coord);

  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      call('POST', `/api/approvals/${id}/decision`, { decision: 'APPROVED', remarks: `parallel #${i + 1}` }, registrar))
  );
  const counts = tally(results);
  console.log('   Response codes:', counts);
  expect('exactly one approval succeeded', (counts[200] || 0) === 1);
  expect('the other 7 were refused cleanly (no 500s)', !counts[500] && (counts[409] || 0) + (counts[403] || 0) === 7);

  const signed = await query(
    `SELECT COUNT(*)::int AS n FROM approvals WHERE request_id = $1 AND approver_role = 'REGISTRAR' AND decision = 'APPROVED';`, [id]);
  expect('Registrar step signed exactly once in DB', signed.rows[0].n === 1);
  const st = await query('SELECT status FROM purchase_requests WHERE request_id = $1', [id]);
  expect('requisition is APPROVED (Tier 1)', st.rows[0].status === 'APPROVED', st.rows[0].status);
}

const FULL_ASSET = {
  location: 'C-Lab 2',
  condition: 'GOOD',
  unit_cost: 45000,
  vendor_name: 'Concurrency Demo Vendor',
  register_sl_no: 902,
  bill_no: 'DEMO/2026/001',
  bill_date: '2026-01-10',
  specifications: {
    processor: 'Intel Core i5', generation: '12th Gen', ram: '8GB DDR4', hdd: '512GB SSD',
    monitor: '21.5" LED', os: 'Windows 11 Pro', licensed: true, antivirus: true
  }
};

async function testDisposeRace(coord) {
  console.log('\nTest B — 10 simultaneous "Dispose" calls on the same machine');
  const created = await call('POST', '/api/assets', { ...FULL_ASSET, name: 'Concurrency Demo PC', quantity: 1 }, coord);
  const id = created.body.asset.asset_id;

  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) => call('DELETE', `/api/assets/${id}`, { reason: `parallel #${i + 1}` }, coord))
  );
  const counts = tally(results);
  console.log('   Response codes:', counts);
  expect('exactly 1 disposal succeeded', (counts[200] || 0) === 1);
  expect('9 refused with 409 Already disposed', (counts[409] || 0) === 9);

  const l = await query(`SELECT COUNT(*)::int AS n FROM stock_transactions WHERE asset_id = $1 AND txn_type = 'DISPOSAL';`, [id]);
  expect('ledger has exactly 1 DISPOSAL row', l.rows[0].n === 1, `rows=${l.rows[0].n}`);
}

async function testCodeRace(coord) {
  console.log('\nTest C — 4 simultaneous "Add 3 PCs" in the same lab (auto-generated codes)');
  const results = await Promise.all(
    Array.from({ length: 4 }, (_, i) => call('POST', '/api/assets', { ...FULL_ASSET, name: `Concurrency Demo Batch ${i + 1}`, quantity: 3 }, coord))
  );
  const counts = tally(results);
  const units = results.filter(r => r.status === 201).flatMap(r => r.body.assets);
  const codes = units.map(u => u.asset_code);
  console.log('   Response codes:', counts, ' codes:', codes.join(', '));
  expect('all 4 batches created', (counts[201] || 0) === 4);
  expect('12 units created', units.length === 12);
  expect('all 12 codes are unique', new Set(codes).size === 12);

  for (const u of units) {
    await call('DELETE', `/api/assets/${u.asset_id}`, { reason: 'Concurrency demo cleanup' }, coord);
  }
}

async function main() {
  console.log('=== ENGINE 3 — CONCURRENCY CONTROL DEMONSTRATION ===');
  const [hod, coord, registrar] = await Promise.all([
    login('hod.cs@kletech.ac.in'), login('coordinator@kletech.ac.in'), login('registrar@kletech.ac.in')
  ]);

  await testApprovalRace(hod, coord, registrar);
  await testDisposeRace(coord);
  await testCodeRace(coord);

  console.log(failures === 0
    ? '\n=== ALL CONCURRENCY TESTS PASSED — locks kept the data consistent ==='
    : `\n=== ${failures} CONCURRENCY CHECK(S) FAILED ===`);
  await pool.end();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error('\n[ERROR] TEST CRASHED:', err);
  await pool.end();
  process.exit(1);
});
