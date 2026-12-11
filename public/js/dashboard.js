/**
 * Dashboard Logic (Engine 4)
 * 
 * Loads real-time metrics and recent purchase request activity.
 */

document.addEventListener('DOMContentLoaded', async () => {
  try {
    // 1. Load user profile
    const authData = await API.getCurrentUser();
    const user = authData.user;

    // Header greeting with official role title
    const roleTitleMap = {
      'HOD': 'HOD',
      'COORDINATOR': 'Coordinator',
      'REGISTRAR': 'Registrar',
      'VC': 'Vice Chancellor',
      'PC': 'Pro Chancellor',
      'ADMIN': 'Administrator'
    };
    const displayRole = roleTitleMap[user.role] || user.role;
    document.getElementById('welcome-heading').textContent = `Welcome back, ${displayRole}`;

    // For HOD: HOD only originates requests, so hide pending approvals and show department card
    if (user.role === 'HOD') {
      const pendingCard = document.getElementById('stat-card-pending');
      if (pendingCard) pendingCard.style.display = 'none';
      const deptCard = document.getElementById('stat-card-dept');
      if (deptCard) deptCard.style.display = 'block';
    }

    // 2. Load Live Dashboard Stats & Recent Activity
    await loadStats();

    // 3. Charts
    await loadAnalytics();

  } catch (err) {
    console.error('[Dashboard Error]', err);
  }
});

/**
 * Loads operational stats and recent requests
 */
async function loadStats() {
  try {
    const data = await API.get('/api/dashboard/stats');
    const stats = data.stats;

    // Set stat cards
    document.getElementById('stat-my-approvals').textContent = stats.myPendingApprovals || 0;
    if (document.getElementById('stat-total-assets')) {
      document.getElementById('stat-total-assets').textContent = stats.totalAssets || 286;
    }
    if (document.getElementById('stat-assets-desc')) {
      document.getElementById('stat-assets-desc').textContent = `${stats.totalUnits || 286} physical units in CSE labs`;
    }

    renderLatestDecision(data.latestDecision);

    // Render Recent Activity Table
    const tbody = document.getElementById('recent-requests-tbody');
    if (!data.recentRequests || data.recentRequests.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="6" style="text-align: center; color: var(--text-subtle); padding: 32px;">
            No purchase requests initiated yet.
          </td>
        </tr>
      `;
      return;
    }

    tbody.innerHTML = data.recentRequests.map(r => {
      const statusBadge = getStatusBadge(r.status);
      const amountVal = parseFloat(r.total_amount);
      const formattedAmount = (isNaN(amountVal) || amountVal <= 0)
        ? `<span style="color: var(--text-subtle); font-style: italic; font-size: 12px;">Pending Scrutiny</span>`
        : `₹${amountVal.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

      return `
        <tr>
          <td style="white-space: nowrap;"><strong style="color: var(--brand-primary); font-family: monospace; font-size: 11px;">${escapeHtml(r.ref_no || '#REQ-' + String(r.request_id).padStart(3, '0'))}</strong>${r.priority === 'URGENT' ? ' <span class="priority-urgent">Urgent</span>' : ''}</td>
          <td>${escapeHtml(r.dept_name)}</td>
          <td>${formattedAmount}</td>
          <td style="color: var(--text-subtle); font-size: 12px;">${escapeHtml(r.formatted_date)}</td>
          <td>${statusBadge}</td>
          <td style="text-align: right;">
            <a href="/request-detail.html?id=${r.request_id}" class="btn btn-secondary btn-sm" style="padding: 4px 10px; font-size: 11px; white-space: nowrap;">
              View Details &rarr;
            </a>
          </td>
        </tr>
      `;
    }).join('');

  } catch (err) {
    console.error('Failed to load stats:', err);
  }
}

/**
 * Highlight box for the newest requisition — shown only once it has been
 * APPROVED or REJECTED (never while it is still pending).
 */
