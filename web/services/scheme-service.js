export { evaluateScheme } from '../../runtime/eligibility_engine.js';
const registry = new URL('../../data/schemes/', import.meta.url);

async function loadJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Scheme registry request failed (${response.status})`);
  return response.json();
}

export async function loadSchemes() {
  const manifest = await loadJson(new URL('source_audit_manifest.json', registry));
  return Promise.all(manifest.schemes.map(async entry => ({
    ...await loadJson(new URL(entry.file, registry)),
    sourceUrl: entry.official_source_url,
  })));
}

export function searchSchemes(schemes, query) {
  const term = query.trim().normalize('NFC').toLowerCase();
  if (!term) return schemes;
  return schemes.filter(scheme => [
    ...Object.values(scheme.localized_names),
    ...(scheme.aliases ?? []),
    scheme.category,
    scheme.benefits_summary,
  ].some(value => value?.normalize('NFC').toLowerCase().includes(term)));
}
