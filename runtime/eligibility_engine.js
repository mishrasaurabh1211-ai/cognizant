/**
 * Haq Mera AI — Deterministic Eligibility & Retrieval Engine
 * Owner: Saurabh Mishra (Member 3 - Data Science & Knowledge Management)
 * Runs natively in both modern browsers (ES Module) and Node.js.
 */

function toFiniteNumber(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function normalizeToken(val) {
  return val.trim().toLowerCase().replace(/\s+/g, '_');
}

function evaluateLeafRule(rule, profile) {
  let value = profile[rule.field];

  if (value === undefined || value === null) {
    return { status: 'unknown', observed: null, rule };
  }
  if (typeof value === 'string') {
    value = value.trim();
    if (value === '') {
      return { status: 'unknown', observed: null, rule };
    }
  }

  let passed = false;
  switch (rule.op) {
    case 'eq':
    case 'neq': {
      const target = rule.value;
      if (typeof target === 'number') {
        const numVal = toFiniteNumber(value);
        if (numVal === null) return { status: 'unknown', observed: value, rule };
        passed = rule.op === 'eq' ? numVal === target : numVal !== target;
      } else if (typeof target === 'boolean') {
        if (typeof value !== 'boolean') return { status: 'unknown', observed: value, rule };
        passed = rule.op === 'eq' ? value === target : value !== target;
      } else if (typeof target === 'string') {
        if (typeof value !== 'string') return { status: 'unknown', observed: value, rule };
        const normVal = normalizeToken(value);
        const normTarget = normalizeToken(target);
        passed = rule.op === 'eq' ? normVal === normTarget : normVal !== normTarget;
      } else {
        if (typeof value !== typeof target) return { status: 'unknown', observed: value, rule };
        passed = rule.op === 'eq' ? value === target : value !== target;
      }
      break;
    }
    case 'gte':
    case 'lte':
    case 'gt':
    case 'lt': {
      const numVal = toFiniteNumber(value);
      const numTarget = toFiniteNumber(rule.value);
      if (numVal === null || numTarget === null) {
        return { status: 'unknown', observed: value, rule };
      }
      if (rule.op === 'gte') passed = numVal >= numTarget;
      if (rule.op === 'lte') passed = numVal <= numTarget;
      if (rule.op === 'gt') passed = numVal > numTarget;
      if (rule.op === 'lt') passed = numVal < numTarget;
      break;
    }
    case 'in':
    case 'not_in': {
      if (!Array.isArray(rule.value) || rule.value.length === 0) {
        return { status: 'unknown', observed: value, rule };
      }
      const expectedType = typeof rule.value[0];
      if (expectedType === 'number') {
        const numVal = toFiniteNumber(value);
        if (numVal === null) return { status: 'unknown', observed: value, rule };
        const hit = rule.value.includes(numVal);
        passed = rule.op === 'in' ? hit : !hit;
      } else if (expectedType === 'string') {
        if (typeof value !== 'string') return { status: 'unknown', observed: value, rule };
        const normVal = normalizeToken(value);
        const hit = rule.value.some((v) => typeof v === 'string' && normalizeToken(v) === normVal);
        passed = rule.op === 'in' ? hit : !hit;
      } else {
        if (typeof value !== expectedType) return { status: 'unknown', observed: value, rule };
        const hit = rule.value.includes(value);
        passed = rule.op === 'in' ? hit : !hit;
      }
      break;
    }
    default:
      return { status: 'unknown', observed: value, rule };
  }

  return { status: passed ? 'true' : 'false', observed: value, rule };
}

function evaluateNode(node, profile) {
  if (!node) {
    return {
      status: 'unknown',
      matched_rules: [],
      failed_rules: [],
      missing_fields: new Set(),
      evidence_refs: new Set(),
      clause: null,
    };
  }

  // Logical AND
  if (Array.isArray(node.all)) {
    let hasFalse = false;
    let hasUnknown = false;
    const matched = [];
    const failed = [];
    const missing = new Set();
    const evidence = new Set();
    const children = [];

    for (const child of node.all) {
      const res = evaluateNode(child, profile);
      children.push(res.clause);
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
      clause: { id: node.id || 'all_group', combinator: 'all', outcome: status, children },
    };
  }

  // Logical OR
  if (Array.isArray(node.any)) {
    let hasTrue = false;
    let hasUnknown = false;
    const matched = [];
    const failed = [];
    const missing = new Set();
    const evidence = new Set();
    const children = [];

    for (const child of node.any) {
      const res = evaluateNode(child, profile);
      children.push(res.clause);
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
      clause: { id: node.id || 'any_group', combinator: 'any', outcome: status, children },
    };
  }

  // Logical NOT — guard swapped matched_rules/failed_rules to avoid leaking compound child rules
  if (node.not) {
    const res = evaluateNode(node.not, profile);
    const status = res.status === 'true' ? 'false' : res.status === 'false' ? 'true' : 'unknown';
    return {
      status,
      matched_rules: status === 'true' ? res.failed_rules : [],
      failed_rules: status === 'false' ? res.matched_rules : [],
      missing_fields: status === 'unknown' ? res.missing_fields : new Set(),
      evidence_refs: res.evidence_refs,
      clause: { id: node.id || 'not_group', combinator: 'not', outcome: status, children: [res.clause] },
    };
  }

  // Leaf rule
  const { status, observed, rule } = evaluateLeafRule(node, profile);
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

  return {
    status,
    matched_rules: matched,
    failed_rules: failed,
    missing_fields: missing,
    evidence_refs: evidence,
    clause: {
      id: rule.id || rule.field,
      field: rule.field,
      op: rule.op,
      expected: rule.value,
      observed,
      outcome: status,
      evidence_ref: rule.evidence_ref || null,
    },
  };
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
    clause_results: trace.clause ? [trace.clause] : [],
    action_plan: {
      benefits_summary: scheme.benefits_summary || '',
      documents: scheme.documents || { mandatory: [], optional: [] },
      application_link: scheme.application_link || '',
      offline_steps: scheme.offline_steps || [],
    },
    sources: scheme.sources || [],
  };
}

export function rankAndFilterSchemes(schemes, profile = {}, query = '') {
  const q = String(query ?? '').trim().toLowerCase();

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
