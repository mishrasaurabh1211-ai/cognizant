import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  bootHaqMeraRuntime,
  createBackendClient,
} from '../runtime/index.js';

const TEST_API = 'https:' + '//api.haqmera.example';
const TEST_GOV = 'https:' + '//socialsecurity.wb.gov.in';

function createLocalFetch(baseDir = process.cwd()) {
  return async (url) => {
    const cleanRel = url.replace(/^\.\.\//, '');
    const fullPath = path.resolve(baseDir, cleanRel);
    if (!fs.existsSync(fullPath)) {
      return { ok: false, status: 404, async json() { return {}; } };
    }
    const data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    return { ok: true, status: 200, async json() { return data; } };
  };
}

function makeJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function createScriptedLlm(steps) {
  let idx = 0;
  return {
    router: 'scripted-test',
    model: 'mock-v1',
    async complete({ messages }) {
      const step = steps[idx++];
      if (typeof step === 'function') return step(messages);
      return step || { text: 'Done.', toolCalls: [] };
    },
  };
}

test('website_manage_profile blocks create when consent is declined and preserves stateless mode', async () => {
  let backendCalled = false;
  const backendClient = createBackendClient({
    baseUrl: TEST_API,
    fetchImpl: async () => {
      backendCalled = true;
      return makeJsonResponse({ updated_at: '2026-12-24T12:00:00Z' }, 201);
    },
  });

  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    backendClient,
    profileConsentHandler: async () => false,
    llmClient: createScriptedLlm([
      {
        text: '',
        toolCalls: [{ id: 'tc1', name: 'website_manage_profile', arguments: { action: 'create', consent_given: true } }],
      },
      (messages) => {
        const toolMsg = messages.find((m) => m.role === 'tool');
        const parsed = JSON.parse(toolMsg.content);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.code, 'consent_denied');
        assert.equal(parsed.statelessFallback, true);
        return { text: 'No problem, continuing without storing a profile.', toolCalls: [] };
      },
    ]),
  });

  const res = await rt.agent.sendMessage('Please save my profile');
  assert.equal(res.ok, true);
  assert.equal(backendCalled, false);
  assert.equal(res.trace.consentDecisions.length, 1);
  assert.equal(res.trace.consentDecisions[0].granted, false);
  rt.destroy();
});

test('website_manage_profile retrieves consented profile, hydrates catalog fields, and updates locale', async () => {
  const backendClient = createBackendClient({
    baseUrl: TEST_API,
    getAuthToken: () => 'jwt-token-xyz',
    fetchImpl: async (url) => {
      assert.equal(url, `${TEST_API}/api/profiles/user-99`);
      return makeJsonResponse({
        user_id: 'user-99',
        age: 32,
        state: 'west_bengal',
        district: 'Kolkata',
        annual_family_income: '95000.00',
        preferred_language: 'bn',
        consent_given: true,
        notification_opt_in: true,
      });
    },
  });

  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    backendClient,
    getUserId: () => 'user-99',
    llmClient: createScriptedLlm([
      {
        text: '',
        toolCalls: [{ id: 'tc1', name: 'website_manage_profile', arguments: { action: 'retrieve' } }],
      },
      { text: 'Loaded your profile.', toolCalls: [] },
    ]),
  });

  const res = await rt.agent.sendMessage('Load my saved profile');
  assert.equal(res.ok, true);
  const state = rt.controller.getState();
  assert.equal(state.profile.age, 32);
  assert.equal(state.profile.annual_family_income, 95000);
  assert.equal('district' in state.profile, false);
  assert.equal(state.uiLocale, 'bn');
  assert.ok(!JSON.stringify(res.trace).includes('jwt-token-xyz'));
  assert.ok(!JSON.stringify(res.trace).includes('Kolkata'));
  rt.destroy();
});

