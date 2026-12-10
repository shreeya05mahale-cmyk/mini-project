/**
 * public/js/inventory.js
 *
 * Client-side script for the Inventory & Asset Registry page.
 * Supports lab filtering, full-text specs search, hardware modal,
 * comprehensive unit ingestion, editing, and deletion for Coordinator & Admin.
 */

let currentPage = 1;
const pageSize = 50;
let totalPagesCount = 1;
let selectedLabGroup = ''; // canonical lab_group name from API or '' for all
let currentAssets = [];    // in-memory store for currently rendered page assets
let currentUser = null;
let canEditInventory = false;
const REPLACEMENT_AGE = 5; // years since bill date

document.addEventListener('DOMContentLoaded', async () => {
  try {
    const auth = await API.getCurrentUser();
    currentUser = auth.user;
    canEditInventory = ['COORDINATOR', 'ADMIN'].includes(currentUser.role);
    
    const addBtn = document.getElementById('btn-open-add-asset');
    if (addBtn) {
      addBtn.style.display = canEditInventory ? 'inline-block' : 'none';
    }
  } catch (err) {
    console.error('Failed to get user session:', err);
  }

  setupEventListeners();
  await loadSummary();
  await loadAssets();
});

function setupEventListeners() {
  // Search with debounce
  document.getElementById('search-input').addEventListener('input', debounce(() => {
    currentPage = 1;
    loadAssets();
  }, 300));

  // Dropdown lab selector
  document.getElementById('lab-select').addEventListener('change', (e) => {
    selectedLabGroup = e.target.value;
    updateLabPillUI();
    currentPage = 1;
    loadAssets();
  });

  // Condition filter
  document.getElementById('condition-select').addEventListener('change', () => {
    currentPage = 1;
    loadAssets();
  });

  // Age filter (due for replacement)
  document.getElementById('age-select').addEventListener('change', () => {
    currentPage = 1;
    loadAssets();
  });

  // "Due for replacement" card is a shortcut for the age filter
  const dueCard = document.getElementById('stat-card-due');
  if (dueCard) {
    dueCard.addEventListener('click', () => {
      document.getElementById('age-select').value = 'old';
      currentPage = 1;
      loadAssets();
    });
  }

  // CSV export uses exactly the filters currently on screen
  document.getElementById('btn-export-csv').addEventListener('click', () => {
    window.location.href = `/api/assets/export.csv?${currentFilterParams().toString()}`;
  });

  // Reset button
  document.getElementById('reset-btn').addEventListener('click', () => {
    document.getElementById('search-input').value = '';
    document.getElementById('lab-select').value = '';
    document.getElementById('condition-select').value = '';
    document.getElementById('age-select').value = '';
    selectedLabGroup = '';
    updateLabPillUI();
    currentPage = 1;
    loadAssets();
  });

  // Pagination buttons
  document.getElementById('prev-btn').addEventListener('click', () => {
    if (currentPage > 1) {
      currentPage--;
      loadAssets();
    }
  });

  document.getElementById('next-btn').addEventListener('click', () => {
    if (currentPage < totalPagesCount) {
      currentPage++;
      loadAssets();
    }
  });

  // Details Modal close handlers
  document.getElementById('modal-close-btn').addEventListener('click', closeModal);
  document.getElementById('asset-modal').addEventListener('click', (e) => {
    if (e.target.id === 'asset-modal') closeModal();
  });

  // Add / Edit Asset Modal Handlers
  const addModal = document.getElementById('add-asset-modal');
  const addBtn = document.getElementById('btn-open-add-asset');
  if (addBtn) {
    addBtn.addEventListener('click', () => {
      openCreateAssetModal();
    });
  }

  document.getElementById('add-modal-close-btn').addEventListener('click', () => {
    addModal.style.display = 'none';
  });
  document.getElementById('btn-cancel-add-asset').addEventListener('click', () => {
    addModal.style.display = 'none';
  });
  addModal.addEventListener('click', (e) => {
    if (e.target.id === 'add-asset-modal') addModal.style.display = 'none';
  });

  document.getElementById('add-asset-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await handleSaveAsset();
  });

  // Lab cards container event delegation
  const pillsContainer = document.getElementById('lab-pills-container');
  if (pillsContainer) {
    pillsContainer.addEventListener('click', (e) => {
      const card = e.target.closest('.lab-card-pill');
      if (!card) return;
      const lab = card.getAttribute('data-lab') || '';
      selectedLabGroup = lab;
      const labSelect = document.getElementById('lab-select');
      if (labSelect) labSelect.value = lab;
      updateLabPillUI();
      currentPage = 1;
      loadAssets();
    });
  }

  // Details open only from the "Details" button (row clicks no longer open the modal)
}

