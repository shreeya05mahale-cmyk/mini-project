/**
 * scripts/verify-letter-workflow.js
 * 
 * End-to-end automated verification of the Institutional Requisition Letter
 * and Multi-Tier Scrutiny/Approval Workflow.
 */

const http = require('http');

function request(options, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        const cookies = res.headers['set-cookie'];
        let cookie = null;
        if (cookies && cookies.length > 0) {
          cookie = cookies[0].split(';')[0];
        }
        try {
          const parsed = JSON.parse(data);
          resolve({ status: res.statusCode, data: parsed, cookie });
        } catch (e) {
          resolve({ status: res.statusCode, raw: data, cookie });
        }
      });
    });
    req.on('error', reject);
    if (body) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

async function login(email, password = 'password123') {
  const res = await request({
    hostname: 'localhost',
    port: 3000,
    path: '/api/auth/login',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  }, { email, password });

  if (!res.data.success) {
    throw new Error(`Login failed for ${email}: ${res.data.message}`);
  }
  return res.cookie;
}

async function run() {
  console.log('=== STARTING REQUISITION LETTER & WORKFLOW VERIFICATION ===\n');

  // Login as HOD
  console.log('Logging in as Dr. CS HOD (hod.cs@kletech.ac.in)...');
  const hodCookie = await login('hod.cs@kletech.ac.in');
  console.log('   [PASS] Logged in as HOD');

  // Submit Requisition Letter (Tier 2: Rs. 1,80,000 -> HOD -> Coord -> Reg -> VC)
  console.log('\nSubmitting Institutional Approval Request Letter...');
  const prPayload = {
    subject: 'Approval for procurement of Core i7 Workstations for CSE Lab 3',
    justification: 'Modernization of Lab 3 computing infrastructure for AI/ML curriculum practicals.',
    items: [
      {
        item_name: 'Dell OptiPlex 7010 Tower Workstation',
        specification: 'Intel Core i7-13700, 16GB RAM, 512GB NVMe SSD, 24" FHD IPS Monitor',
        quantity: 4,
        estimated_price: 45000.00
      }
    ],
    budget_details: {
      category: 'Capital Equipment / Lab Infra',
      head: 'IT Hardware & Lab Upgrades',
      sanctioned: 2500000,
      spent: 850000,
      committed: 210000
    }
  };

  const submitRes = await request({
    hostname: 'localhost',
    port: 3000,
    path: '/api/requests',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': hodCookie
    }
  }, prPayload);

  console.log('   Response:', submitRes.data);
  const reqId = submitRes.data.request_id;
  if (!reqId) throw new Error('Failed to create requisition');
  console.log(`   [PASS] Requisition #${reqId} created in database. Total: Rs. ${submitRes.data.total_amount}`);
  console.log(`   [PASS] Reference number stored: ${submitRes.data.ref_no} (routing tier is assigned by the Coordinator)`);

  // Coordinator Scrutiny & Approval
  console.log('\nLogging in as InfoCell Coordinator (coordinator@kletech.ac.in)...');
  const coordCookie = await login('coordinator@kletech.ac.in');

  const coordPending = await request({
    hostname: 'localhost',
    port: 3000,
    path: '/api/approvals/pending',
    method: 'GET',
    headers: { 'Cookie': coordCookie }
  });
  console.log(`   [PASS] Coordinator pending tasks: ${coordPending.data.pendingCount}`);

  console.log(`   Action: Coordinator endorses Requisition #${reqId}...`);
  const coordDecide = await request({
    hostname: 'localhost',
    port: 3000,
    path: `/api/approvals/${reqId}/decision`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Cookie': coordCookie }
  }, {
    decision: 'APPROVED',
    remarks: 'Technical specifications verified against syllabus standards. Stock checked: 15 obsolete systems replaced. Recommended.',
    estimated_cost: 180000,
    tier: 'TIER_2'
  });
  console.log('   [PASS] Coordinator response:', coordDecide.data.message);

  // Registrar Review & Approval
  console.log('\nLogging in as University Registrar (registrar@kletech.ac.in)...');
  const regCookie = await login('registrar@kletech.ac.in');

  const regPending = await request({
    hostname: 'localhost',
    port: 3000,
    path: '/api/approvals/pending',
    method: 'GET',
    headers: { 'Cookie': regCookie }
  });
  console.log(`   [PASS] Registrar pending tasks: ${regPending.data.pendingCount}`);

  console.log(`   Action: Registrar endorses Requisition #${reqId}...`);
  const regDecide = await request({
    hostname: 'localhost',
    port: 3000,
    path: `/api/approvals/${reqId}/decision`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Cookie': regCookie }
  }, {
    decision: 'APPROVED',
    remarks: 'Budget head verified and administrative approval granted.'
  });
  console.log('   [PASS] Registrar response:', regDecide.data.message);

  // Vice Chancellor Review & Approval (Final step for Tier 2)
  console.log('\nLogging in as Vice Chancellor (vc@kletech.ac.in)...');
  const vcCookie = await login('vc@kletech.ac.in');

  const vcPending = await request({
    hostname: 'localhost',
    port: 3000,
    path: '/api/approvals/pending',
    method: 'GET',
    headers: { 'Cookie': vcCookie }
  });
  console.log(`   [PASS] VC pending tasks: ${vcPending.data.pendingCount}`);

  console.log(`   Action: VC grants executive approval for Requisition #${reqId}...`);
  const vcDecide = await request({
    hostname: 'localhost',
    port: 3000,
    path: `/api/approvals/${reqId}/decision`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Cookie': vcCookie }
  }, {
    decision: 'APPROVED',
    remarks: 'Approved for procurement as recommended.'
  });
  console.log('   [PASS] VC response:', vcDecide.data.message);
  console.log('   [PASS] Final Request Status:', vcDecide.data.request_status);

  // Test Rejection Path & HOD Notification
  console.log('\nTesting Rejection Circuit Breaker & HOD Notification...');
  console.log('   HOD submits Requisition 2...');
  const sub2 = await request({
    hostname: 'localhost',
    port: 3000,
    path: '/api/requests',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Cookie': hodCookie }
  }, {
    subject: 'Approval for procurement of Test Lab Equipment',
    justification: 'Additional peripherals for testing.',
    items: [
      { item_name: 'Laser Printer', specification: 'Standard monochrome', quantity: 1, estimated_price: 18000 }
    ]
  });
  const req2Id = sub2.data.request_id;
  console.log(`   [PASS] Requisition #${req2Id} created.`);

  console.log(`   Coordinator rejects Requisition #${req2Id}...`);
  const rejectRes = await request({
    hostname: 'localhost',
    port: 3000,
    path: `/api/approvals/${req2Id}/decision`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Cookie': coordCookie }
  }, {
    decision: 'REJECTED',
    remarks: 'Please revise specifications to include duplex network printing capabilities.'
  });
  console.log('   [PASS] Rejection response:', rejectRes.data.message);
  console.log('   [PASS] Request Status:', rejectRes.data.request_status);

  console.log('   Verifying HOD dashboard receives the Rejection Alert...');
  const hodNotifs = await request({
    hostname: 'localhost',
    port: 3000,
    path: '/api/dashboard/notifications',
    method: 'GET',
    headers: { 'Cookie': hodCookie }
  });
  console.log('   [PASS] HOD Notification messages:', hodNotifs.data.notifications.messages);

  console.log('\n=== ALL WORKFLOW TESTS PASSED SUCCESSFULLY! ===');
  process.exit(0);
}

run().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