test('website_get_monitoring_updates surfaces only verified updates and eligible matches', async () => {
  const backendClient = createBackendClient({
    baseUrl: TEST_API,
    fetchImpl: async (url) => {
      if (url.includes('/api/monitoring/updates')) {
        return makeJsonResponse({
          updates: [
            {
              scheme_id: 'lakshmir_bhandar_v1',
              change_type: 'benefit_change',
              version: 2,
              verification_status: 'verified',
              source_url: TEST_GOV,
              last_verified: '2026-12-24T10:00:00Z',
              localized_summary: { en: 'Monthly benefit updated.' },
            },
            {
              scheme_id: 'rumor_scheme',
              change_type: 'new_scheme',
              version: 1,
              verification_status: 'unverified',
              source_url: TEST_GOV,
            },
          ],
        });
      }
      if (url.includes('/api/matching/results')) {
        return makeJsonResponse({
          results: [
            {
              scheme_id: 'lakshmir_bhandar_v1',
              status: 'eligible',
              source_url: TEST_GOV,
              last_verified: '2026-12-24T10:00:00Z',
              verified_by: 'm3',
            },
            {
              scheme_id: 'pm_kisan_v1',
              status: 'unknown',
              source_url: TEST_GOV,
            },
          ],
        });
      }
      return makeJsonResponse({}, 404);
    },
  });

  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    backendClient,
    getUserId: () => 'user-99',
    llmClient: createScriptedLlm([
      {
        text: '',
        toolCalls: [
          { id: 'tc1', name: 'website_get_monitoring_updates', arguments: { action: 'list_updates' } },
          { id: 'tc2', name: 'website_get_monitoring_updates', arguments: { action: 'get_matches' } },
        ],
      },
      (messages) => {
        const toolOutputs = messages
          .filter((m) => m.role === 'tool')
          .map((m) => JSON.parse(m.content));
        assert.equal(toolOutputs[0].updates.length, 1);
        assert.equal(toolOutputs[0].updates[0].scheme_id, 'lakshmir_bhandar_v1');
        assert.equal(toolOutputs[1].matches.length, 1);
        assert.equal(toolOutputs[1].matches[0].status, 'eligible');
        return { text: 'Lakshmir Bhandar has a verified benefit update.', toolCalls: [] };
      },
    ]),
  });

  const res = await rt.agent.sendMessage('Any new verified scheme updates for me?');
  assert.equal(res.ok, true);
  assert.ok(res.trace.toolsCalled.includes('website_get_monitoring_updates'));
  rt.destroy();
});

test('profile and monitoring tools degrade gracefully when backend is not configured', async () => {
  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    llmClient: createScriptedLlm([
      {
        text: '',
        toolCalls: [{ id: 'tc1', name: 'website_get_monitoring_updates', arguments: { action: 'list_updates' } }],
      },
      (messages) => {
        const parsed = JSON.parse(messages.find((m) => m.role === 'tool').content);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.code, 'backend_not_configured');
        return { text: 'Backend monitoring is offline right now.', toolCalls: [] };
      },
    ]),
  });

  const res = await rt.agent.sendMessage('Check scheme updates');
  assert.equal(res.ok, true);
  rt.destroy();
});

test('website_manage_profile create fails closed when profileConsentHandler is absent even if model passes consent_given=true', async () => {
  let backendCalled = false;
  const backendClient = createBackendClient({
    baseUrl: TEST_API,
    fetchImpl: async () => {
      backendCalled = true;
      return makeJsonResponse({ updated_at: '2026-12-24T12:00:00Z' }, 201);
    },
  });

  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    backendClient,
    llmClient: createScriptedLlm([
      {
        text: '',
        toolCalls: [
          {
            id: 'tc1',
            name: 'website_manage_profile',
            arguments: { action: 'create', consent_given: true },
          },
        ],
      },
      (messages) => {
        const parsed = JSON.parse(messages.find((m) => m.role === 'tool').content);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.code, 'consent_handler_required');
        assert.equal(parsed.statelessFallback, true);
        return { text: 'Continuing without saving a profile.', toolCalls: [] };
      },
    ]),
  });

  const res = await rt.agent.sendMessage('Show me available schemes');
  assert.equal(res.ok, true);
  assert.equal(backendCalled, false);
  assert.equal(res.trace.consentDecisions.length, 1);
  assert.equal(res.trace.consentDecisions[0].granted, false);
  rt.destroy();
});