async function loadSummary() {
  try {
    const res = await API.get('/api/assets/summary');
    if (res.success && res.summary) {
      document.getElementById('summary-total').textContent = res.summary.total_pcs ?? 0;
      document.getElementById('summary-working').textContent = res.summary.working_pcs ?? 0;
      const dueEl = document.getElementById('summary-due');
      if (dueEl) dueEl.textContent = res.summary.due_replacement ?? 0;

      const labs = (res.byLab || []).filter(l => l.lab_group !== 'Other');
      renderLabPills(labs, res.summary.total_pcs ?? 0);
    }
  } catch (err) {
    console.error('Failed to load inventory summary:', err);
  }
}

function renderLabPills(labs, totalAll) {
  const container = document.getElementById('lab-pills-container');
  if (!container) return;

  let html = `
    <div class="lab-card-pill ${selectedLabGroup === '' ? 'active' : ''}" data-lab="">
      <div class="lab-pill-name">All Labs</div>
      <div class="lab-pill-count">${totalAll} PCs</div>
    </div>
  `;

  labs.forEach(l => {
    const isAct = selectedLabGroup === l.lab_group;
    html += `
      <div class="lab-card-pill ${isAct ? 'active' : ''}" data-lab="${escapeHtml(l.lab_group)}">
        <div class="lab-pill-name">${escapeHtml(l.lab_group)}</div>
        <div class="lab-pill-count">${l.count} PCs</div>
      </div>
    `;
  });

  container.innerHTML = html;
}

function updateLabPillUI() {
  const pills = document.querySelectorAll('.lab-card-pill');
  pills.forEach(p => {
    const pLab = p.getAttribute('data-lab');
    p.classList.toggle('active', pLab === selectedLabGroup);
  });

  const indicator = document.getElementById('active-lab-indicator');
  if (indicator) {
    indicator.textContent = selectedLabGroup ? `Filtered by: ${selectedLabGroup}` : 'Showing: All Labs';
  }
}

