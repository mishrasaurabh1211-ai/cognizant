import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  bootHaqMeraRuntime,
  createLlmClientFromSettings,
  extractJwtSubject,
  PROVIDER_PRESETS,
} from '../runtime/index.js';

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

test('bootHaqMeraRuntime loads all 10 production schemes and runs zero-key evaluation end-to-end', async () => {
  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    initialLocale: 'en',
  });

  const initial = rt.controller.getState();
  assert.equal(initial.evaluationResults.length, 10);
  assert.equal(initial.evaluationVersion, 0);

  // Manual edit works with zero API key
  const patch = rt.controller.updateProfileField('age', 25);
  assert.equal(patch.ok, true);
  assert.equal(rt.controller.getState().evaluationVersion, 1);

  // Agent gracefully reports missing key without touching state
  const turn = await rt.agent.sendMessage('Which schemes fit me?');
  assert.equal(turn.ok, false);
  assert.equal(turn.error.code, 'missing_api_key');
  assert.equal(rt.controller.getState().profile.age, 25);

  rt.destroy();
});

test('createLlmClientFromSettings returns null on blank key and passes Gemini key via header only', async () => {
  assert.equal(createLlmClientFromSettings({ provider: 'gemini', apiKey: '   ' }), null);

  let capturedUrl = '';
  let capturedHeaders = null;
  const fakeKey = `AIza${'K'.repeat(28)}`;

  const client = createLlmClientFromSettings({
    provider: 'gemini',
    apiKey: fakeKey,
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedHeaders = init.headers;
      return {
        ok: true,
        status: 200,
        async json() {
          return { candidates: [{ content: { parts: [{ text: 'Hello!' }] } }] };
        },
      };
    },
  });

  assert.equal(client.router, PROVIDER_PRESETS.gemini.router);
  const res = await client.complete({
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [],
  });
  assert.equal(res.text, 'Hello!');
  assert.equal(capturedUrl.includes(fakeKey), false);
  assert.equal(capturedHeaders['x-goog-api-key'], fakeKey);
});

test('Groq profile tool round trip returns the call and result in chat-completions format', async () => {
  const rt = await bootHaqMeraRuntime({ fetchImpl: createLocalFetch() });
  rt.controller.updateProfileField('age', 34);

  const toolCall = {
    id: 'call_age',
    type: 'function',
    function: { name: 'website_update_profile', arguments: '{"patch":{"age":35}}' },
  };
  const requests = [];
  rt.configureLlm({
    provider: 'groq',
    apiKey: 'synthetic-test-key',
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      const message = requests.length === 1
        ? { role: 'assistant', content: null, tool_calls: [toolCall] }
        : { role: 'assistant', content: 'Please confirm the new age.' };
      return { ok: true, async json() { return { choices: [{ message }] }; } };
    },
  });

  const turn = await rt.agent.sendMessage('I am 35 years old');
  assert.equal(requests.length, 2);
  const [assistant, result] = requests[1].messages.slice(-2);
  assert.deepEqual(assistant, { role: 'assistant', content: null, tool_calls: [toolCall] });
  assert.equal(result.role, 'tool');
  assert.equal(result.name, toolCall.function.name);
  assert.equal(result.tool_call_id, toolCall.id);
  assert.equal(JSON.parse(result.content).conflicts[0].proposedValue, 35);

  assert.equal(turn.ok, true);
  assert.equal(turn.trace.status, 'completed');
  assert.equal(turn.reply, 'Please confirm the new age.');
  assert.equal(rt.controller.getState().profile.age, 34);
  const [conflict] = rt.controller.getState().pendingConflicts;
  rt.controller.resolveProfileConflict(conflict.conflictId, 'accept');
  assert.equal(rt.controller.getState().profile.age, 35);
  rt.destroy();
});

test('agent-spec.json references existing files and declared M2 tools', () => {
  const spec = JSON.parse(fs.readFileSync('agent-spec.json', 'utf8'));
  assert.equal(fs.existsSync(spec.runtime.entry), true);
  assert.equal(fs.existsSync(spec.runtime.evaluator), true);
  for (const src of spec.data_sources) {
    assert.equal(fs.existsSync(src), true, `Missing data_source: ${src}`);
  }
  assert.equal(fs.existsSync(spec.runtime.backend_client), true);
  assert.equal(Array.isArray(spec.agents) && spec.agents.length, 4);
  assert.deepEqual(spec.tools, [
    'website_update_profile',
    'website_get_eligibility_summary',
    'website_query_peer_origin',
    'website_manage_profile',
    'website_get_monitoring_updates',
  ]);
  assert.equal(spec.guardrails.no_pii_collection, true);
  assert.equal(spec.guardrails.deterministic_rules_only, true);
  assert.equal(spec.guardrails.explicit_profile_consent, true);
  assert.equal(spec.guardrails.verified_updates_only, true);
});