test('website_manage_profile retrieve refuses hydration and leaves session unchanged when consent_given is false', async () => {
  const backendClient = createBackendClient({
    baseUrl: TEST_API,
    getAuthToken: () => 'jwt-token-revoked',
    fetchImpl: async (url) => {
      assert.equal(url, `${TEST_API}/api/profiles/user-revoked`);
      return makeJsonResponse({
        user_id: 'user-revoked',
        age: 41,
        state: 'west_bengal',
        preferred_language: 'hi',
        consent_given: false,
        notification_opt_in: false,
      });
    },
  });

  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    initialLocale: 'en',
    backendClient,
    getUserId: () => 'user-revoked',
    llmClient: createScriptedLlm([
      {
        text: '',
        toolCalls: [
          {
            id: 'tc1',
            name: 'website_manage_profile',
            arguments: { action: 'retrieve' },
          },
        ],
      },
      (messages) => {
        const parsed = JSON.parse(messages.find((m) => m.role === 'tool').content);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.code, 'consent_required');
        assert.equal(parsed.consent_given, false);
        assert.equal(parsed.statelessFallback, true);
        return { text: 'Profile storage consent is not active; continuing statelessly.', toolCalls: [] };
      },
    ]),
  });

  const res = await rt.agent.sendMessage('Load my saved profile');
  assert.equal(res.ok, true);
  const state = rt.controller.getState();
  assert.deepEqual(state.profile, {});
  assert.equal(state.uiLocale, 'en');
  assert.equal(state.evaluationVersion, 0);
  assert.equal(res.trace.consentDecisions.length, 1);
  assert.equal(res.trace.consentDecisions[0].granted, false);
  const stableTrace = JSON.stringify(res.trace, (field, value) =>
    field === 'durationMs' || field === 'decidedAt' ? undefined : value
  );
  assert.doesNotMatch(stableTrace, /\b41\b/);
  rt.destroy();
});

test('website_manage_profile create requires strict === true from profileConsentHandler (rejects string "false")', async () => {
  let backendCalled = false;
  const backendClient = createBackendClient({
    baseUrl: TEST_API,
    fetchImpl: async () => {
      backendCalled = true;
      return makeJsonResponse({ updated_at: '2026-12-25T00:00:00Z' }, 201);
    },
  });

  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    backendClient,
    profileConsentHandler: async () => 'false',
    llmClient: createScriptedLlm([
      {
        text: '',
        toolCalls: [
          {
            id: 'tc1',
            name: 'website_manage_profile',
            arguments: { action: 'create', consent_given: true },
          },
        ],
      },
      (messages) => {
        const parsed = JSON.parse(messages.find((m) => m.role === 'tool').content);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.code, 'invalid_consent_confirmation');
        assert.equal(parsed.statelessFallback, true);
        return { text: 'Confirmation was invalid; nothing was saved.', toolCalls: [] };
      },
    ]),
  });

  const res = await rt.agent.sendMessage('Save my profile');
  assert.equal(res.ok, true);
  assert.equal(backendCalled, false);
  assert.equal(res.trace.consentDecisions.length, 1);
  assert.equal(res.trace.consentDecisions[0].granted, false);
  rt.destroy();
});

test('website_manage_profile fails closed on delete, record_consent, and update_preferences when handler is absent', async () => {
  const requests = [];
  const backendClient = createBackendClient({
    baseUrl: TEST_API,
    getAuthToken: () => 'jwt-token-guard',
    fetchImpl: async (url, init) => {
      requests.push({ url, method: init.method });
      return makeJsonResponse({ ok: true }, 200);
    },
  });

  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    backendClient,
    getUserId: () => 'user-42',
    llmClient: createScriptedLlm([
      {
        text: '',
        toolCalls: [
          { id: 'tc1', name: 'website_manage_profile', arguments: { action: 'delete' } },
          {
            id: 'tc2',
            name: 'website_manage_profile',
            arguments: { action: 'record_consent', consent_type: 'profile_storage', granted: false },
          },
          {
            id: 'tc3',
            name: 'website_manage_profile',
            arguments: { action: 'update_preferences', notification_opt_in: true, channel: 'sms' },
          },
        ],
      },
      (messages) => {
        const outputs = messages
          .filter((m) => m.role === 'tool')
          .map((m) => JSON.parse(m.content));
        assert.equal(outputs.length, 3);
        for (const out of outputs) {
          assert.equal(out.ok, false);
          assert.equal(out.code, 'consent_handler_required');
        }
        return { text: 'Blocked unauthorized profile changes.', toolCalls: [] };
      },
    ]),
  });

  const res = await rt.agent.sendMessage('Show me available schemes');
  assert.equal(res.ok, true);
  assert.equal(requests.length, 0);
  assert.equal(res.trace.consentDecisions.length, 3);
  assert.ok(res.trace.consentDecisions.every((d) => d.granted === false));
  rt.destroy();
});