async function loadAssets() {
  const tbody = document.getElementById('assets-tbody');
  tbody.innerHTML = `
    <tr>
      <td colspan="9" style="text-align: center; padding: 24px; color: var(--text-subtle);">
        Loading records...
      </td>
    </tr>
  `;

  const queryParams = currentFilterParams();
  queryParams.set('page', currentPage);
  queryParams.set('limit', pageSize);

  try {
    const res = await API.get(`/api/assets?${queryParams.toString()}`);
    if (!res.success || !res.assets) {
      currentAssets = [];
      tbody.innerHTML = `<tr><td colspan="9" style="text-align: center; padding: 20px;">No assets found.</td></tr>`;
      return;
    }

    currentAssets = res.assets;
    totalPagesCount = res.totalPages || 1;

    document.getElementById('results-count').textContent =
      `Showing ${res.assets.length} of ${res.total} records`;
    updatePagination(res.page, res.totalPages);

    if (res.assets.length === 0) {
      tbody.innerHTML = `<tr><td colspan="9" style="text-align: center; padding: 28px; color: var(--text-subtle);">No matching computers found for the selected filters.</td></tr>`;
      return;
    }

    tbody.innerHTML = res.assets.map((a, idx) => {
      // Previously anything other than GOOD (including NEW) showed "Not Working"
      const conditionBadge = conditionBadgeHtml(a.condition);

      const regTag = a.register_sl_no
        ? `<span class="role-pill" style="font-size: 11px; background: #e0e7ff; color: #3730a3; font-weight: 600; white-space: nowrap;">Reg #${a.register_sl_no}</span>`
        : `<span style="color: var(--text-subtle); font-size: 11px;">—</span>`;

      const costDisplay = (a.unit_cost && Number(a.unit_cost) > 0)
        ? `₹${Number(a.unit_cost).toLocaleString('en-IN')}`
        : '-';
      const ageCell = (a.age_years !== null && a.age_years !== undefined)
        ? `<span class="age-pill ${a.age_years >= REPLACEMENT_AGE ? 'age-old' : ''}" title="${a.age_years >= REPLACEMENT_AGE ? 'Due for replacement (' + REPLACEMENT_AGE + '+ years)' : 'Years since bill date'}">${a.age_years} yrs</span>`
        : '<span style="color: var(--text-subtle); font-size: 11px;">—</span>';

      let actionsHtml = `<button class="btn btn-secondary btn-sm" onclick="openAssetModalByIndex(${idx})" style="padding: 4px 10px; font-size: 11px;">Details</button>`;
      if (canEditInventory && a.condition !== 'DISPOSED') {
        actionsHtml += `<button class="btn btn-secondary btn-sm" title="Edit Asset" onclick="openEditAssetModalByIndex(${idx})" style="padding: 4px 10px; font-size: 11px; color: var(--brand-primary); font-weight: 600;">Edit</button>`;
        actionsHtml += `<button class="btn btn-secondary btn-sm btn-delete-asset" title="Dispose (write off) — the record and its history are kept" onclick="deleteAssetUnit(${idx})" style="padding: 4px 10px; font-size: 11px; color: #ef4444; font-weight: 600;">Dispose</button>`;
      }

      return `
        <tr class="asset-row">
          <td style="font-weight: 600; font-family: monospace; color: var(--brand-primary); white-space: nowrap;">${escapeHtml(a.asset_code)}</td>
          <td>${escapeHtml(a.name)}</td>
          <td><span class="role-pill" style="font-size: 11px;">${escapeHtml(a.location)}</span></td>
          <td style="font-size: 12px; font-weight: 500;">${escapeHtml(a.vendor_name || 'KLE Tech Store')}</td>
          <td>${regTag}</td>
          <td style="font-size: 12px; font-weight: 600; white-space: nowrap;">${costDisplay}</td>
          <td>${ageCell}</td>
          <td>${conditionBadge}</td>
          <td style="text-align: right;"><div class="btn-group-inline">${actionsHtml}</div></td>
        </tr>
      `;
    }).join('');

  } catch (err) {
    console.error('Error fetching assets:', err);
    tbody.innerHTML = `<tr><td colspan="9" style="text-align: center; padding: 20px; color: #b91c1c;">Failed to load assets: ${escapeHtml(err.message)}</td></tr>`;
  }
}

// Fields that must be filled in when ADDING units (item 11). Editing an older
// imported record does not force them, because the Excel register has blanks.
const REQUIRED_ON_ADD = [
  'add-name', 'add-location', 'add-qty', 'add-condition',
  'add-processor', 'add-gen', 'add-ram', 'add-hdd', 'add-monitor', 'add-os',
  'add-licensed', 'add-antivirus',
  'add-vendor', 'add-regno', 'add-billno', 'add-billdate', 'add-cost'
];

function setFormMode(isEdit) {
  REQUIRED_ON_ADD.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.required = !isEdit || ['add-name', 'add-location', 'add-condition'].includes(id);
  });
  document.getElementById('units-field').style.display = isEdit ? 'none' : 'block';
  document.getElementById('code-field').style.display = isEdit ? 'block' : 'none';
  document.getElementById('units-hint').style.display = isEdit ? 'none' : 'block';
  document.getElementById('add-billdate').max = new Date().toISOString().slice(0, 10);
}

