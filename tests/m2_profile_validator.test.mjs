import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createFieldValidator, validateFieldValue, validateProfilePatch } from '../runtime/profile_validator.js';

const fieldCatalog = JSON.parse(fs.readFileSync('data/field_labels.json', 'utf8'));
const validator = createFieldValidator(fieldCatalog);

test('loads all 41 canonical fields from data/field_labels.json', () => {
  assert.equal(validator.getAllowedFields().length, 41);
  assert.equal(validator.hasField('age'), true);
  assert.equal(validator.hasField('aadhaar_number'), false);
});

test('preserves numeric 0 and boolean false as valid values', () => {
  const zeroAge = validator.validateField('age', 0);
  assert.deepEqual(zeroAge, { ok: true, field: 'age', value: 0 });

  const negZero = validator.validateField('age', -0);
  assert.equal(Object.is(negZero.value, 0), true);

  const falseBool = validator.validateField('already_enrolled_apy', false);
  assert.deepEqual(falseBool, { ok: true, field: 'already_enrolled_apy', value: false });
});

test('rejects strict type mismatches, negative numbers below min, and string booleans', () => {
  assert.equal(validator.validateField('age', -1).code, 'below_min');
  assert.equal(validator.validateField('age', '25').code, 'invalid_type');
  assert.equal(validator.validateField('age', Number.NaN).code, 'invalid_type');
  assert.equal(validator.validateField('already_enrolled_apy', 'false').code, 'invalid_type');
  assert.equal(validator.validateField('age', null).code, 'null_or_undefined');
});

test('normalizes valid enum values and rejects invalid ones', () => {
  const res = validator.validateField('gender', '  Female ');
  assert.deepEqual(res, { ok: true, field: 'gender', value: 'female' });

  const bad = validator.validateField('gender', 'unknown_val');
  assert.equal(bad.code, 'invalid_enum');
  assert.ok(bad.allowedValues.includes('female'));
});

test('validatePatch separates accepted fields from rejected/PII fields atomically', () => {
  const res = validateProfilePatch(
    {
      age: 35,
      gender: 'FEMALE',
      already_enrolled_apy: false,
      aadhaar: '000000000000',
      education_level: 'Graduate',
    },
    fieldCatalog
  );

  assert.equal(res.ok, false);
  assert.equal(res.partial, true);
  assert.deepEqual(res.accepted, {
    age: 35,
    gender: 'female',
    already_enrolled_apy: false,
  });
  assert.equal(res.rejected.length, 2);
  assert.deepEqual(
    res.rejected.map((r) => [r.field, r.code]),
    [
      ['aadhaar', 'unknown_field'],
      ['education_level', 'invalid_type'],
    ]
  );
});

test('returns localized labels across en/hi/bn with safe fallback', () => {
  const hi = validator.getFieldLabel('education_level', 'hi');
  const bn = validator.getFieldLabel('education_level', 'bn');
  const fallback = validator.getFieldLabel('education_level', 'fr');

  assert.equal(hi.isFallback, false);
  assert.equal(bn.isFallback, false);
  assert.equal(hi.text.includes('?'), false);
  assert.equal(bn.text.includes('?'), false);
  assert.equal(fallback.locale, 'en');
  assert.equal(fallback.isFallback, false);
});

test('every field in catalog accepts at least one valid sample value', () => {
  for (const field of validator.getAllowedFields()) {
    const def = validator.getFieldDef(field);
    const sample =
      def.value_type === 'boolean'
        ? false
        : def.value_type === 'number'
          ? def.min ?? 0
          : def.allowed_values[0];
    const res = validateFieldValue(field, sample, fieldCatalog);
    assert.equal(res.ok, true, `Expected valid sample for ${field}`);
  }
});