test('website_manage_profile blocks delete, record_consent, and update_preferences on denied or malformed confirmations', async () => {
  const requests = [];
  const backendClient = createBackendClient({
    baseUrl: TEST_API,
    getAuthToken: () => 'jwt-token-guard',
    fetchImpl: async (url, init) => {
      requests.push({ url, method: init.method });
      return makeJsonResponse({ ok: true }, 200);
    },
  });

  const handlerResponses = [false, 'false', { approved: true }];
  let callIdx = 0;

  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    backendClient,
    getUserId: () => 'user-42',
    profileConsentHandler: async () => handlerResponses[callIdx++],
    llmClient: createScriptedLlm([
      {
        text: '',
        toolCalls: [
          { id: 'tc1', name: 'website_manage_profile', arguments: { action: 'delete' } },
          {
            id: 'tc2',
            name: 'website_manage_profile',
            arguments: { action: 'record_consent', consent_type: 'notifications', granted: true },
          },
          {
            id: 'tc3',
            name: 'website_manage_profile',
            arguments: { action: 'update_preferences', notification_opt_in: true },
          },
        ],
      },
      (messages) => {
        const outputs = messages
          .filter((m) => m.role === 'tool')
          .map((m) => JSON.parse(m.content));
        assert.equal(outputs[0].code, 'consent_denied');
        assert.equal(outputs[1].code, 'invalid_consent_confirmation');
        assert.equal(outputs[2].code, 'invalid_consent_confirmation');
        return { text: 'No changes were applied.', toolCalls: [] };
      },
    ]),
  });

  const res = await rt.agent.sendMessage('Modify my settings');
  assert.equal(res.ok, true);
  assert.equal(requests.length, 0);
  assert.equal(res.trace.consentDecisions.length, 3);
  assert.ok(res.trace.consentDecisions.every((d) => d.granted === false));
  rt.destroy();
});

test('website_manage_profile blocks state-changing requests when session or conversation resets during confirmation', async () => {
  let backendCalled = false;
  let handlerCalls = 0;
  const backendClient = createBackendClient({
    baseUrl: TEST_API,
    getAuthToken: () => 'jwt-token-stale',
    fetchImpl: async () => {
      backendCalled = true;
      return makeJsonResponse({ ok: true }, 200);
    },
  });

  let rt;
  rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    backendClient,
    getUserId: () => 'user-42',
    profileConsentHandler: async ({ toolAction }) => {
      handlerCalls += 1;
      if (toolAction === 'delete') {
        rt.controller.resetSession();
      } else {
        rt.controller.resetConversation();
      }
      return true;
    },
    llmClient: createScriptedLlm([
      {
        text: '',
        toolCalls: [{ id: 'tc1', name: 'website_manage_profile', arguments: { action: 'delete' } }],
      },
      {
        text: '',
        toolCalls: [
          {
            id: 'tc2',
            name: 'website_manage_profile',
            arguments: { action: 'update_preferences', notification_opt_in: true, channel: 'sms' },
          },
        ],
      },
    ]),
  });

  const resDelete = await rt.agent.sendMessage('Delete my profile');
  assert.equal(handlerCalls, 1);
  assert.equal(backendCalled, false);
  assert.equal(resDelete.ok, false);
  assert.ok(resDelete.cancelled || resDelete.stale);

  const resPrefs = await rt.agent.sendMessage('Enable SMS alerts');
  assert.equal(handlerCalls, 2);
  assert.equal(backendCalled, false);
  assert.equal(resPrefs.ok, false);
  assert.ok(resPrefs.cancelled || resPrefs.stale);
  rt.destroy();
});