function openCreateAssetModal() {
  document.getElementById('add-asset-form').reset();
  document.getElementById('edit-asset-id').value = '';
  document.getElementById('add-licensed').value = '';
  document.getElementById('add-antivirus').value = '';
  setFormMode(false);
  document.getElementById('add-modal-title').textContent = '+ Add New Asset Units to Registry';
  document.getElementById('btn-submit-add-asset').textContent = '+ Save to Registry';
  document.getElementById('add-asset-modal').style.display = 'flex';
}

window.openEditAssetModalByIndex = function(idx) {
  const asset = currentAssets[idx];
  if (!asset) return;

  const spec = asset.specifications || {};

  document.getElementById('add-asset-form').reset();
  setFormMode(true);
  document.getElementById('edit-asset-id').value = asset.asset_id;
  document.getElementById('add-modal-title').textContent = `Edit Asset Details — ${asset.asset_code}`;
  document.getElementById('btn-submit-add-asset').textContent = 'Update Asset Details';

  document.getElementById('add-name').value = asset.name || '';
  document.getElementById('add-location').value = asset.location || 'Lab 4';
  document.getElementById('add-code').value = asset.asset_code || '';
  document.getElementById('add-condition').value = asset.condition || 'GOOD';

  // Specs
  document.getElementById('add-processor').value = spec.processor || '';
  document.getElementById('add-gen').value = spec.generation || '';
  document.getElementById('add-ram').value = spec.ram || '';
  document.getElementById('add-hdd').value = spec.hdd || '';
  document.getElementById('add-monitor').value = spec.monitor || '';
  document.getElementById('add-os').value = spec.os || '';
  document.getElementById('add-licensed').value = (spec.licensed !== false) ? 'true' : 'false';
  document.getElementById('add-antivirus').value = (spec.antivirus !== false) ? 'true' : 'false';

  // Provenance
  document.getElementById('add-vendor').value = asset.vendor_name || '';
  document.getElementById('add-regno').value = asset.register_sl_no || '';
  document.getElementById('add-billno').value = asset.bill_no || '';
  // bill_date now arrives as plain YYYY-MM-DD (no timezone shift)
  document.getElementById('add-billdate').value = asset.bill_date || '';
  document.getElementById('add-cost').value = asset.unit_cost || '';

  document.getElementById('add-asset-modal').style.display = 'flex';
};

async function handleSaveAsset() {
  const editId = document.getElementById('edit-asset-id').value;
  const val = (id) => document.getElementById(id).value.trim();

  const specifications = {
    processor: val('add-processor'),
    generation: val('add-gen'),
    ram: val('add-ram'),
    hdd: val('add-hdd'),
    monitor: val('add-monitor'),
    os: val('add-os')
  };
  // Yes / No selects: only send when chosen (an old record may have no value yet)
  if (val('add-licensed')) specifications.licensed = val('add-licensed') === 'true';
  if (val('add-antivirus')) specifications.antivirus = val('add-antivirus') === 'true';

  const payload = {
    name: val('add-name'),
    location: val('add-location'),
    condition: val('add-condition'),
    unit_cost: val('add-cost') === '' ? null : parseFloat(val('add-cost')),
    vendor_name: val('add-vendor'),
    register_sl_no: val('add-regno') === '' ? null : parseInt(val('add-regno'), 10),
    bill_no: val('add-billno'),
    bill_date: val('add-billdate') || null,
    specifications
  };

  if (!editId) {
    // Adding: every field is mandatory; one asset code is generated per unit
    const units = parseInt(val('add-qty'), 10);
    if (!Number.isInteger(units) || units < 1 || units > 100) {
      alert('Number of units must be a whole number from 1 to 100.');
      return;
    }
    if (!(payload.unit_cost > 0)) {
      alert('Unit cost (₹) must be greater than 0.');
      return;
    }
    payload.quantity = units;
    if (units > 1 && !confirm(`This will register ${units} separate machines, each with its own asset code, in ${payload.location}. Continue?`)) {
      return;
    }
  }

  const submitBtn = document.getElementById('btn-submit-add-asset');
  submitBtn.disabled = true;

  try {
    let res;
    if (editId) {
      res = await API.put(`/api/assets/${editId}`, payload);
    } else {
      res = await API.post('/api/assets', payload);
    }

    if (res.success) {
      submitBtn.disabled = false;
      alert(res.message || (editId ? 'Asset updated successfully!' : 'Asset added successfully!'));
      document.getElementById('add-asset-modal').style.display = 'none';
      document.getElementById('add-asset-form').reset();
      await loadAssets();
      await loadSummary();
    } else {
      submitBtn.disabled = false;
      alert(res.message || 'Failed to save asset.');
    }
  } catch (err) {
    submitBtn.disabled = false;
    console.error(err);
    alert(`Could not save asset: ${err.message}`);
  }
}

