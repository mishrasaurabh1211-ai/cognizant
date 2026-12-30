import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  bootHaqMeraRuntime,
  createLlmClientFromSettings,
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