test('extractJwtSubject decodes valid JWT sub claim and rejects malformed tokens', () => {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ sub: '11111111-2222-4333-8444-555555555555', role: 'user' })
  ).toString('base64url');
  const token = `${header}.${payload}.synthetic-sig`;

  assert.equal(extractJwtSubject(token), '11111111-2222-4333-8444-555555555555');
  assert.equal(extractJwtSubject(`Bearer ${token}`), '11111111-2222-4333-8444-555555555555');
  assert.equal(extractJwtSubject('not-a-jwt'), null);
  assert.equal(extractJwtSubject('a.!!!.c'), null);
  assert.equal(extractJwtSubject(''), null);
  assert.equal(extractJwtSubject(null), null);
});

test('configureBackend wires getUserId and profileConsentHandler after boot, and clearBackend fails closed', async () => {
  const rt = await bootHaqMeraRuntime({ fetchImpl: createLocalFetch() });
  const userId = '11111111-2222-4333-8444-555555555555';
  const backendCalls = [];

  const configured = rt.configureBackend({
    baseUrl: 'http://127.0.0.1:8000',
    getAuthToken: () => 'synthetic-jwt',
    getUserId: () => userId,
    profileConsentHandler: async () => true,
    fetchImpl: async (url, init) => {
      backendCalls.push({ url, method: init.method, auth: init.headers.Authorization });
      return {
        ok: true,
        status: 201,
        headers: { get: () => 'application/json' },
        async json() {
          return { user_id: userId, age: 30, consent_given: true, preferred_language: 'en' };
        },
      };
    },
  });
  assert.equal(configured, true);

  let llmCalls = 0;
  rt.configureLlm({
    provider: 'groq',
    apiKey: 'synthetic-test-key',
    fetchImpl: async () => {
      llmCalls += 1;
      const message =
        llmCalls % 2 === 1
          ? {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: `call_save_${llmCalls}`,
                  type: 'function',
                  function: {
                    name: 'website_manage_profile',
                    arguments: JSON.stringify({ action: 'create', consent_given: true }),
                  },
                },
              ],
            }
          : { role: 'assistant', content: 'Handled profile request.' };
      return { ok: true, async json() { return { choices: [{ message }] }; } };
    },
  });

  rt.controller.updateProfileField('age', 30);
  const turn1 = await rt.agent.sendMessage('Please save my profile.');
  assert.equal(turn1.ok, true);
  assert.equal(backendCalls.length, 1);
  assert.equal(backendCalls[0].method, 'POST');
  assert.equal(backendCalls[0].auth, 'Bearer synthetic-jwt');

  rt.clearBackend();
  assert.equal(rt.getBackendClient(), null);
  const turn2 = await rt.agent.sendMessage('Save my profile again.');
  assert.equal(turn2.ok, true);
  assert.equal(backendCalls.length, 1);

  rt.destroy();
});

