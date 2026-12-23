import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createSchemeAdapter } from '../runtime/scheme_adapter.js';
import { createAppController } from '../runtime/app_controller.js';
import {
  detectSensitivePatterns,
  sanitizeText,
  sanitizeUrlOrigin,
  minimizeContextForPeer,
} from '../runtime/pii_guard.js';
import {
  createAgentOrchestrator,
  resolveReplyLocale,
} from '../runtime/agent_orchestrator.js';

const manifest = JSON.parse(fs.readFileSync('data/schemes/source_audit_manifest.json', 'utf8'));
const fieldCatalog = JSON.parse(fs.readFileSync('data/field_labels.json', 'utf8'));
const schemes = manifest.schemes.map((entry) =>
  JSON.parse(fs.readFileSync(`data/schemes/${entry.file}`, 'utf8'))
);

function setup(orchestratorOpts = {}) {
  const adapter = createSchemeAdapter({ schemes, fieldCatalog, manifest });
  const controller = createAppController({ schemeAdapter: adapter });
  const agent = createAgentOrchestrator({
    controller,
    schemeAdapter: adapter,
    ...orchestratorOpts,
  });
  return { adapter, controller, agent };
}

test('N05: PII & secret guard blocks synthetic identifiers before LLM invocation and scrubs traces', async () => {
  let llmCalled = false;
  const mockClient = {
    router: 'mock',
    model: 'mock-1',
    hasCredentials: () => true,
    async complete() {
      llmCalled = true;
      return { text: 'should not run', toolCalls: [] };
    },
  };

  const { agent } = setup({ llmClient: mockClient });

  // Dynamically build synthetic test tokens
  const syntheticTwelveDigit = `${'2'.repeat(4)} ${'3'.repeat(4)} ${'4'.repeat(4)}`;
  const syntheticPan = 'ABCDE1234F';
  const syntheticPhone = `9${'8'.repeat(9)}`;
  const syntheticKey = `sk-proj-${'A'.repeat(24)}`;

  for (const sample of [syntheticTwelveDigit, syntheticPan, syntheticPhone, 'user@example.com', syntheticKey]) {
    const check = detectSensitivePatterns(`My details: ${sample}`);
    assert.equal(check.hasPii || check.hasSecrets, true, `Expected detection for ${sample}`);
    assert.equal(sanitizeText(`Leak: ${sample}`).includes(sample), false);
  }

  const res = await agent.sendMessage(`My ID is ${syntheticTwelveDigit} and age is 30`);
  assert.equal(llmCalled, false);
  assert.equal(res.ok, false);
  assert.equal(res.blocked, true);
  assert.equal(res.trace.status, 'failed');
  assert.equal(res.trace.error.code, 'pii_blocked');
  assert.equal(JSON.stringify(res.trace).includes(syntheticTwelveDigit), false);
  assert.equal(agent.getConversationHistory().length, 0);

  assert.equal(sanitizeUrlOrigin('https://api.example.com/v1/chat?key=secret123'), 'https://api.example.com');
});

test('A01: zero-key mode returns localized recoverable error without mutating profile or results', async () => {
  const { controller, agent } = setup({ llmClient: null });
  controller.setLocale('hi');
  controller.updateProfileField('age', 32);

  const res = await agent.sendMessage('क्या मैं पात्र हूँ?');
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'missing_api_key');
  assert.equal(res.replyLocale, 'hi');
  assert.equal(controller.getState().profile.age, 32);
  assert.equal(controller.getState().evaluationResults.length, 10);
});

test('A02, A04, A05 & A08: tool call updates AppState, respects manual conflict, and records sanitized trace', async () => {
  let step = 0;
  let seenSystemPrompt = '';
  const mockClient = {
    router: 'openai-compatible',
    model: 'gpt-4o-mini',
    origin: 'https://api.openai.com',
    hasCredentials: () => true,
    async complete({ messages }) {
      step += 1;
      seenSystemPrompt = messages[0].content;
      if (step === 1) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'call-1',
              name: 'website_update_profile',
              arguments: { patch: { age: 25, gender: 'female', annual_family_income: 50000 } },
            },
          ],
        };
      }
      return {
        text: 'Updated your profile and checked preliminary eligibility.',
        toolCalls: [],
      };
    },
  };

  const { controller, agent } = setup({ llmClient: mockClient });

  // Manual edit happens first -> agent tries conflicting age=25 vs manual age=30
  controller.updateProfileField('age', 30);

  const res = await agent.sendMessage('I am a 25 year old woman with 50000 income');
  assert.equal(res.ok, true);
  assert.equal(res.trace.status, 'completed');
  assert.deepEqual(res.trace.toolsCalled, ['website_update_profile']);
  assert.deepEqual(res.trace.contactedOrigins, ['https://api.openai.com']);
  assert.equal(res.trace.actionReceipts[0].conflictCount, 1);
  assert.deepEqual(res.trace.actionReceipts[0].updatedFields, ['gender', 'annual_family_income']);

  // Manual age=30 survived; non-conflicting fields applied; LLM saw manual age=30 in system prompt
  const state = controller.getState();
  assert.equal(state.profile.age, 30);
  assert.equal(state.profile.gender, 'female');
  assert.equal(state.pendingConflicts.length, 1);
  assert.ok(seenSystemPrompt.includes('"age":30'));

  // Trace contains no raw prompts or profile values
  const serializedTrace = JSON.stringify(res.trace);
  assert.equal(serializedTrace.includes('50000'), false);
  assert.equal(serializedTrace.includes('25 year old woman'), false);
});

