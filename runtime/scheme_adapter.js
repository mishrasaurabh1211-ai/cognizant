/**
 * Thin adapter over M3's deterministic eligibility_engine.js and scheme manifest.
 * Pure ESM (browser + Node compatible, zero external dependencies).
 */

import { evaluateScheme, rankAndFilterSchemes } from './eligibility_engine.js';
import { createFieldValidator } from './profile_validator.js';

const SUPPORTED_LOCALES = new Set(['en', 'hi', 'bn']);

function resolveLocalizedText(localizedMap, locale = 'en', fallbackText = '') {
  const target = SUPPORTED_LOCALES.has(locale) ? locale : 'en';
  const map = localizedMap && typeof localizedMap === 'object' ? localizedMap : {};
  const direct = map[target];
  if (typeof direct === 'string' && direct.trim()) {
    return { text: direct.trim(), locale: target, isFallback: false };
  }
  const en = map.en;
  if (typeof en === 'string' && en.trim()) {
    return { text: en.trim(), locale: 'en', isFallback: target !== 'en' };
  }
  return { text: fallbackText, locale: 'en', isFallback: target !== 'en' };
}

function collectMatchedLeaves(clause, out = []) {
  if (!clause || typeof clause !== 'object') return out;
  if (!clause.combinator) {
    if (clause.outcome === 'true') out.push(clause.id || clause.field);
    return out;
  }
  for (const child of clause.children || []) {
    collectMatchedLeaves(child, out);
  }
  return out;
}

/**
 * Walks nested clause_results so a failed branch inside a passing OR (any)
 * group is not reported as an overall scheme failure.
 */
export function extractEffectiveFailedRules(clause) {
  if (!clause || typeof clause !== 'object') return [];

  if (!clause.combinator) {
    return clause.outcome === 'false' ? [clause.id || clause.field] : [];
  }

  const children = Array.isArray(clause.children) ? clause.children : [];

  if (clause.combinator === 'any') {
    if (clause.outcome !== 'false') return [];
    return children.flatMap((child) => extractEffectiveFailedRules(child));
  }

  if (clause.combinator === 'all') {
    return children
      .filter((child) => child && child.outcome === 'false')
      .flatMap((child) => extractEffectiveFailedRules(child));
  }

  if (clause.combinator === 'not') {
    if (clause.outcome !== 'false') return [];
    const innerMatched = children.flatMap((child) => collectMatchedLeaves(child));
    return innerMatched.length > 0 ? innerMatched : [clause.id || 'not_group'];
  }

  return [];
}

export function mapStatusToUiStatus(status) {
  if (status === 'unknown') return 'needs_more_info';
  if (status === 'eligible' || status === 'not_eligible') return status;
  return 'needs_more_info';
}

/**
 * Browser-safe loader that reads only production schemes declared in source_audit_manifest.json.
 */
