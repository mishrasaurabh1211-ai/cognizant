// Invoked by test_m1_m2_integration.py; cannot target a real deployment.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { bootHaqMeraRuntime, createBackendClient } from '../runtime/index.js';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const cfg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
assert.match(cfg.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
const user = createBackendClient({ baseUrl: cfg.baseUrl, getAuthToken: () => cfg.token });
const other = createBackendClient({ baseUrl: cfg.baseUrl, getAuthToken: () => cfg.otherToken });
const noAuth = createBackendClient({ baseUrl: cfg.baseUrl });
const failStatus = (promise, status) => assert.rejects(promise, (e) => e.status === status);
const schemeId = 'atal_pension_yojana_v1';

async function api(route, { method = 'GET', token, body, status = 200 } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const result = await fetch(cfg.baseUrl + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal(result.status, status, `${method} ${route}: unexpected HTTP status`);
  return result.status === 204 ? null : result.json();
}

let planned, received, rt, confirmation = false;
const confirmedActions = [];
const mutations = [];
const fixtureLlm = {
  router: 'fixture-only',
  model: 'deterministic-test',
  async complete({ messages }) {
    if (planned) {
      const toolCall = planned;
      planned = null;
      return { text: '', toolCalls: [toolCall] };
    }
    const tool = messages.filter((m) => m.role === 'tool').at(-1);
    if (tool) received = JSON.parse(tool.content);
    return { text: 'Synthetic integration test complete.', toolCalls: [] };
  },
};
async function fixtureFetch(url, init) {
  const address = String(url);
  if (address.startsWith(cfg.baseUrl + '/')) {
    if (['POST', 'PUT', 'DELETE'].includes(init?.method)) {
      mutations.push({ method: init.method, body: init.body ? JSON.parse(init.body) : null });
    }
    return fetch(address, init);
  }
  // Read ONLY the checked-in, local data fixtures, with no external network fallback.
  const local = path.resolve(String(url).replace(/^\.\.\//, ''));
  assert.ok(local.startsWith(path.resolve('data') + path.sep));
  const data = JSON.parse(await fs.readFile(local, 'utf8'));
  return { ok: true, status: 200, json: async () => data };
}
let count = 0;
async function tool(name, args, message, expectation = true) {
  received = undefined;
  planned = { id: `fixture-${++count}`, name, arguments: args };
  const result = await rt.agent.sendMessage(message);
  assert.equal(result.ok, true, 'Runtime failed to complete scripted turn');
  assert.ok(received, 'Runtime did not return expected tool result');
  assert.equal(received.ok, expectation, `${name}/${args.action}: ${received.code || 'unexpected result'}`);
  return received;
}
const profile = (args, message, ok) => tool('website_manage_profile', args, message, ok);
const monitoring = (args, message) => tool('website_get_monitoring_updates', args, message);
const pass = (name) => console.log(`PASS: ${name}`);
const prefs = { action: 'update_preferences', notification_opt_in: true, channel: 'web', preferred_language: 'bn' };

try {
  rt = await bootHaqMeraRuntime({
    backendBaseUrl: cfg.baseUrl,
    getAuthToken: () => cfg.token,
    getUserId: () => cfg.userId,
    fetchImpl: fixtureFetch,
    llmClient: fixtureLlm,
    profileConsentHandler: async (request) => {
      confirmedActions.push({ toolAction: request.toolAction, payload: request.payload });
      if (confirmation === 'cancel') {
        rt.controller.resetConversation();
        return true;
      }
      return confirmation;
    },
  });
  rt.controller.patchProfile({ age: 30, state: 'west_bengal', annual_family_income: 12345.67 });
  const status = await user.getMonitoringStatus();
  assert.equal(status.enabled, true);
  assert.equal(status.enrichment_available, true);
  assert.equal(status.pending_updates, 10);
  const staged = (await api('/api/monitoring/updates?verified_only=false', { token: cfg.reviewerToken })).updates;
  assert.equal(staged.length, 10);
  for (const update of staged) {
    assert.equal(update.verification_status, 'unverified');
    assert.equal(update.verified_by, null);
    assert.equal(update.extracted_payload.extraction_mode, 'deterministic_fallback');
    assert.equal(update.extracted_payload.application_deadline, '2030-01-01');
    assert.deepEqual(Object.keys(update.localized_summary).sort(), ['bn', 'en', 'hi']);
  }
  assert.equal((await api('/api/monitoring/updates?verified_only=false', { token: cfg.token, status: 403 })).detail, 'Reviewer role required.');
  assert.deepEqual((await monitoring({ action: 'list_updates' }, 'Show verified updates')).updates, []);
  assert.deepEqual(await user.getSchemeHistory(schemeId), { scheme_id: schemeId, history: [] });
  pass('Actual scheduler invokes M2 extraction and M3 verification gate');

  await failStatus(noAuth.getProfile(cfg.userId), 401);
  await failStatus(other.getProfile(cfg.userId), 403);
  pass('Bearer authentication and cross-user ownership');

  const create = { action: 'create', consent_given: true, preferred_language: 'bn' };
  assert.equal((await profile(create, 'Save my profile', false)).code, 'consent_denied');
  confirmation = 'false'; // String truthiness must NOT equal explicit consent.
  assert.equal((await profile(create, 'Save my profile', false)).code, 'invalid_consent_confirmation');
  assert.equal(mutations.length, 0);
  await failStatus(user.getProfile(cfg.userId), 404);
  confirmation = true;
  await profile(create, 'Save my profile');
  const created = await user.getProfile(cfg.userId);
  assert.equal(created.user_id, cfg.userId);
  assert.equal(created.consent_given, true);
  assert.equal(created.notification_opt_in, false);
  assert.equal(created.annual_family_income, '12345.67');
  assert.equal(confirmedActions.at(-1).payload.notification_opt_in, false);
  pass('Strict trusted consent and real profile creation');

  rt.controller.resetSession();
  await profile({ action: 'retrieve' }, 'Load my saved profile');
  assert.equal(rt.controller.getState().profile.age, 30);
  assert.equal(rt.controller.getState().profile.annual_family_income, 12345.67);
  assert.equal(rt.controller.getState().uiLocale, 'bn');
  pass('Real profile hydration, Decimal conversion and Bengali locale');

  assert.equal((await profile(prefs, 'Enable notifications', false)).code, 'forbidden');
  await profile({ action: 'record_consent', consent_type: 'notifications', granted: true }, 'Give notification consent');
  await profile(prefs, 'Enable notifications');
  assert.equal((await user.getPreferences(cfg.userId)).opt_in, true);
  assert.deepEqual((await monitoring({ action: 'get_matches' }, 'Show my matches')).matches, []);
  pass('Separate notification consent and no matches for unverified updates');

  rt.controller.patchProfile({ age: 31 }, { source: 'manual' });
  await profile({ action: 'update', notification_opt_in: false, consent_given: false }, 'Change my age');
  assert.equal(mutations.at(-1).method, 'PUT');
  assert.ok(!('consent_given' in mutations.at(-1).body));
  assert.ok(!('notification_opt_in' in mutations.at(-1).body));
  assert.equal((await user.getProfile(cfg.userId)).age, 31);
  assert.equal((await user.getPreferences(cfg.userId)).opt_in, true);
  pass('Ordinary runtime update preserves persisted consent and preferences');

  const decision = {
    decision: 'verified',
    scheme: {
      id: schemeId,
      eligibility: { all: [{ id: 'age-fixture', field: 'age', op: 'gte', value: 18, evidence_ref: 'synthetic' }] },
      sources: [{ ref_id: 'synthetic', url: 'https://example.invalid/test-only' }],
    },
    localized_summary: { en: 'Synthetic verified test', hi: 'परीक्षण', bn: 'পরীক্ষা' },
  };
  const verifyUrl = `/api/monitoring/updates/${schemeId}/1/verify`;
  await api(verifyUrl, { method: 'POST', token: cfg.token, body: decision, status: 403 });
  const verified = await api(verifyUrl, { method: 'POST', token: cfg.reviewerToken, body: decision });
  assert.equal(verified.update.verification_status, 'verified');
  assert.equal(verified.update.verified_by, cfg.reviewerId);
  assert.equal(verified.matching.matching_failures, 0);
  const updates = (await monitoring({ action: 'list_updates' }, 'Show verified updates')).updates;
  assert.equal(updates.length, 1);
  assert.equal(updates[0].scheme_id, schemeId);
  assert.ok(updates[0].source_url && updates[0].last_verified);
  assert.equal((await monitoring({ action: 'get_history', scheme_id: schemeId }, 'Show scheme history')).history.history.length, 1);
  const matches = (await monitoring({ action: 'get_matches' }, 'Show my matches')).matches;
  assert.equal(matches.length, 1);
  assert.equal(matches[0].status, 'eligible');
  assert.equal(matches[0].scheme_id, schemeId);
  assert.equal(matches[0].verified_by, cfg.reviewerId);
  assert.ok(matches[0].matched_rules.includes('age-fixture'));
  pass('Reviewer promotion, public history, and real M3 eligibility matching');

  await user.updateProfile(cfg.userId, { age: null });
  assert.deepEqual(await user.getMatchingResults({ userId: cfg.userId }), []);
  await user.updateProfile(cfg.userId, { age: 10 });
  assert.deepEqual(await user.getMatchingResults({ userId: cfg.userId }), []);
  await user.updateProfile(cfg.userId, { age: 31 });
  assert.equal((await user.getMatchingResults({ userId: cfg.userId })).length, 1);
  await failStatus(other.getMatchingResults({ userId: cfg.userId }), 403);
  pass('Unknown/ineligible users produce no match; ownership enforced');

  const beforeCancellation = mutations.length;
  confirmation = 'cancel';
  planned = { id: 'stale-delete', name: 'website_manage_profile', arguments: { action: 'delete' } };
  const cancelled = await rt.agent.sendMessage('Delete my profile');
  assert.equal(cancelled.ok, false);
  assert.ok(cancelled.cancelled || cancelled.stale);
  assert.equal(mutations.length, beforeCancellation);
  assert.equal((await user.getProfile(cfg.userId)).age, 31);
  pass('Cancel or reset during confirmation prevents destructive HTTP request');

  confirmation = false;
  const before = mutations.length;
  assert.equal((await profile({ action: 'delete' }, 'Delete my profile', false)).code, 'consent_denied');
  assert.equal(mutations.length, before);
  confirmation = true;
  await profile({ action: 'record_consent', consent_type: 'profile_storage', granted: false }, 'Revoke storage consent');
  await failStatus(user.getProfile(cfg.userId), 403);
  assert.deepEqual(await user.getMatchingResults({ userId: cfg.userId }), []);
  assert.equal((await profile({ action: 'retrieve' }, 'Load my saved profile', false)).code, 'forbidden');
  await profile({ action: 'delete' }, 'Delete my profile');
  await failStatus(user.getProfile(cfg.userId), 404);
  pass('Revocation, denied deletion, confirmed deletion and match cleanup');

  const rerun = await api('/api/monitoring/run', { method: 'POST', token: cfg.reviewerToken });
  assert.equal(rerun.unchanged, 10);
  assert.equal(rerun.staged, 0);
  assert.equal((await user.getSchemeHistory(schemeId)).history.length, 1);
  pass('Identical synthetic notices deduplicate across scheduler and manual run');
} finally {
  rt?.destroy();
}