function renderLatestDecision(d) {
  const box = document.getElementById('latest-decision-box');
  if (!box) return;
  if (!d) { box.style.display = 'none'; return; }

  const approved = d.status === 'APPROVED';
  const roleNames = { REGISTRAR: 'Registrar', VC: 'Vice Chancellor', PC: 'Pro Chancellor', COORDINATOR: 'InfoCell Coordinator' };
  const by = `${escapeHtml(d.approver_name || '')}${d.approver_role ? ` (${roleNames[d.approver_role] || escapeHtml(d.approver_role)})` : ''}`;
  const amt = parseFloat(d.total_amount);
  const amount = amt > 0 ? ` • ₹${amt.toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '';
  const tier = d.approval_tier ? ` • ${escapeHtml(d.approval_tier.replace('_', ' '))}` : '';

  box.className = `latest-decision ${approved ? 'is-approved' : 'is-rejected'}`;
  box.innerHTML = `
    <div class="latest-decision-icon">${approved ? '✓' : '✕'}</div>
    <div class="latest-decision-body">
      <div class="latest-decision-title">Latest requisition ${approved ? 'approved' : 'rejected'}</div>
      <div class="latest-decision-main">
        <strong style="font-family: monospace;">${escapeHtml(d.ref_no || '')}</strong>${amount}${tier}
      </div>
      <div class="latest-decision-meta">
        ${approved ? 'Final approval' : 'Rejected'} by ${by} on ${escapeHtml(d.decided_at || '')}
        ${!approved && d.remarks ? `<br>Grounds: “${escapeHtml(d.remarks)}”` : ''}
      </div>
    </div>
    <a href="/request-detail.html?id=${d.request_id}" class="btn btn-secondary btn-sm latest-decision-btn">View Letter &rarr;</a>
  `;
  box.style.display = 'flex';
}

function getStatusBadge(status) {
  switch (status) {
    case 'UNDER_APPROVAL':
      return `<span class="badge badge-pending">Under Approval</span>`;
    case 'APPROVED':
      return `<span class="badge badge-approved">Approved</span>`;
    case 'ORDERED':
      return `<span class="badge badge-ordered">Approved</span>`;
    case 'COMPLETED':
      return `<span class="badge badge-completed">Approved</span>`;
    case 'REJECTED':
      return `<span class="badge badge-rejected">Rejected</span>`;
    case 'RETURNED':
      return `<span class="badge" style="background:#ede9fe;color:#6d28d9;">Returned</span>`;
    default:
      return `<span class="badge">${escapeHtml(status)}</span>`;
  }
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Renders the Insights charts from /api/dashboard/analytics
 */
async function loadAnalytics() {
  try {
    const data = await API.get('/api/dashboard/analytics');

    // Lab health: stacked working / not working bars
    const labs = data.labHealth || [];
    const maxLab = Math.max(1, ...labs.map(l => l.working + l.not_working));
    document.getElementById('chart-lab-health').innerHTML = labs.map(l => {
      const total = l.working + l.not_working;
      return `
        <div class="hbar-row" title="${l.working} working, ${l.not_working} not working">
          <span class="hbar-label">${escapeHtml(l.lab_group)}</span>
          <div class="hbar-track" style="width: ${Math.max(8, (total / maxLab) * 100)}%;">
            <div class="hbar-seg seg-working" style="width: ${total ? (l.working / total) * 100 : 0}%;"></div>
            <div class="hbar-seg seg-broken" style="width: ${total ? (l.not_working / total) * 100 : 0}%;"></div>
          </div>
          <span class="hbar-value">${total}</span>
        </div>`;
    }).join('') || '<div style="color: var(--text-subtle); font-size: 13px;">No inventory records.</div>';

    // Replacement: share of each lab that is 5+ years old
    const due = labs.filter(l => l.due_replacement > 0);
    const totalDue = (data.assetTotals || {}).due_replacement || 0;
    document.getElementById('chart-replacement').innerHTML = due.length === 0
      ? '<div style="color: #15803d; font-size: 13px; font-weight: 600;">No machines are due for replacement.</div>'
      : `<div style="font-size: 26px; font-weight: 800; color: #c2410c; margin-bottom: 10px;">${totalDue} <span style="font-size: 13px; font-weight: 600; color: var(--text-subtle);">machines</span></div>` +
        due.map(l => {
          const total = l.working + l.not_working;
          const pct = total ? Math.round((l.due_replacement / total) * 100) : 0;
          return `
            <div class="hbar-row" title="${l.due_replacement} of ${total} machines in ${escapeHtml(l.lab_group)}">
              <span class="hbar-label">${escapeHtml(l.lab_group)}</span>
              <div class="hbar-track"><div class="hbar-seg seg-old" style="width: ${pct}%;"></div></div>
              <span class="hbar-value">${l.due_replacement}</span>
            </div>`;
        }).join('');

    // Requests by status
    const statusLabels = { UNDER_APPROVAL: 'Pending', RETURNED: 'Returned', APPROVED: 'Approved', REJECTED: 'Rejected' };
    const statusColors = { UNDER_APPROVAL: '#f59e0b', RETURNED: '#8b5cf6', APPROVED: '#22c55e', REJECTED: '#ef4444' };
    const statuses = data.requestsByStatus || [];
    const maxS = Math.max(1, ...statuses.map(x => x.count));
    document.getElementById('chart-status').innerHTML = statuses.length === 0
      ? '<div style="color: var(--text-subtle); font-size: 13px;">No requisitions yet.</div>'
      : statuses.map(x => `
          <div class="hbar-row">
            <span class="hbar-label">${escapeHtml(statusLabels[x.status] || x.status)}</span>
            <div class="hbar-track"><div class="hbar-seg" style="width: ${(x.count / maxS) * 100}%; background: ${statusColors[x.status] || '#64748b'};"></div></div>
            <span class="hbar-value">${x.count}</span>
          </div>`).join('');

    const t = data.turnaround || {};
    document.getElementById('turnaround-text').textContent = t.decided
      ? `Average time to a final decision: ${t.avg_days} day${t.avg_days === 1 ? '' : 's'} (${t.decided} decided)`
      : 'No requisitions decided yet.';

    // Requests by tier
    const tierLabels = { TIER_1: 'Tier 1', TIER_2: 'Tier 2', TIER_3: 'Tier 3', UNVALUED: 'Unvalued' };
    const tiers = data.requestsByTier || [];
    const maxT = Math.max(1, ...tiers.map(x => x.count));
    document.getElementById('chart-tier').innerHTML = tiers.map(x => `
      <div class="hbar-row" title="Total valuation ₹${Number(x.value).toLocaleString('en-IN')}">
        <span class="hbar-label">${escapeHtml(tierLabels[x.tier] || x.tier)}</span>
        <div class="hbar-track"><div class="hbar-seg seg-primary" style="width: ${(x.count / maxT) * 100}%;"></div></div>
        <span class="hbar-value">${x.count}</span>
      </div>`).join('');
  } catch (err) {
    console.error('Failed to load analytics:', err);
  }
}