test('account switch during pending profile consent cancels stale turn and blocks POST under new account', async () => {
  const rt = await bootHaqMeraRuntime({ fetchImpl: createLocalFetch() });
  const userA = '11111111-2222-4333-8444-555555555555';
  const userB = '22222222-3333-4444-8555-666666666666';
  const callsA = [];
  const callsB = [];

  let consentStarted;
  const consentStartedPromise = new Promise((resolve) => {
    consentStarted = resolve;
  });
  let resolveOldConsent;
  const oldConsentPromise = new Promise((resolve) => {
    resolveOldConsent = resolve;
  });

  rt.configureBackend({
    baseUrl: 'http://127.0.0.1:8000',
    getAuthToken: () => 'jwt-account-a',
    getUserId: () => userA,
    profileConsentHandler: async () => {
      consentStarted();
      return oldConsentPromise;
    },
    fetchImpl: async (url, init) => {
      callsA.push({ url, method: init.method, auth: init.headers.Authorization });
      return {
        ok: true,
        status: 201,
        headers: { get: () => 'application/json' },
        async json() {
          return { user_id: userA, age: 30, consent_given: true, preferred_language: 'en' };
        },
      };
    },
  });

  let llmCalls = 0;
  rt.configureLlm({
    provider: 'groq',
    apiKey: 'synthetic-test-key',
    fetchImpl: async (_url, options) => {
      llmCalls += 1;
      const body = JSON.parse(options.body);
      const hasToolResult = body.messages.some((m) => m.role === 'tool');
      const message = !hasToolResult
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: `call_switch_${llmCalls}`,
                type: 'function',
                function: {
                  name: 'website_manage_profile',
                  arguments: JSON.stringify({ action: 'create', consent_given: true }),
                },
              },
            ],
          }
        : { role: 'assistant', content: 'Done.' };
      return { ok: true, async json() { return { choices: [{ message }] }; } };
    },
  });

  rt.controller.updateProfileField('age', 30);
  const inFlightTurn = rt.agent.sendMessage('Please save my profile.');
  await consentStartedPromise;

  // Switch accounts while Account A's consent modal is still awaiting user confirmation
  rt.configureBackend({
    baseUrl: 'http://127.0.0.1:8000',
    getAuthToken: () => 'jwt-account-b',
    getUserId: () => userB,
    profileConsentHandler: async () => true,
    fetchImpl: async (url, init) => {
      callsB.push({ url, method: init.method, auth: init.headers.Authorization });
      return {
        ok: true,
        status: 201,
        headers: { get: () => 'application/json' },
        async json() {
          return { user_id: userB, age: 30, consent_given: true, preferred_language: 'en' };
        },
      };
    },
  });

  // Resolve the stale Account A confirmation with true
  resolveOldConsent(true);
  const turn1 = await inFlightTurn;
  assert.equal(turn1.ok, false);
  assert.equal(turn1.cancelled, true);
  assert.equal(turn1.stale, true);
  assert.equal(turn1.trace.status, 'cancelled');
  assert.equal(turn1.trace.consentDecisions[0].granted, false);
  assert.equal(llmCalls, 1);
  assert.equal(callsA.length, 0);
  assert.equal(callsB.length, 0);
  assert.equal(rt.agent.getConversationHistory().length, 0);
  assert.equal(rt.agent.getTraces().length, 0);

  // A fresh turn under Account B still works cleanly
  const turn2 = await rt.agent.sendMessage('Save my profile to the new account.');
  assert.equal(turn2.ok, true);
  assert.equal(turn2.cancelled, false);
  assert.equal(callsB.length, 1);
  assert.equal(callsB[0].method, 'POST');
  assert.equal(callsB[0].auth, 'Bearer jwt-account-b');

  rt.destroy();
});

test('profile retrieval finishing after clearBackend cancels stale turn and does not hydrate local eligibility form or locale', async () => {
  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    initialLocale: 'en',
  });
  const userA = '11111111-2222-4333-8444-555555555555';

  let fetchStarted;
  const fetchStartedPromise = new Promise((resolve) => {
    fetchStarted = resolve;
  });
  let resolveLateFetch;
  const lateFetchPromise = new Promise((resolve) => {
    resolveLateFetch = resolve;
  });

  rt.configureBackend({
    baseUrl: 'http://127.0.0.1:8000',
    getAuthToken: () => 'jwt-account-a',
    getUserId: () => userA,
    profileConsentHandler: async () => true,
    // Intentionally ignore AbortSignal to verify generation-guard protection on late responses
    fetchImpl: async () => {
      fetchStarted();
      return lateFetchPromise;
    },
  });

  let llmCalls = 0;
  rt.configureLlm({
    provider: 'groq',
    apiKey: 'synthetic-test-key',
    fetchImpl: async (_url, options) => {
      llmCalls += 1;
      const body = JSON.parse(options.body);
      const hasToolResult = body.messages.some((m) => m.role === 'tool');
      const message = !hasToolResult
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_retrieve_late',
                type: 'function',
                function: {
                  name: 'website_manage_profile',
                  arguments: JSON.stringify({ action: 'retrieve' }),
                },
              },
            ],
          }
        : { role: 'assistant', content: 'Signed out before loading profile.' };
      return { ok: true, async json() { return { choices: [{ message }] }; } };
    },
  });

  const inFlightTurn = rt.agent.sendMessage('Load my saved profile.');
  await fetchStartedPromise;

  // Sign out while GET /api/profiles/{userId} is still in flight
  rt.clearBackend();

  // Late response resolves after clearBackend()
  resolveLateFetch({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    async json() {
      return {
        user_id: userA,
        age: 42,
        state: 'west_bengal',
        preferred_language: 'bn',
        consent_given: true,
      };
    },
  });

  const turn = await inFlightTurn;
  assert.equal(turn.ok, false);
  assert.equal(turn.cancelled, true);
  assert.equal(turn.stale, true);
  assert.equal(turn.trace.status, 'cancelled');
  assert.equal(llmCalls, 1);
  assert.equal(rt.agent.getConversationHistory().length, 0);
  assert.equal(rt.agent.getTraces().length, 0);

  const finalState = rt.controller.getState();
  assert.deepEqual(finalState.profile, {});
  assert.equal(finalState.evaluationVersion, 0);
  assert.equal(finalState.uiLocale, 'en');

  rt.destroy();
});

