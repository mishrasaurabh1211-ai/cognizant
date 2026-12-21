function evaluateLeafRule(rule, profile) {
  const value = profile[rule.field];

  // Never treat missing or null values as false — mark as unknown
  if (value === undefined || value === null || value === '') {
    return { status: 'unknown', rule };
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
      passed = Number(value) >= Number(rule.value);
      break;
    case 'lte':
      passed = Number(value) <= Number(rule.value);
      break;
    case 'gt':
      passed = Number(value) > Number(rule.value);
      break;
    case 'lt':
      passed = Number(value) < Number(rule.value);
      break;
    case 'in':
      passed = Array.isArray(rule.value) && rule.value.includes(value);
      break;
    case 'not_in':
      passed = Array.isArray(rule.value) && !rule.value.includes(value);
      break;
    default:
      return { status: 'unknown', rule };
  }

  return { status: passed ? 'true' : 'false', rule };
}

function evaluateNode(node, profile, trace) {
  if (!node) return 'unknown';

  // Logical AND
  if (Array.isArray(node.all)) {
    let hasUnknown = false;
    for (const child of node.all) {
      const res = evaluateNode(child, profile, trace);
      if (res === 'false') return 'false';
      if (res === 'unknown') hasUnknown = true;
    }
    return hasUnknown ? 'unknown' : 'true';
  }

  // Logical OR
  if (Array.isArray(node.any)) {
    let hasUnknown = false;
    for (const child of node.any) {
      const res = evaluateNode(child, profile, trace);
      if (res === 'true') return 'true';
      if (res === 'unknown') hasUnknown = true;
    }
    return hasUnknown ? 'unknown' : 'false';
  }

  // Logical NOT
  if (node.not) {
    const res = evaluateNode(node.not, profile, trace);
    if (res === 'true') return 'false';
    if (res === 'false') return 'true';
    return 'unknown';
  }

  // Leaf rule
  const { status, rule } = evaluateLeafRule(node, profile);
  if (status === 'true') {
    trace.matched_rules.push(rule.id || rule.field);
    if (rule.evidence_ref) trace.evidence_refs.add(rule.evidence_ref);
  } else if (status === 'false') {
    trace.failed_rules.push(rule.id || rule.field);
    if (rule.evidence_ref) trace.evidence_refs.add(rule.evidence_ref);
  } else {
    trace.missing_fields.add(rule.field);
  }
  return status;
}

export function evaluateScheme(scheme, profile = {}) {
  const trace = {
    matched_rules: [],
    failed_rules: [],
    missing_fields: new Set(),
    evidence_refs: new Set(),
  };

  const rawStatus = evaluateNode(scheme.eligibility, profile, trace);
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
    status: statusMap[rawStatus] || 'unknown',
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
