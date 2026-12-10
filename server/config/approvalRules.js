/**
 * Approval Workflow Rules Configuration (Engine 1)
 *
 * Hierarchy Rules for KLE Tech:
 * 1. The department requests through the HOD only (HOD originates, auto-endorses).
 * 2. InfoCell Coordinator scrutinises, enters the market valuation and assigns a tier.
 * 3. Threshold Tiers (decision tree on the Coordinator's valuation):
 *    - Tier 1  (<= ₹50,000)              : Coordinator -> Registrar
 *    - Tier 2  (₹50,000.01 – ₹2,00,000)   : Coordinator -> Registrar -> Vice Chancellor
 *    - Tier 3  (> ₹2,00,000)              : Coordinator -> Registrar -> VC -> Pro Chancellor
 *
 * The cost decides the MINIMUM tier. The Coordinator may escalate to a higher
 * tier (e.g. a sensitive purchase), but can never route a request to a LOWER
 * tier than its value requires — that would skip mandatory approvers.
 */

const TIER_1_MAX = 50000.00;
const TIER_2_MAX = 200000.00;

// Largest value that fits NUMERIC(12,2)
const MAX_AMOUNT = 9999999999.99;

const TIER_ROUTES = {
  TIER_1: ['REGISTRAR'],
  TIER_2: ['REGISTRAR', 'VC'],
  TIER_3: ['REGISTRAR', 'VC', 'PC']
};

const TIER_RANK = { TIER_1: 1, TIER_2: 2, TIER_3: 3 };

const TIER_LABELS = {
  TIER_1: 'Tier 1 (≤ ₹50,000)',
  TIER_2: 'Tier 2 (₹50,001 – ₹2,00,000)',
  TIER_3: 'Tier 3 (Above ₹2,00,000)'
};

const APPROVAL_TIERS = [
  { name: 'TIER_1', maxInclusive: TIER_1_MAX, roles: ['HOD', 'COORDINATOR', ...TIER_ROUTES.TIER_1] },
  { name: 'TIER_2', minExclusive: TIER_1_MAX, maxInclusive: TIER_2_MAX, roles: ['HOD', 'COORDINATOR', ...TIER_ROUTES.TIER_2] },
  { name: 'TIER_3', minExclusive: TIER_2_MAX, roles: ['HOD', 'COORDINATOR', ...TIER_ROUTES.TIER_3] }
];

/**
 * Minimum tier a valuation requires.
 * Uses strict ">" comparisons so decimals like ₹50,000.50 land in Tier 2.
 */
function tierForAmount(amount) {
  const a = Number(amount);
  if (!Number.isFinite(a) || a < 0) {
    throw new Error(`Invalid amount for tier calculation: ${amount}`);
  }
  if (a > TIER_2_MAX) return 'TIER_3';
  if (a > TIER_1_MAX) return 'TIER_2';
  return 'TIER_1';
}

/**
 * Validates the Coordinator's (cost, tier) pair.
 * Returns { ok: true, tier, cost } or { ok: false, message }.
 */
function resolveTier(estimatedCost, requestedTier) {
  const cost = Number(estimatedCost);
  if (estimatedCost === undefined || estimatedCost === null || estimatedCost === '' || !Number.isFinite(cost)) {
    return { ok: false, message: 'Estimated market cost (₹) is required before endorsing.' };
  }
  if (cost <= 0) {
    return { ok: false, message: 'Estimated market cost must be greater than ₹0.' };
  }
  if (cost > MAX_AMOUNT) {
    return { ok: false, message: 'Estimated market cost is too large.' };
  }

  const minimumTier = tierForAmount(cost);
  const tier = requestedTier || minimumTier;

  if (!TIER_RANK[tier]) {
    return { ok: false, message: `Unknown tier '${tier}'. Use TIER_1, TIER_2 or TIER_3.` };
  }
  if (TIER_RANK[tier] < TIER_RANK[minimumTier]) {
    return {
      ok: false,
      message: `A valuation of ₹${cost.toLocaleString('en-IN')} requires at least ${TIER_LABELS[minimumTier]}. ` +
               `It cannot be routed as ${TIER_LABELS[tier]} because that would skip mandatory approvers.`
    };
  }
  return { ok: true, tier, cost: Math.round(cost * 100) / 100, minimumTier, escalated: tier !== minimumTier };
}

/**
 * Full ordered chain for a given amount (kept for backward compatibility).
 */
function getApprovalChain(totalAmount) {
  return ['HOD', 'COORDINATOR', ...TIER_ROUTES[tierForAmount(totalAmount)]];
}

/**
 * SQL fragment: "every earlier step of this request is cleared".
 * A RETURNED step counts as cleared because the HOD has since resubmitted
 * and a fresh Coordinator step was appended after it.
 * Expects the current step to be aliased `a`.
 */
const PRIOR_STEPS_CLEARED_SQL = `
  NOT EXISTS (
    SELECT 1 FROM approvals prev
     WHERE prev.request_id = a.request_id
       AND prev.step_order < a.step_order
       AND prev.decision NOT IN ('APPROVED', 'RETURNED')
  )`;

module.exports = {
  TIER_1_MAX,
  TIER_2_MAX,
  MAX_AMOUNT,
  TIER_ROUTES,
  TIER_RANK,
  TIER_LABELS,
  APPROVAL_TIERS,
  tierForAmount,
  resolveTier,
  getApprovalChain,
  PRIOR_STEPS_CLEARED_SQL
};
