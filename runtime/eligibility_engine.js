/**
 * Haq Mera AI — Deterministic Eligibility & Retrieval Engine
 * Runs natively in both modern browsers (ES Module) and Node.js.
 */

function toFiniteNumber(val) {
  if (typeof val === 'boolean' || val === null || val === undefined || val === '') {
    return null;
  }
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function evaluateLeafRule(rule, profile) {
  const value = profile[rule.field];

  // Missing or empty values are always unknown
  if (value === undefined || value === null || value === '') {
    return { status: 'unknown', invalid: false, rule };
  }

  let passed = false;
  switch (rule.op) {
    case 'eq':
      passed = value === rule.value;
      break;
    case 'neq':
      passed = value !== rule.value;
      break;
    case 'gte':
    case 'lte':
    case 'gt':
    case 'lt': {
      const numVal = toFiniteNumber(value);
      const numTarget = toFiniteNumber(rule.value);
      if (numVal === null || numTarget === null) {
        return { status: 'unknown', invalid: true, rule };
      }
      if (rule.op === 'gte') passed = numVal >= numTarget;
      if (rule.op === 'lte') passed = numVal <= numTarget;
      if (rule.op === 'gt') passed = numVal > numTarget;
      if (rule.op === 'lt') passed = numVal < numTarget;
      break;
    }
    case 'in':
      passed = Array.isArray(rule.value) && rule.value.includes(value);
      break;
    case 'not_in':
      passed = Array.isArray(rule.value) && !rule.value.includes(value);
      break;
    default:
      return { status: 'unknown', invalid: false, rule };
  }

  return { status: passed ? 'true' : 'false', invalid: false, rule };
}

function evaluateNode(node, profile) {
  if (!node) {
    return {
      status: 'unknown',
      matched_rules: [],
      failed_rules: [],
      missing_fields: new Set(),
      evidence_refs: new Set(),
    };
  }

  // Logical AND — evaluate all children; drop missing_fields if any child is false
  if (Array.isArray(node.all)) {
    let hasFalse = false;
    let hasUnknown = false;
    const matched = [];
    const failed = [];
    const missing = new Set();
    const evidence = new Set();

    for (const child of node.all) {
      const res = evaluateNode(child, profile);
      matched.push(...res.matched_rules);
      failed.push(...res.failed_rules);
      res.evidence_refs.forEach((e) => evidence.add(e));
      if (res.status === 'false') hasFalse = true;
      if (res.status === 'unknown') {
        hasUnknown = true;
        res.missing_fields.forEach((f) => missing.add(f));
      }
    }

    const status = hasFalse ? 'false' : hasUnknown ? 'unknown' : 'true';
    return {
      status,
      matched_rules: matched,
      failed_rules: failed,
      missing_fields: status === 'unknown' ? missing : new Set(),
      evidence_refs: evidence,
    };
  }

  // Logical OR — evaluate all children; drop missing_fields if any child is true
  if (Array.isArray(node.any)) {
    let hasTrue = false;
    let hasUnknown = false;
    const matched = [];
    const failed = [];
    const missing = new Set();
    const evidence = new Set();

    for (const child of node.any) {
      const res = evaluateNode(child, profile);
      matched.push(...res.matched_rules);
      if (res.status === 'true') hasTrue = true;
      if (res.status === 'unknown') {
        hasUnknown = true;
        res.missing_fields.forEach((f) => missing.add(f));
      }
      if (res.status === 'false') {
        failed.push(...res.failed_rules);
      }
      res.evidence_refs.forEach((e) => evidence.add(e));
    }

    const status = hasTrue ? 'true' : hasUnknown ? 'unknown' : 'false';
    return {
      status,
      matched_rules: matched,
      failed_rules: status === 'false' ? failed : [],
      missing_fields: status === 'unknown' ? missing : new Set(),
      evidence_refs: evidence,
    };
  }

  // Logical NOT
  if (node.not) {
    const res = evaluateNode(node.not, profile);
    const status = res.status === 'true' ? 'false' : res.status === 'false' ? 'true' : 'unknown';
    return {
      status,
      matched_rules: res.matched_rules,
      failed_rules: res.failed_rules,
      missing_fields: status === 'unknown' ? res.missing_fields : new Set(),
      evidence_refs: res.evidence_refs,
    };
  }

  // Leaf rule
  const { status, rule } = evaluateLeafRule(node, profile);
  const matched = [];
  const failed = [];
  const missing = new Set();
  const evidence = new Set();

  if (status === 'true') {
    matched.push(rule.id || rule.field);
    if (rule.evidence_ref) evidence.add(rule.evidence_ref);
  } else if (status === 'false') {
    failed.push(rule.id || rule.field);
    if (rule.evidence_ref) evidence.add(rule.evidence_ref);
  } else {
    missing.add(rule.field);
  }

  return { status, matched_rules: matched, failed_rules: failed, missing_fields: missing, evidence_refs: evidence };
}

export function evaluateScheme(scheme, profile = {}) {
  const trace = evaluateNode(scheme.eligibility, profile);
  const statusMap = {
    true: 'eligible',
    false: 'not_eligible',
    unknown: 'unknown',
  };

  return {
    scheme_id: scheme.id,
    name: scheme.localized_names?.en || scheme.id,
    localized_names: scheme.localized_names || {},
    jurisdiction: scheme.jurisdiction || 'central',
    category: scheme.category || 'welfare',
    verification_status: scheme.verification_status || 'unverified',
    last_verified: scheme.last_verified || null,
    verified_by: scheme.verified_by || null,
    status: statusMap[trace.status] || 'unknown',
    matched_rules: trace.matched_rules,
    failed_rules: trace.failed_rules,
    missing_fields: Array.from(trace.missing_fields),
    evidence_refs: Array.from(trace.evidence_refs),
    action_plan: {
      benefits_summary: scheme.benefits_summary || '',
      documents: scheme.documents || [],
      application_link: scheme.application_link || '',
      offline_steps: scheme.offline_steps || [],
    },
    sources: scheme.sources || [],
  };
}

export function rankAndFilterSchemes(schemes, profile = {}, query = '') {
  const q = query.trim().toLowerCase();

  const filtered = schemes.filter((scheme) => {
    if (!q) return true;
    const names = Object.values(scheme.localized_names || {}).join(' ').toLowerCase();
    const aliases = (scheme.aliases || []).join(' ').toLowerCase();
    const category = (scheme.category || '').toLowerCase();
    const summary = (scheme.benefits_summary || '').toLowerCase();
    return names.includes(q) || aliases.includes(q) || category.includes(q) || summary.includes(q);
  });

  const evaluated = filtered.map((scheme) => evaluateScheme(scheme, profile));

  const order = { eligible: 0, unknown: 1, not_eligible: 2 };
  evaluated.sort((a, b) => {
    if (order[a.status] !== order[b.status]) {
      return order[a.status] - order[b.status];
    }
    return a.missing_fields.length - b.missing_fields.length;
  });

  return evaluated;
}
