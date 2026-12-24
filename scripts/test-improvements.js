/**
 * scripts/test-improvements.js
 *
 * Regression tests for the Sprint-3 bug fixes and new features.
 * Requires the server running on http://localhost:3000 with seeded accounts.
 *
 *   node scripts/test-improvements.js
 */

const BASE = process.env.TEST_BASE_URL || 'http://localhost:3000';
let passed = 0;
let failed = 0;

async function call(method, path, body, cookie) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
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

function check(name, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  [PASS] ${name}`);
  } else {
    failed++;
    console.log(`  [FAIL] ${name} ${detail}`);
  }
}

const sampleItems = [{
  item_name: 'Desktop Computer',
  specification: 'Intel Core i5 14th Gen, 16GB RAM, 512GB SSD',
  quantity: 4,
  location: 'Lab 1',
  purpose: "Replacement for students' practicals",
  isr_no_and_date: 'ISR #296 / 25-08-2021'
}];

// Every field is mandatory when adding units
function fullAsset(extra = {}) {
  return {
    name: 'Test PC', location: 'Lab 3', condition: 'GOOD', quantity: 1,
    unit_cost: 42000, vendor_name: 'Test Vendor Pvt Ltd', register_sl_no: 901, bill_no: 'TEST/2026/01', bill_date: '2026-03-01',
    specifications: {
      processor: 'Intel Core i5', generation: '12th Gen', ram: '8GB DDR4', hdd: '512GB SSD',
      monitor: '21.5" LED', os: 'Windows 11 Pro', licensed: true, antivirus: true
    },
    ...extra
  };
}

async function newRequest(hod, extra = {}) {
  const r = await call('POST', '/api/requests', {
    justification: "Lab 1 machines are 5+ years old; HOD's request for replacement.",
    budget_details: { expenditure_head: 'CSE Lab Modernisation' },
    items: sampleItems,
    ...extra
  }, hod);
  if (r.status !== 201) throw new Error('Could not create request: ' + JSON.stringify(r.body));
  return r.body;
}

async function run() {
  const hod = await login('hod.cs@kletech.ac.in');
  const coord = await login('coordinator@kletech.ac.in');
  const reg = await login('registrar@kletech.ac.in');
  const vc = await login('vc@kletech.ac.in');

  console.log('\n[Bug 1] Coordinator cannot route a high-value request to a lower tier');
  {
    const r = await newRequest(hod);
    const res = await call('POST', `/api/approvals/${r.request_id}/decision`,
      { decision: 'APPROVED', remarks: 'ok', estimated_cost: 500000, tier: 'TIER_1' }, coord);
    check('₹5,00,000 as TIER_1 is refused with 400', res.status === 400, JSON.stringify(res.body));
    const esc = await call('POST', `/api/approvals/${r.request_id}/decision`,
      { decision: 'APPROVED', remarks: 'Sensitive purchase', estimated_cost: 40000, tier: 'TIER_2' }, coord);
    check('Escalating ₹40,000 to TIER_2 is allowed', esc.status === 200 && esc.body.approval_tier === 'TIER_2', JSON.stringify(esc.body));
    const detail = await call('GET', `/api/requests/${r.request_id}`, null, hod);
    const roles = detail.body.approvals.filter(a => a.decision === 'PENDING').map(a => a.approver_role);
    check('Escalated route is Registrar → VC', JSON.stringify(roles) === '["REGISTRAR","VC"]', JSON.stringify(roles));
    check('Stored tier shown on request', detail.body.request.approval_tier === 'TIER_2');
  }

  console.log('\n[Bug 1b] Decimal boundary: ₹50,000.50 is Tier 2');
  {
    const r = await newRequest(hod);
    const res = await call('POST', `/api/approvals/${r.request_id}/decision`,
      { decision: 'APPROVED', remarks: 'ok', estimated_cost: 50000.50 }, coord);
    check('Auto tier for ₹50,000.50 is TIER_2', res.body.approval_tier === 'TIER_2', JSON.stringify(res.body));
  }

  console.log('\n[Bug 2] Coordinator cannot approve with blank / ₹0 cost');
  {
    const r = await newRequest(hod);
    const a = await call('POST', `/api/approvals/${r.request_id}/decision`, { decision: 'APPROVED', remarks: 'ok' }, coord);
    check('Missing cost → 400', a.status === 400);
    const b = await call('POST', `/api/approvals/${r.request_id}/decision`, { decision: 'APPROVED', remarks: 'ok', estimated_cost: 0 }, coord);
    check('₹0 cost → 400', b.status === 400);
    const c = await call('POST', `/api/approvals/${r.request_id}/decision`, { decision: 'APPROVED', remarks: 'ok', estimated_cost: 'abc' }, coord);
    check('Non-numeric cost → 400', c.status === 400);
  }

  console.log('\n[Bug 6] Reference number is stored and unique');
  {
    const a = await newRequest(hod);
    const b = await newRequest(hod);
    check('ref_no returned on create', /^KLE-TECH\/INFOCELL\/REQ\/\d{4}\/\d{3,}$/.test(a.ref_no), a.ref_no);
    check('Two requests get different refs', a.ref_no !== b.ref_no);
    const d = await call('GET', `/api/requests/${a.request_id}`, null, hod);
    check('ref_no persisted in DB', d.body.request.ref_no === a.ref_no);
  }

  console.log('\n[Bug 8] Non-numeric ids return 400, not 500');
  {
    const a = await call('GET', '/api/requests/abc', null, hod);
    check('/api/requests/abc → 400', a.status === 400);
    const b = await call('POST', '/api/approvals/abc/decision', { decision: 'APPROVED' }, coord);
    check('/api/approvals/abc/decision → 400', b.status === 400);
  }

  console.log('\n[Feature] Priority (Urgent first in inbox)');
  {
    const normal = await newRequest(hod);
    const urgent = await newRequest(hod, { priority: 'URGENT' });
    const inbox = await call('GET', '/api/approvals/pending', null, coord);
    const ids = inbox.body.approvals.map(a => a.request_id);
    check('Urgent request listed before older normal one', ids.indexOf(urgent.request_id) < ids.indexOf(normal.request_id));
    check('days_waiting field present', inbox.body.approvals.every(a => Number.isInteger(a.days_waiting)));
    const bad = await call('POST', '/api/requests', { justification: 'x', items: sampleItems, priority: 'SUPER' }, hod);
    check('Invalid priority → 400', bad.status === 400);
  }

  console.log('\n[Feature] Return for clarification → HOD revises → resubmits');
  {
    const r = await newRequest(hod);
    const noRemarks = await call('POST', `/api/approvals/${r.request_id}/decision`, { decision: 'RETURNED' }, coord);
    check('Return without remarks → 400', noRemarks.status === 400);
    const ret = await call('POST', `/api/approvals/${r.request_id}/decision`,
      { decision: 'RETURNED', remarks: 'Please specify monitor size and OS licence.' }, coord);
    check('Coordinator returns → status RETURNED', ret.body.request_status === 'RETURNED', JSON.stringify(ret.body));

    const inbox = await call('GET', '/api/approvals/pending', null, coord);
    check('Returned request no longer in Coordinator inbox', !inbox.body.approvals.some(a => a.request_id === r.request_id));

    const revised = await call('PUT', `/api/requests/${r.request_id}/resubmit`, {
      justification: 'Revised: added monitor and licence details.',
      items: [{ ...sampleItems[0], specification: sampleItems[0].specification + ', 21.5" monitor, Windows 11 Pro' }]
    }, hod);
    check('HOD resubmits → 200', revised.status === 200, JSON.stringify(revised.body));

    const again = await call('PUT', `/api/requests/${r.request_id}/resubmit`, { justification: 'x', items: sampleItems }, hod);
    check('Cannot resubmit twice (409)', again.status === 409);

    const inbox2 = await call('GET', '/api/approvals/pending', null, coord);
    check('Back in Coordinator inbox', inbox2.body.approvals.some(a => a.request_id === r.request_id));

    const appr = await call('POST', `/api/approvals/${r.request_id}/decision`,
      { decision: 'APPROVED', remarks: 'Verified', estimated_cost: 180000 }, coord);
    check('Coordinator approves revised request', appr.status === 200 && appr.body.approval_tier === 'TIER_2');
    await call('POST', `/api/approvals/${r.request_id}/decision`, { decision: 'APPROVED', remarks: 'ok' }, reg);
    const fin = await call('POST', `/api/approvals/${r.request_id}/decision`, { decision: 'APPROVED', remarks: 'ok' }, vc);
    check('Revised request reaches APPROVED', fin.body.request_status === 'APPROVED', JSON.stringify(fin.body));

    const d = await call('GET', `/api/requests/${r.request_id}`, null, hod);
    const trail = d.body.approvals.map(a => `${a.approver_role}:${a.decision}`).join(' > ');
    check('Full trail kept (incl. RETURNED step)', trail.includes('COORDINATOR:RETURNED') && trail.endsWith('VC:APPROVED'), trail);
    check('Item specification updated', d.body.items[0].specification.includes('Windows 11 Pro'));
  }

  console.log('\n[Bug 3/4/5] Inventory: ledger, edits preserve data, safe codes, dispose');
  {
    const list = await call('GET', '/api/assets?lab=Lab%201&limit=1', null, hod);
    const asset = list.body.assets[0];
    check('Lab 1 asset has bill_date as YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(asset.bill_date || ''), asset.bill_date);
    check('Lab 1 asset age ≥ 5 years', asset.age_years >= 5, String(asset.age_years));

    // Edit with the payload the UI sends (no make/model/ddr keys)
    const before = asset.specifications;
    const edit = await call('PUT', `/api/assets/${asset.asset_id}`, {
      name: asset.name, location: asset.location, condition: asset.condition,
      unit_cost: asset.unit_cost, vendor_name: asset.vendor_name, register_sl_no: asset.register_sl_no,
      bill_no: asset.bill_no, bill_date: asset.bill_date,
      specifications: { ram: '16GB', processor: before.processor, remarks: before.remarks }
    }, coord);
    check('Edit succeeds', edit.status === 200, JSON.stringify(edit.body));
    check('Edit keeps bill date', edit.body.asset.bill_date === asset.bill_date, `${edit.body.asset.bill_date} vs ${asset.bill_date}`);
    check('Edit keeps imported make/model/ddr', edit.body.asset.specifications.make === before.make && edit.body.asset.specifications.ddr === before.ddr);

    const hist = await call('GET', `/api/assets/${asset.asset_id}/history`, null, hod);
    const types = hist.body.history.map(h => h.txn_type);
    check('History has opening ADDITION', types.includes('ADDITION'), JSON.stringify(types));
    check('History records the edit as UPDATE', types[0] === 'UPDATE' && JSON.stringify(hist.body.history[0].details).includes('ram'));

    // restore RAM so the demo data stays as imported
    await call('PUT', `/api/assets/${asset.asset_id}`, { name: asset.name, specifications: { ram: before.ram } }, coord);

    // Asset code clash after disposal (bug 5)
    const a1 = await call('POST', '/api/assets', fullAsset({ name: 'Test PC A' }), coord);
    const a2 = await call('POST', '/api/assets', fullAsset({ name: 'Test PC B' }), coord);
    await call('DELETE', `/api/assets/${a1.body.asset.asset_id}`, { reason: 'Test cleanup' }, coord);
    const a3 = await call('POST', '/api/assets', fullAsset({ name: 'Test PC C' }), coord);
    check('New code after a disposal does not clash', a3.status === 201, JSON.stringify(a3.body));
    check('Codes are unique', new Set([a1.body.asset.asset_code, a2.body.asset.asset_code, a3.body.asset.asset_code]).size === 3);

    const dupe = await call('POST', '/api/assets', fullAsset({ name: 'Dupe', asset_code: a2.body.asset.asset_code }), coord);
    check('Duplicate manual code → 409 (not 500)', dupe.status === 409);

    // Lab filter finds UI-added Lab 3 machines (old pattern was '%Lab-3%')
    const lab3 = await call('GET', `/api/assets?lab=Lab%203&search=${encodeURIComponent(a2.body.asset.asset_code)}`, null, hod);
    check('UI-added "Lab 3" PC appears under Lab 3 filter', lab3.body.total === 1);

    // Dispose keeps the record
    const disp = await call('GET', `/api/assets?condition=DISPOSED&search=${encodeURIComponent(a1.body.asset.asset_code)}`, null, hod);
    check('Disposed unit still exists (DISPOSED filter)', disp.body.total === 1);
    const h1 = await call('GET', `/api/assets/${a1.body.asset.asset_id}/history`, null, hod);
    check('Disposal recorded in ledger', h1.body.history[0].txn_type === 'DISPOSAL');
    const again = await call('DELETE', `/api/assets/${a1.body.asset.asset_id}`, {}, coord);
    check('Disposing twice → 409', again.status === 409);

    // Quantity is no longer adjustable: one code = one unit
    const qtyEndpoint = await call('PATCH', `/api/assets/${a2.body.asset.asset_id}/quantity`, { change: -5 }, coord);
    check('Quantity +/- endpoint removed (404)', qtyEndpoint.status === 404);

    // Validation
    const badCond = await call('POST', '/api/assets', fullAsset({ condition: 'BROKEN' }), coord);
    check('Invalid condition → 400', badCond.status === 400);
    const future = await call('POST', '/api/assets', fullAsset({ bill_date: '2999-01-01' }), coord);
    check('Future bill date → 400', future.status === 400);

    // Item 11: every field is mandatory when adding
    const missing = [
      ['vendor_name', { vendor_name: '' }],
      ['register_sl_no (ISR)', { register_sl_no: '' }],
      ['bill_no', { bill_no: '' }],
      ['bill_date', { bill_date: '' }],
      ['unit_cost', { unit_cost: '' }],
      ['processor', { specifications: { ...fullAsset().specifications, processor: '' } }],
      ['monitor', { specifications: { ...fullAsset().specifications, monitor: undefined } }],
      ['licensed', { specifications: { ...fullAsset().specifications, licensed: undefined } }]
    ];
    for (const [field, override] of missing) {
      const r = await call('POST', '/api/assets', fullAsset(override), coord);
      check(`Add without ${field} → 400`, r.status === 400, JSON.stringify(r.body));
    }

    // Items 13 / 14 / 15: quantity 3 → 3 rows, 3 codes, total +3
    const before3 = (await call('GET', '/api/assets/summary', null, hod)).body.summary.total_pcs;
    const batch = await call('POST', '/api/assets', fullAsset({ name: 'Batch PC', location: 'Lab 4', quantity: 3 }), coord);
    check('Adding 3 units → 201 with 3 assets', batch.status === 201 && batch.body.assets.length === 3, JSON.stringify(batch.body).slice(0, 200));
    const codes = batch.body.assets.map(x => x.asset_code);
    check('3 different asset codes', new Set(codes).size === 3, codes.join(','));
    check('Each unit has quantity 1', batch.body.assets.every(x => x.quantity === 1));
    const after3 = (await call('GET', '/api/assets/summary', null, hod)).body.summary.total_pcs;
    check('Total PCs increased by 3 (not 1)', after3 === before3 + 3, `${before3} → ${after3}`);
    const codeMulti = await call('POST', '/api/assets', fullAsset({ quantity: 2, asset_code: 'X-CUSTOM-1' }), coord);
    check('Custom code with 2 units → 400', codeMulti.status === 400);

    // Items 9 / 10: inventory activity log
    const act = await call('GET', '/api/assets/activity?limit=50', null, hod);
    check('Activity log readable (200)', act.status === 200 && Array.isArray(act.body.activity));
    check('Activity shows the new batch additions with who did it',
      codes.every(c => act.body.activity.some(x => x.asset_code === c && x.txn_type === 'ADDITION' && x.done_by_role === 'COORDINATOR')));
    check('Activity hides 286 import rows by default', !act.body.activity.some(x => (x.details || {}).source));
    const actImp = await call('GET', '/api/assets/activity?include_import=true&type=ADDITION&limit=1', null, hod);
    check('include_import=true shows them', actImp.body.total >= 286 + 3, String(actImp.body.total));
    const actEdit = await call('GET', `/api/assets/activity?type=UPDATE&search=${encodeURIComponent(asset.asset_code)}`, null, hod);
    check('Activity search finds the RAM edit', actEdit.body.total >= 1);

    for (const u of batch.body.assets) await call('DELETE', `/api/assets/${u.asset_id}`, { reason: 'Test cleanup' }, coord);

    // clean up test units
    await call('DELETE', `/api/assets/${a2.body.asset.asset_id}`, { reason: 'Test cleanup' }, coord);
    await call('DELETE', `/api/assets/${a3.body.asset.asset_id}`, { reason: 'Test cleanup' }, coord);
  }

  console.log('\n[Feature] Summary, age filter, CSV export, analytics');
  {
    const s = await call('GET', '/api/assets/summary', null, hod);
    check('Active PCs = 286 (disposed test units excluded)', s.body.summary.total_pcs === 286, JSON.stringify(s.body.summary));
    check('due_replacement reported', s.body.summary.due_replacement > 0, JSON.stringify(s.body.summary));
    const old = await call('GET', '/api/assets?age=old&limit=1', null, hod);
    check('age=old filter matches summary', old.body.total === s.body.summary.due_replacement);

    const csv = await fetch(BASE + '/api/assets/export.csv?lab=Lab%204', { headers: { Cookie: hod } });
    const text = await csv.text();
    check('CSV content-type', (csv.headers.get('content-type') || '').includes('text/csv'));
    check('CSV has header + 43 Lab 4 rows', text.trim().split(/\r\n/).length === 44, String(text.trim().split(/\r\n/).length));

    const an = await call('GET', '/api/dashboard/analytics', null, coord);
    check('Analytics has 8 labs', an.body.labHealth.length === 8, JSON.stringify(an.body.labHealth.map(l => l.lab_group)));
    check('Analytics has status breakdown', Array.isArray(an.body.requestsByStatus) && an.body.requestsByStatus.length > 0);
  }

  console.log('\n[Items 16-18] Final approver sees "final", not "forward" — every tier');
  {
    const pc = await login('pc@kletech.ac.in');
    const cases = [
      ['TIER_1', 30000, [reg]],
      ['TIER_2', 150000, [reg, vc]],
      ['TIER_3', 450000, [reg, vc, pc]]
    ];
    const names = new Map([[reg, 'Registrar'], [vc, 'VC'], [pc, 'PC']]);
    for (const [tier, cost, chain] of cases) {
      const r = await newRequest(hod);
      const c = await call('POST', `/api/approvals/${r.request_id}/decision`, { decision: 'APPROVED', remarks: 'ok', estimated_cost: cost }, coord);
      check(`${tier}: Coordinator step is not final`, c.body.request_status === 'UNDER_APPROVAL' && /forwarded/i.test(c.body.message));
      for (let i = 0; i < chain.length; i++) {
        const who = chain[i];
        const isLast = i === chain.length - 1;
        const inbox = await call('GET', '/api/approvals/pending', null, who);
        const row = inbox.body.approvals.find(x => x.request_id === r.request_id);
        check(`${tier}: ${names.get(who)} is_final_step = ${isLast}`, row && row.is_final_step === isLast, JSON.stringify(row && row.is_final_step));
        const d = await call('POST', `/api/approvals/${r.request_id}/decision`, { decision: 'APPROVED', remarks: 'ok' }, who);
        if (isLast) {
          check(`${tier}: last approval message says final`, d.body.request_status === 'APPROVED' && /final approval/i.test(d.body.message), d.body.message);
        }
      }
    }
  }

  console.log('\n[Items 2 / 19] Dashboard: latest 3 and latest-decision highlight');
  {
    const st = await call('GET', '/api/dashboard/stats', null, hod);
    check('Recent requests limited to 3', st.body.recentRequests.length === 3, String(st.body.recentRequests.length));
    check('Latest (just approved) is highlighted', st.body.latestDecision && st.body.latestDecision.status === 'APPROVED' && st.body.latestDecision.approver_role === 'PC',
      JSON.stringify(st.body.latestDecision));
    await newRequest(hod);
    const st2 = await call('GET', '/api/dashboard/stats', null, hod);
    check('No highlight while the latest request is pending', st2.body.latestDecision === null);
    const rj = await newRequest(hod);
    await call('POST', `/api/approvals/${rj.request_id}/decision`, { decision: 'REJECTED', remarks: 'Not in budget' }, coord);
    const st3 = await call('GET', '/api/dashboard/stats', null, hod);
    check('Rejected latest is highlighted with grounds', st3.body.latestDecision && st3.body.latestDecision.status === 'REJECTED' && st3.body.latestDecision.remarks === 'Not in budget');
  }

  console.log('\n[RBAC] unchanged rules');
  {
    const r = await call('POST', '/api/assets', { name: 'Nope' }, hod);
    check('HOD still cannot add assets (403)', r.status === 403);
    const d = await call('POST', '/api/approvals/1/decision', { decision: 'APPROVED' }, hod);
    check('HOD cannot record approval decisions (403)', d.status === 403);
    const rs = await call('PUT', '/api/requests/1/resubmit', { justification: 'x', items: sampleItems }, coord);
    check('Only HOD can resubmit (403)', rs.status === 403);
  }

  console.log(`\n${failed === 0 ? '=== ALL IMPROVEMENT TESTS PASSED' : '=== SOME TESTS FAILED'} (${passed} passed, ${failed} failed) ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch(err => {
  console.error('\n[ERROR] TEST CRASHED:', err);
  process.exit(1);
});