export async function loadSchemeBundle({
  manifestUrl = '../data/schemes/source_audit_manifest.json',
  schemesBaseUrl = '../data/schemes/',
  fieldLabelsUrl = '../data/field_labels.json',
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('loadSchemeBundle requires a fetch implementation.');
  }

  const fetchJson = async (url) => {
    const res = await fetchImpl(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch ${url} (HTTP ${res.status})`);
    }
    return res.json();
  };

  const [manifest, fieldCatalog] = await Promise.all([
    fetchJson(manifestUrl),
    fetchJson(fieldLabelsUrl),
  ]);

  const base = schemesBaseUrl.endsWith('/') ? schemesBaseUrl : `${schemesBaseUrl}/`;
  const manifestEntries = Array.isArray(manifest.schemes) ? manifest.schemes : [];

  const schemes = await Promise.all(
    manifestEntries.map(async (entry) => {
      if (!entry.file || entry.file === 'schema_template.json' || entry.file === 'source_audit_manifest.json') {
        throw new Error(`Invalid production scheme file in manifest: ${String(entry.file)}`);
      }
      return fetchJson(`${base}${entry.file}`);
    })
  );

  return { manifest, schemes, fieldCatalog };
}

export function createSchemeAdapter({ schemes, fieldCatalog, manifest = null }) {
  if (!Array.isArray(schemes)) {
    throw new TypeError('createSchemeAdapter requires a schemes array.');
  }

  const validator = createFieldValidator(fieldCatalog);
  const manifestById = new Map(
    (manifest && Array.isArray(manifest.schemes) ? manifest.schemes : []).map((entry) => [
      entry.scheme_id,
      entry,
    ])
  );

  const productionSchemes = schemes.filter(
    (s) => s && typeof s === 'object' && typeof s.id === 'string' && s.eligibility
  );
  const schemeById = new Map(productionSchemes.map((s) => [s.id, s]));

  function enrichResult(raw, locale = 'en') {
    const manifestMeta = manifestById.get(raw.scheme_id) || null;
    const displayName = resolveLocalizedText(raw.localized_names, locale, raw.name || raw.scheme_id);
    const rootClause = Array.isArray(raw.clause_results) ? raw.clause_results[0] : null;
    const effectiveFailedRules = rootClause
      ? Array.from(new Set(extractEffectiveFailedRules(rootClause)))
      : [...(raw.failed_rules || [])];

    const missingFieldDetails = (raw.missing_fields || []).map((field) => {
      const def = validator.getFieldDef(field);
      const labelInfo = validator.getFieldLabel(field, locale) || {
        text: field,
        locale: 'en',
        isFallback: locale !== 'en',
      };
      return {
        field,
        label: labelInfo.text,
        labelLocale: labelInfo.locale,
        isFallbackLabel: labelInfo.isFallback,
        valueType: def?.value_type || null,
        allowedValues: def?.allowed_values ? [...def.allowed_values] : null,
        min: typeof def?.min === 'number' ? def.min : null,
        questionPrompt: def?.question_prompt || null,
      };
    });

    const primarySourceUrl =
      manifestMeta?.official_source_url ||
      (Array.isArray(raw.sources) && raw.sources[0]?.url) ||
      null;

    return {
      // Canonical M3 fields preserved verbatim
      ...raw,
      // Adapter enrichments for M2 & M4
      uiStatus: mapStatusToUiStatus(raw.status),
      displayName: displayName.text,
      displayNameLocale: displayName.locale,
      isFallbackName: displayName.isFallback,
      isVerified: raw.verification_status === 'verified',
      primarySourceUrl,
      effectiveFailedRules,
      missingFieldDetails,
    };
  }

  return Object.freeze({
    getSchemes() {
      return [...productionSchemes];
    },
    getSchemeById(schemeId) {
      return schemeById.get(schemeId) || null;
    },
    getValidator() {
      return validator;
    },
    evaluateOne(schemeId, profile = {}, { locale = 'en' } = {}) {
      const scheme = schemeById.get(schemeId);
      if (!scheme) {
        throw new Error(`Unknown scheme_id: "${String(schemeId)}"`);
      }
      const raw = evaluateScheme(scheme, profile);
      return enrichResult(raw, locale);
    },
    evaluateAll(profile = {}, { query = '', locale = 'en' } = {}) {
      const ranked = rankAndFilterSchemes(productionSchemes, profile, query);
      return ranked.map((raw) => enrichResult(raw, locale));
    },
    getPriorityMissingFields(results, { locale = 'en', limit = 5 } = {}) {
      const counts = new Map();
      for (const item of results || []) {
        if (item.status !== 'unknown') continue;
        for (const field of item.missing_fields || []) {
          counts.set(field, (counts.get(field) || 0) + 1);
        }
      }
      return Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, limit)
        .map(([field, schemeCount]) => {
          const def = validator.getFieldDef(field);
          const labelInfo = validator.getFieldLabel(field, locale) || {
            text: field,
            locale: 'en',
            isFallback: locale !== 'en',
          };
          return {
            field,
            schemeCount,
            label: labelInfo.text,
            valueType: def?.value_type || null,
            allowedValues: def?.allowed_values ? [...def.allowed_values] : null,
            questionPrompt: def?.question_prompt || null,
          };
        });
    },
  });
}
