export function collectEligibilityFields(rule, fields = new Set()) {
  if (rule.field) fields.add(rule.field);

  for (const child of [...(rule.all ?? []), ...(rule.any ?? [])]) {
    collectEligibilityFields(child, fields);
  }

  if (rule.not) collectEligibilityFields(rule.not, fields);

  return fields;
}

export function searchSchemes(schemes, query) {
  const term = query.trim().normalize('NFC').toLowerCase();
  if (!term) return schemes;

  return schemes.filter(scheme => [
    ...Object.values(scheme.localized_names ?? {}),
    ...(scheme.aliases ?? []),
    scheme.category,
    scheme.benefits_summary,
    ...Object.values(scheme.localized_benefits_summary ?? {}),
  ].some(value => value?.normalize('NFC').toLowerCase().includes(term)));
}