test('account switch while waiting for model response cancels stale turn and blocks profile retrieval under new account', async () => {
  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    initialLocale: 'en',
  });
  const userA = '11111111-2222-4333-8444-555555555555';
  const userB = '22222222-3333-4444-8555-666666666666';
  const callsA = [];
  const callsB = [];

  rt.configureBackend({
    baseUrl: 'http://127.0.0.1:8000',
    getAuthToken: () => 'jwt-account-a',
    getUserId: () => userA,
    profileConsentHandler: async () => true,
    fetchImpl: async (url, init) => {
      callsA.push({ url, method: init.method, auth: init.headers.Authorization });
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        async json() {
          return {
            user_id: userA,
            age: 28,
            state: 'maharashtra',
            preferred_language: 'hi',
            consent_given: true,
          };
        },
      };
    },
  });

  let firstLlmStarted;
  const firstLlmStartedPromise = new Promise((resolve) => {
    firstLlmStarted = resolve;
  });
  let resolveFirstLlm;
  const firstLlmPromise = new Promise((resolve) => {
    resolveFirstLlm = resolve;
  });

  let llmCalls = 0;
  let firstLlmSignal = null;
  rt.configureLlm({
    provider: 'groq',
    apiKey: 'synthetic-test-key',
    // Intentionally ignore AbortSignal on turn 1 to verify turn-level generation guards
    fetchImpl: async (_url, options) => {
      llmCalls += 1;
      if (llmCalls === 1) {
        firstLlmSignal = options.signal;
        firstLlmStarted();
        return firstLlmPromise;
      }
      const body = JSON.parse(options.body);
      const hasToolResult = body.messages.some((m) => m.role === 'tool');
      const message = !hasToolResult
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: `call_retrieve_b_${llmCalls}`,
                type: 'function',
                function: {
                  name: 'website_manage_profile',
                  arguments: JSON.stringify({ action: 'retrieve' }),
                },
              },
            ],
          }
        : { role: 'assistant', content: 'Loaded Account B profile.' };
      return { ok: true, async json() { return { choices: [{ message }] }; } };
    },
  });

  const inFlightTurn = rt.agent.sendMessage('Load my saved profile.');
  await firstLlmStartedPromise;

  // Switch accounts while the chat turn is still waiting for the model response
  rt.configureBackend({
    baseUrl: 'http://127.0.0.1:8000',
    getAuthToken: () => 'jwt-account-b',
    getUserId: () => userB,
    profileConsentHandler: async () => true,
    fetchImpl: async (url, init) => {
      callsB.push({ url, method: init.method, auth: init.headers.Authorization });
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        async json() {
          return {
            user_id: userB,
            age: 55,
            state: 'west_bengal',
            preferred_language: 'bn',
            consent_given: true,
          };
        },
      };
    },
  });

  assert.equal(firstLlmSignal?.aborted, true);

  // Stale model response finally arrives requesting both profile update and profile retrieval
  resolveFirstLlm({
    ok: true,
    async json() {
      return {
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_stale_patch',
                  type: 'function',
                  function: {
                    name: 'website_update_profile',
                    arguments: JSON.stringify({ patch: { age: 29 } }),
                  },
                },
                {
                  id: 'call_stale_retrieve',
                  type: 'function',
                  function: {
                    name: 'website_manage_profile',
                    arguments: JSON.stringify({ action: 'retrieve' }),
                  },
                },
              ],
            },
          },
        ],
      };
    },
  });

  const turn1 = await inFlightTurn;
  assert.equal(turn1.ok, false);
  assert.equal(turn1.cancelled, true);
  assert.equal(turn1.stale, true);
  assert.equal(turn1.trace.status, 'cancelled');
  assert.equal(callsA.length, 0);
  assert.equal(callsB.length, 0);
  assert.deepEqual(rt.controller.getState().profile, {});
  assert.equal(rt.controller.getState().evaluationVersion, 0);
  assert.equal(rt.controller.getState().uiLocale, 'en');
  assert.equal(rt.agent.getConversationHistory().length, 0);
  assert.equal(rt.agent.getTraces().length, 0);

  // Fresh turn after account reconfiguration executes cleanly under Account B
  const turn2 = await rt.agent.sendMessage('Load my saved profile now.');
  assert.equal(turn2.ok, true);
  assert.equal(turn2.cancelled, false);
  assert.equal(turn2.stale, false);
  assert.equal(callsA.length, 0);
  assert.equal(callsB.length, 1);
  assert.equal(callsB[0].method, 'GET');
  assert.equal(callsB[0].auth, 'Bearer jwt-account-b');
  assert.ok(callsB[0].url.includes(userB));
  assert.equal(rt.controller.getState().profile.age, 55);
  assert.equal(rt.controller.getState().uiLocale, 'bn');
  assert.equal(rt.agent.getConversationHistory().length, 2);
  assert.equal(rt.agent.getTraces().length, 1);

  rt.destroy();
});