test('A03: provider error with embedded secret is scrubbed and preserves valid state', async () => {
  const secretToken = `sk-live-${'Z'.repeat(24)}`;
  const mockClient = {
    router: 'openai-compatible',
    model: 'gpt-4o-mini',
    origin: 'https://api.openai.com',
    hasCredentials: () => true,
    async complete() {
      const err = new Error(`401 Unauthorized for Bearer ${secretToken}`);
      err.status = 401;
      throw err;
    },
  };

  const { controller, agent } = setup({ llmClient: mockClient });
  controller.updateProfileField('age', 40);

  const res = await agent.sendMessage('Check my pension eligibility');
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'auth_failed');
  assert.equal(res.reply.includes(secretToken), false);
  assert.equal(JSON.stringify(res.trace).includes(secretToken), false);
  assert.equal(controller.getState().profile.age, 40);
});

test('A06 & Section 5: reset mid-flight cancels turn, blocks stale patches, preserves trace on resetConversation, clears on resetSession', async () => {
  let resolveSlowCall;
  let signalAborted = false;

  const mockClient = {
    router: 'mock',
    model: 'mock-slow',
    hasCredentials: () => true,
    complete({ signal }) {
      signal.addEventListener('abort', () => {
        signalAborted = true;
      });
      return new Promise((resolve) => {
        resolveSlowCall = resolve;
      });
    },
  };

  const { controller, agent } = setup({ llmClient: mockClient });
  controller.updateProfileField('age', 22);

  const pendingTurn = agent.sendMessage('I am female');
  // User triggers resetConversation while LLM call is in flight
  controller.resetConversation();

  // Even if transport resolves late with a tool call, it must be discarded
  resolveSlowCall({
    text: '',
    toolCalls: [{ id: 'c-late', name: 'website_update_profile', arguments: { patch: { gender: 'female' } } }],
  });

  const turnRes = await pendingTurn;
  assert.equal(signalAborted, true);
  assert.equal(turnRes.cancelled, true);
  assert.equal(turnRes.stale, true);
  assert.equal(controller.getState().profile.gender, undefined);
  assert.equal(controller.getState().profile.age, 22);
  assert.equal(agent.getConversationHistory().length, 0);
  // Section 5: resetConversation preserves execution trace
  assert.equal(agent.getTraces().length, 1);

  // Section 5: resetSession clears execution trace and profile
  controller.resetSession();
  assert.equal(agent.getTraces().length, 0);
  assert.deepEqual(controller.getState().profile, {});
});

test('A07: cross-origin peer query blocks non-allowlisted or unconsented calls and minimizes shared context', async () => {
  let step = 0;
  let receivedContext = null;

  const mockClient = {
    router: 'mock',
    model: 'mock-peer',
    hasCredentials: () => true,
    async complete() {
      step += 1;
      if (step === 1) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'p-1',
              name: 'website_query_peer_origin',
              arguments: {
                originUrl: 'https://peer.gov.example/api?token=should-strip',
                action: 'Check state scholarship deadline',
                sharedFields: ['age', 'state_of_residence'],
              },
            },
          ],
        };
      }
      return { text: 'Checked peer.', toolCalls: [] };
    },
  };

  // Case 1: Consent denied -> peerFetcher must NEVER run
  let fetcherCalled = false;
  const denied = setup({
    llmClient: mockClient,
    allowedPeerOrigins: ['https://peer.gov.example'],
    consentHandler: async () => false,
    peerFetcher: async () => {
      fetcherCalled = true;
      return { ok: true };
    },
  });
  denied.controller.patchProfile({ age: 19, gender: 'female', annual_family_income: 60000 }, { source: 'manual' });
  const rDenied = await denied.agent.sendMessage('Check peer');
  assert.equal(fetcherCalled, false);
  assert.equal(rDenied.trace.consentDecisions[0].granted, false);
  assert.deepEqual(rDenied.trace.contactedOrigins, []);

  // Case 2: Consent granted -> only allowlisted sharedFields sent, origin sanitized
  step = 0;
  const granted = setup({
    llmClient: mockClient,
    allowedPeerOrigins: ['https://peer.gov.example'],
    consentHandler: async () => true,
    peerFetcher: async ({ context }) => {
      receivedContext = context;
      return { deadline: '2026-12-31' };
    },
  });
  granted.controller.patchProfile({ age: 19, gender: 'female', annual_family_income: 60000 }, { source: 'manual' });
  const rGranted = await granted.agent.sendMessage('Check peer');
  assert.deepEqual(receivedContext, { age: 19 });
  assert.deepEqual(rGranted.trace.contactedOrigins, ['https://peer.gov.example']);
  assert.equal(rGranted.trace.consentDecisions[0].granted, true);
  assert.deepEqual(minimizeContextForPeer({ age: 19, gender: 'female' }, ['age']), { age: 19 });
});

test('Section 8 locale resolution: detects hi/bn scripts and falls back to uiLocale on neutral inputs', () => {
  assert.equal(resolveReplyLocale('আমার বয়স ২৫', 'en'), 'bn');
  assert.equal(resolveReplyLocale('मेरी उम्र 25 है', 'en'), 'hi');
  assert.equal(resolveReplyLocale('35', 'bn'), 'bn');
  assert.equal(resolveReplyLocale('yes', 'hi'), 'hi');
});