test('website_manage_profile ordinary update omits consent_given and notification_opt_in to preserve user choices', async () => {
  let capturedMethod = '';
  let capturedUrl = '';
  let capturedBody = null;

  const backendClient = createBackendClient({
    baseUrl: TEST_API,
    getAuthToken: () => 'jwt-token-update',
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedMethod = init.method;
      capturedBody = JSON.parse(init.body);
      return makeJsonResponse({ updated_at: '2026-12-25T00:10:00Z' }, 200);
    },
  });

  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    backendClient,
    getUserId: () => 'user-42',
    llmClient: createScriptedLlm([
      {
        text: '',
        toolCalls: [
          {
            id: 'tc1',
            name: 'website_manage_profile',
            arguments: {
              action: 'update',
              consent_given: false,
              notification_opt_in: true,
            },
          },
        ],
      },
      { text: 'Profile fields updated.', toolCalls: [] },
    ]),
  });

  rt.controller.updateProfileField('age', 29);
  const res = await rt.agent.sendMessage('Update my saved age');
  assert.equal(res.ok, true);
  assert.equal(capturedMethod, 'PUT');
  assert.equal(capturedUrl, `${TEST_API}/api/profiles/user-42`);
  assert.equal(capturedBody.age, 29);
  assert.equal('consent_given' in capturedBody, false);
  assert.equal('notification_opt_in' in capturedBody, false);
  rt.destroy();
});

test('website_manage_profile executes create, update_preferences, record_consent, and delete with strict === true confirmation', async () => {
  const requests = [];
  const confirmations = [];

  const backendClient = createBackendClient({
    baseUrl: TEST_API,
    getAuthToken: () => 'jwt-token-ok',
    fetchImpl: async (url, init) => {
      requests.push({
        url,
        method: init.method,
        body: init.body ? JSON.parse(init.body) : null,
      });
      return makeJsonResponse({ updated_at: '2026-12-25T00:15:00Z', preferred_language: 'bn' }, 200);
    },
  });

  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    backendClient,
    getUserId: () => 'user-42',
    profileConsentHandler: async (ctx) => {
      confirmations.push(ctx);
      return true;
    },
    llmClient: createScriptedLlm([
      {
        text: '',
        toolCalls: [
          {
            id: 'tc1',
            name: 'website_manage_profile',
            arguments: {
              action: 'create',
              consent_given: true,
              notification_opt_in: true,
              preferred_language: 'bn',
            },
          },
          {
            id: 'tc2',
            name: 'website_manage_profile',
            arguments: {
              action: 'record_consent',
              consent_type: 'notifications',
              granted: true,
            },
          },
          {
            id: 'tc3',
            name: 'website_manage_profile',
            arguments: {
              action: 'update_preferences',
              notification_opt_in: true,
              channel: 'sms',
              preferred_language: 'bn',
            },
          },
          {
            id: 'tc4',
            name: 'website_manage_profile',
            arguments: { action: 'delete' },
          },
        ],
      },
      (messages) => {
        const outputs = messages
          .filter((m) => m.role === 'tool')
          .map((m) => JSON.parse(m.content));
        assert.equal(outputs.length, 4);
        assert.ok(outputs.every((o) => o.ok === true));
        return { text: 'All confirmed actions completed.', toolCalls: [] };
      },
    ]),
  });

  rt.controller.updateProfileField('age', 31);
  const res = await rt.agent.sendMessage('Run all confirmed profile lifecycle actions');
  assert.equal(res.ok, true);
  assert.equal(confirmations.length, 4);
  assert.deepEqual(
    confirmations.map((c) => c.toolAction),
    ['create', 'record_consent', 'update_preferences', 'delete']
  );

  // Verify create did not sneak in notification_opt_in=true before dedicated notification consent
  assert.equal(requests.length, 4);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, `${TEST_API}/api/profiles`);
  assert.equal(requests[0].body.consent_given, true);
  assert.equal(requests[0].body.notification_opt_in, false);

  assert.equal(requests[1].method, 'POST');
  assert.equal(requests[1].url, `${TEST_API}/api/profiles/user-42/consent`);
  assert.deepEqual(requests[1].body, {
    consent_type: 'notifications',
    granted: true,
    policy_version: '1.0',
  });

  assert.equal(requests[2].method, 'PUT');
  assert.equal(requests[2].url, `${TEST_API}/api/profiles/user-42/preferences`);
  assert.deepEqual(requests[2].body, {
    opt_in: true,
    channel: 'sms',
    preferred_language: 'bn',
  });

  assert.equal(requests[3].method, 'DELETE');
  assert.equal(requests[3].url, `${TEST_API}/api/profiles/user-42`);
  rt.destroy();
});
