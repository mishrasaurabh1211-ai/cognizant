/**
 * Schema-driven citizen profile validator backed by data/field_labels.json.
 * Pure ESM (browser + Node compatible, zero external dependencies).
 */

const SUPPORTED_LOCALES = new Set(['en', 'hi', 'bn']);

function normalizeCatalog(catalog) {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) {
    throw new TypeError('fieldCatalog must be an object (either field_labels.json root or its .fields map).');
  }
  const fields = catalog.fields && typeof catalog.fields === 'object' && !Array.isArray(catalog.fields)
    ? catalog.fields
    : catalog;
  return fields;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validates a single profile field value against its definition in field_labels.json.
 * Preserves numeric 0 and boolean false; rejects null/undefined/unknown keys.
 */
export function validateFieldValue(field, value, fieldCatalog) {
  const fields = normalizeCatalog(fieldCatalog);

  if (typeof field !== 'string' || !Object.prototype.hasOwnProperty.call(fields, field)) {
    return {
      ok: false,
      field,
      code: 'unknown_field',
      message: `Field "${String(field)}" is not in the canonical eligibility catalog.`,
    };
  }

  if (value === null || value === undefined) {
    return {
      ok: false,
      field,
      code: 'null_or_undefined',
      message: `Field "${field}" cannot be null or undefined; use clearProfileField() to unset.`,
    };
  }

  const def = fields[field];
  const valueType = def.value_type;

  if (valueType === 'boolean') {
    if (typeof value !== 'boolean') {
      return {
        ok: false,
        field,
        code: 'invalid_type',
        expectedType: 'boolean',
        message: `Field "${field}" must be a boolean (true or false).`,
      };
    }
    return { ok: true, field, value };
  }

  if (valueType === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return {
        ok: false,
        field,
        code: 'invalid_type',
        expectedType: 'number',
        message: `Field "${field}" must be a finite number.`,
      };
    }
    const normalized = Object.is(value, -0) ? 0 : value;
    if (typeof def.min === 'number' && normalized < def.min) {
      return {
        ok: false,
        field,
        code: 'below_min',
        min: def.min,
        message: `Field "${field}" must be at least ${def.min}.`,
      };
    }
    if (typeof def.max === 'number' && normalized > def.max) {
      return {
        ok: false,
        field,
        code: 'above_max',
        max: def.max,
        message: `Field "${field}" must be at most ${def.max}.`,
      };
    }
    return { ok: true, field, value: normalized };
  }

  if (valueType === 'enum') {
    if (typeof value !== 'string') {
      return {
        ok: false,
        field,
        code: 'invalid_type',
        expectedType: 'enum',
        allowedValues: [...(def.allowed_values || [])],
        message: `Field "${field}" must be a string matching one of the allowed values.`,
      };
    }
    const trimmed = value.trim();
    const allowed = Array.isArray(def.allowed_values) ? def.allowed_values : [];
    const lookup = new Map(allowed.map((entry) => [String(entry).toLowerCase(), entry]));
    const canonical = lookup.get(trimmed.toLowerCase());
    if (canonical === undefined) {
      return {
        ok: false,
        field,
        code: 'invalid_enum',
        allowedValues: [...allowed],
        message: `Field "${field}" must be one of: ${allowed.join(', ')}.`,
      };
    }
    return { ok: true, field, value: canonical };
  }

  return {
    ok: false,
    field,
    code: 'unsupported_schema_type',
    message: `Unsupported value_type "${String(valueType)}" for field "${field}".`,
  };
}

/**
 * Validates a batch patch object.
 * Splits incoming keys into `accepted` (normalized values) and `rejected` (structured errors)
 * without mutating any existing profile state.
 */
export function validateProfilePatch(patch, fieldCatalog) {
  const fields = normalizeCatalog(fieldCatalog);

  if (!isPlainObject(patch)) {
    return {
      ok: false,
      partial: false,
      accepted: {},
      rejected: [
        {
          field: null,
          code: 'invalid_patch',
          message: 'Profile patch must be a plain object.',
        },
      ],
    };
  }

  const accepted = {};
  const rejected = [];

  for (const [field, value] of Object.entries(patch)) {
    const res = validateFieldValue(field, value, fields);
    if (res.ok) {
      accepted[field] = res.value;
    } else {
      const { ok: _ok, ...errorDetail } = res;
      rejected.push(errorDetail);
    }
  }

  const acceptedCount = Object.keys(accepted).length;
  return {
    ok: rejected.length === 0,
    partial: acceptedCount > 0 && rejected.length > 0,
    accepted,
    rejected,
  };
}

/**
 * Factory binding a loaded field_labels.json catalog to convenient helper methods
 * shared by the M2 controller, agent runtime, and M4 UI.
 */
export function createFieldValidator(fieldCatalog) {
  const fields = normalizeCatalog(fieldCatalog);
  const allowedFields = Object.freeze(Object.keys(fields));

  return Object.freeze({
    getAllowedFields() {
      return allowedFields;
    },
    hasField(field) {
      return typeof field === 'string' && Object.prototype.hasOwnProperty.call(fields, field);
    },
    getFieldDef(field) {
      return this.hasField(field) ? fields[field] : null;
    },
    getFieldLabel(field, locale = 'en') {
      const def = this.getFieldDef(field);
      if (!def || !def.label) return null;
      const target = SUPPORTED_LOCALES.has(locale) ? locale : 'en';
      const localized = def.label[target];
      if (typeof localized === 'string' && localized.trim()) {
        return { text: localized, locale: target, isFallback: false };
      }
      return { text: def.label.en || field, locale: 'en', isFallback: target !== 'en' };
    },
    getQuestionPrompt(field) {
      const def = this.getFieldDef(field);
      return def ? def.question_prompt || null : null;
    },
    validateField(field, value) {
      return validateFieldValue(field, value, fields);
    },
    validatePatch(patch) {
      return validateProfilePatch(patch, fields);
    },
  });
}
