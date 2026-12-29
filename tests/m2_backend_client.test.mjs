import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  BackendClientError,
  createBackendClient,
  extractCatalogProfilePatch,
} from '../runtime/backend_client.js';
import { createFieldValidator } from '../runtime/profile_validator.js';

const fieldCatalog = JSON.parse(
  fs.readFileSync(path.resolve('data/field_labels.json'), 'utf8')
);
const validator = createFieldValidator(fieldCatalog);
const TEST_BASE_URL = 'https:' + '//api.haqmera.example';

function makeJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test('createProfile blocks persistence without strict consent_given === true', async () => {
  let called = false;
  const client = createBackendClient({
    baseUrl: TEST_BASE_URL,
    fetchImpl: async () => {
      called = true;
      return makeJsonResponse({}, 200);
    },
  });

  await assert.rejects(
    () => client.createProfile({ age: 28, consent_given: false }),
    (err) => err instanceof BackendClientError && err.code === 'consent_required'
  );
  await assert.rejects(
    () => client.createProfile({ age: 28, consent_given: 'true' }),
    (err) => err instanceof BackendClientError && err.code === 'consent_required'
  );
  assert.equal(called, false);
});

test('authenticated profile operations send Bearer token via header only and respect endpoints', async () => {
  const requests = [];
  const client = createBackendClient({
    baseUrl: `${TEST_BASE_URL}/`,
    getAuthToken: () => 'secret-jwt-token-123',
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return makeJsonResponse({ ok: true }, 200);
    },
  });

  await client.createProfile({ age: 30, state: 'West Bengal', consent_given: true });
  await client.getProfile('user-42');
  await client.recordConsent('user-42', { consent_type: 'notifications', granted: true });
  await client.updatePreferences('user-42', {
    opt_in: true,
    channel: 'sms',
    preferred_language: 'bn',
  });
  await client.deleteProfile('user-42');

  assert.equal(requests.length, 5);
  assert.equal(requests[0].url, `${TEST_BASE_URL}/api/profiles`);
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer secret-jwt-token-123');
  assert.equal(requests[1].url, `${TEST_BASE_URL}/api/profiles/user-42`);
  assert.equal(requests[2].url, `${TEST_BASE_URL}/api/profiles/user-42/consent`);
  assert.equal(requests[3].url, `${TEST_BASE_URL}/api/profiles/user-42/preferences`);
  assert.equal(requests[4].init.method, 'DELETE');
  for (const r of requests) {
    assert.ok(!r.url.includes('secret-jwt-token-123'));
  }
});

test('getMonitoringUpdates enforces verifiedOnly defense-in-depth filter', async () => {
  const client = createBackendClient({
    baseUrl: TEST_BASE_URL,
    fetchImpl: async () =>
      makeJsonResponse({
        updates: [
          { scheme_id: 'lakshmir_bhandar_v1', verification_status: 'verified', version: 2 },
          { scheme_id: 'unverified_scrape', verification_status: 'unverified', version: 1 },
          { scheme_id: 'rejected_scrape', verification_status: 'rejected', version: 1 },
        ],
      }),
  });

  const verified = await client.getMonitoringUpdates();
  assert.equal(verified.length, 1);
  assert.equal(verified[0].scheme_id, 'lakshmir_bhandar_v1');

  const all = await client.getMonitoringUpdates({ verifiedOnly: false });
  assert.equal(all.length, 3);
});

test('extractCatalogProfilePatch bridges M3 ProfileOutput safely into field_labels.json', () => {
  const m3Profile = {
    user_id: '11111111-1111-1111-1111-111111111111',
    age: 26,
    state: 'west_bengal',
    district: 'Kolkata',
    annual_family_income: '120000.00',
    education_level: null,
    areas_of_interest: ['education'],
    preferred_language: 'bn',
    consent_given: true,
    notification_opt_in: false,
  };

  const { patch, preferredLanguage, ignoredFields } = extractCatalogProfilePatch(
    m3Profile,
    validator
  );

  assert.equal(patch.age, 26);
  assert.equal(patch.annual_family_income, 120000);
  assert.equal('education_level' in patch, false);
  assert.equal('district' in patch, false);
  assert.equal('preferred_language' in patch, false);
  assert.equal(preferredLanguage, 'bn');
  assert.ok(ignoredFields.includes('district'));
  assert.ok(ignoredFields.includes('user_id'));
});