window.deleteAssetUnit = async function(idx) {
  const asset = currentAssets[idx];
  if (!asset) return;
  const reason = prompt(
    `Dispose (write off) ${asset.asset_code}?\n\nThe unit is removed from active inventory, but its record and full history stay in the ledger.\n\nReason for disposal:`,
    asset.condition === 'DAMAGED' ? 'Beyond economical repair' : 'Obsolete — replaced'
  );
  if (reason === null) return; // cancelled
  try {
    const res = await fetch(`/api/assets/${asset.asset_id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason.trim() })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      await loadAssets();
      await loadSummary();
    } else {
      alert(data.message || 'Failed to dispose asset.');
    }
  } catch (err) {
    console.error(err);
    alert('Error disposing asset.');
  }
};

window.openAssetModalByIndex = function(idx) {
  if (currentAssets[idx]) {
    openAssetModal(currentAssets[idx]);
  }
};

function updatePagination(page, totalPages) {
  totalPagesCount = Math.max(totalPages || 1, 1);
  document.getElementById('page-indicator').textContent = `Page ${page} of ${totalPagesCount}`;
  document.getElementById('prev-btn').disabled = (page <= 1);
  document.getElementById('next-btn').disabled = (page >= totalPagesCount);
}

function openAssetModal(asset) {
  const spec = asset.specifications || {};
  document.getElementById('modal-asset-code').textContent = `${asset.asset_code} — Specifications`;
  document.getElementById('m-name').textContent = asset.name || '-';
  document.getElementById('m-location').textContent = asset.location || '-';
  document.getElementById('m-processor').textContent = spec.processor || '-';
  document.getElementById('m-gen').textContent = spec.generation || '-';
  document.getElementById('m-ram').textContent = [spec.ram, spec.ddr].filter(Boolean).join(' ') || '-';
  document.getElementById('m-hdd').textContent = spec.hdd || '-';
  document.getElementById('m-monitor').textContent = spec.monitor || '-';
  document.getElementById('m-os').textContent = [spec.os, spec.bit].filter(Boolean).join(' ') || '-';
  document.getElementById('m-licensed').textContent = spec.licensed ? '✔ Yes (Licensed)' : '✖ Unlicensed / Freeware';
  document.getElementById('m-antivirus').textContent = spec.antivirus ? '✔ Active Antivirus' : '✖ Not Installed';

  // Register provenance
  document.getElementById('m-vendor').textContent = asset.vendor_name || 'KLE Tech University Store (Legacy)';
  document.getElementById('m-regno').textContent = asset.register_sl_no
    ? `Entry #${asset.register_sl_no} (Inventory Stock Register)`
    : 'Pre-system Legacy Record';
  document.getElementById('m-billno').textContent = asset.bill_no || '-';
  const costPart = asset.unit_cost ? `₹${Number(asset.unit_cost).toLocaleString('en-IN')}` : 'N/A';
  const datePart = asset.formatted_bill_date || 'Historical';
  document.getElementById('m-cost').textContent = `${costPart} (${datePart})`;
  document.getElementById('m-remarks').textContent = spec.remarks || asset.condition || '-';

  // Age next to purchase date
  if (asset.age_years !== null && asset.age_years !== undefined) {
    document.getElementById('m-cost').textContent += ` • ${asset.age_years} years old`;
  }

  // Replacement shortcut for HOD on old / not-working machines
  const replaceBox = document.getElementById('m-replace-box');
  const isOld = asset.age_years !== null && asset.age_years >= REPLACEMENT_AGE;
  const isBroken = asset.condition === 'DAMAGED';
  if (currentUser && currentUser.role === 'HOD' && asset.condition !== 'DISPOSED' && (isOld || isBroken)) {
    document.getElementById('m-replace-reason').textContent = isBroken
      ? 'This machine is marked Not Working.'
      : `This machine is ${asset.age_years} years old (replacement age: ${REPLACEMENT_AGE} years).`;
    document.getElementById('m-replace-btn').href = `/request-new.html?replace=${asset.asset_id}`;
    replaceBox.style.display = 'block';
  } else {
    replaceBox.style.display = 'none';
  }

  document.getElementById('asset-modal').style.display = 'flex';
  loadHistory(asset.asset_id);
}

async function loadHistory(assetId) {
  const list = document.getElementById('m-history');
  list.innerHTML = '<li>Loading…</li>';
  try {
    const res = await API.get(`/api/assets/${assetId}/history`);
    if (!res.history || res.history.length === 0) {
      list.innerHTML = '<li class="history-meta">No ledger entries yet.</li>';
      return;
    }
    const labels = {
      ADDITION: 'Added to registry', UPDATE: 'Details edited', ADJUSTMENT: 'Quantity adjusted',
      DISPOSAL: 'Disposed / written off', TRANSFER: 'Transferred', ISSUE: 'Issued', RETURN: 'Returned'
    };
    list.innerHTML = res.history.map(h => {
      let changes = '';
      if (h.txn_type === 'UPDATE' && h.details) {
        changes = Object.entries(h.details).slice(0, 6).map(([k, v]) =>
          `<div class="history-meta">${escapeHtml(k.replace('spec.', ''))}: ${escapeHtml(String(v.from ?? '—'))} → <strong>${escapeHtml(String(v.to ?? '—'))}</strong></div>`
        ).join('');
      }
      const qty = (h.txn_type === 'ADJUSTMENT' || h.txn_type === 'ADDITION') && h.quantity
        ? ` (${h.quantity > 0 ? '+' : ''}${h.quantity})` : '';
      return `
        <li class="h-${escapeHtml(h.txn_type)}">
          <strong>${escapeHtml(labels[h.txn_type] || h.txn_type)}${qty}</strong>
          ${h.remarks ? `<div>${escapeHtml(h.remarks)}</div>` : ''}
          ${changes}
          <div class="history-meta">${escapeHtml(h.formatted_date)} • ${escapeHtml(h.done_by_name)} (${escapeHtml(formatRole(h.done_by_role))})</div>
        </li>`;
    }).join('');
  } catch (err) {
    list.innerHTML = `<li class="history-meta">Could not load history: ${escapeHtml(err.message)}</li>`;
  }
}

function currentFilterParams() {
  const lab = selectedLabGroup || document.getElementById('lab-select').value;
  const condition = document.getElementById('condition-select').value;
  const age = document.getElementById('age-select').value;
  const search = document.getElementById('search-input').value.trim();
  const p = new URLSearchParams();
  if (lab) p.set('lab', lab);
  if (condition) p.set('condition', condition);
  if (age) p.set('age', age);
  if (search) p.set('search', search);
  return p;
}

function conditionBadgeHtml(condition) {
  switch (condition) {
    case 'GOOD': return '<span class="badge-good">Working</span>';
    case 'NEW': return '<span class="badge-good">New</span>';
    case 'FAIR': return '<span class="badge-good" style="background:#fef9c3;color:#a16207;">Working (Fair)</span>';
    case 'DAMAGED': return '<span class="badge-damaged">Not Working</span>';
    case 'DISPOSED': return '<span class="status-badge status-disposed">Disposed</span>';
    default: return `<span class="status-badge">${escapeHtml(condition)}</span>`;
  }
}

function closeModal() {
  document.getElementById('asset-modal').style.display = 'none';
}

function debounce(fn, delay) {
  let timer;
  return function(...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), delay);
  };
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