test('clearBackend while waiting for model response cancels stale turn and prevents local state mutation', async () => {
  const rt = await bootHaqMeraRuntime({
    fetchImpl: createLocalFetch(),
    initialLocale: 'en',
  });
  const userA = '11111111-2222-4333-8444-555555555555';
  const callsA = [];

  rt.configureBackend({
    baseUrl: 'http://127.0.0.1:8000',
    getAuthToken: () => 'jwt-account-a',
    getUserId: () => userA,
    profileConsentHandler: async () => true,
    fetchImpl: async (url, init) => {
      callsA.push({ url, method: init.method, auth: init.headers.Authorization });
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        async json() {
          return { user_id: userA, age: 40, consent_given: true, preferred_language: 'en' };
        },
      };
    },
  });

  let firstLlmStarted;
  const firstLlmStartedPromise = new Promise((resolve) => {
    firstLlmStarted = resolve;
  });
  let resolveFirstLlm;
  const firstLlmPromise = new Promise((resolve) => {
    resolveFirstLlm = resolve;
  });

  let llmCalls = 0;
  let firstLlmSignal = null;
  rt.configureLlm({
    provider: 'groq',
    apiKey: 'synthetic-test-key',
    fetchImpl: async (_url, options) => {
      llmCalls += 1;
      if (llmCalls === 1) {
        firstLlmSignal = options.signal;
        firstLlmStarted();
        return firstLlmPromise;
      }
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { role: 'assistant', content: 'Stateless reply.' } }] };
        },
      };
    },
  });

  const inFlightTurn = rt.agent.sendMessage('Load my profile and set my age to 40.');
  await firstLlmStartedPromise;

  // Sign out while model response is pending
  rt.clearBackend();
  assert.equal(firstLlmSignal?.aborted, true);

  resolveFirstLlm({
    ok: true,
    async json() {
      return {
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_clear_patch',
                  type: 'function',
                  function: {
                    name: 'website_update_profile',
                    arguments: JSON.stringify({ patch: { age: 40 } }),
                  },
                },
                {
                  id: 'call_clear_retrieve',
                  type: 'function',
                  function: {
                    name: 'website_manage_profile',
                    arguments: JSON.stringify({ action: 'retrieve' }),
                  },
                },
              ],
            },
          },
        ],
      };
    },
  });

  const turn1 = await inFlightTurn;
  assert.equal(turn1.ok, false);
  assert.equal(turn1.cancelled, true);
  assert.equal(turn1.stale, true);
  assert.equal(turn1.trace.status, 'cancelled');
  assert.equal(callsA.length, 0);
  assert.deepEqual(rt.controller.getState().profile, {});
  assert.equal(rt.controller.getState().evaluationVersion, 0);
  assert.equal(rt.agent.getConversationHistory().length, 0);
  assert.equal(rt.agent.getTraces().length, 0);

  // Fresh stateless turn after clearBackend succeeds cleanly
  const turn2 = await rt.agent.sendMessage('What schemes are available?');
  assert.equal(turn2.ok, true);
  assert.equal(turn2.reply, 'Stateless reply.');
  assert.equal(callsA.length, 0);
  assert.equal(rt.agent.getConversationHistory().length, 2);

  rt.destroy();
});
