/**
 * Multilingual Conversational Agent Orchestrator for Haq Mera AI (M2).
 * Implements docs/frontend_agent_integration.md Sections 5-8 & QA A01-A08, N05.
 * Pure ESM (browser + Node compatible, zero external dependencies).
 */

import {
  classifySafeError,
  detectSensitivePatterns,
  getLocalizedErrorMessage,
  getLocalizedPiiWarning,
  minimizeContextForPeer,
  sanitizeText,
  sanitizeUrlOrigin,
} from './pii_guard.js';
import { createTurnTrace } from './trace_builder.js';
import { extractCatalogProfilePatch } from './backend_client.js';

const SUPPORTED_LOCALES = new Set(['en', 'hi', 'bn']);
const DEVANAGARI_RE = /[\u0900-\u097F]/;
const BENGALI_RE = /[\u0980-\u09FF]/;

/**
 * Detects conversational language from script, falling back to uiLocale for
 * ambiguous, numeric, or English/Latin inputs per Section 8.
 */
export function resolveReplyLocale(userMessage, uiLocale = 'en') {
  const fallback = SUPPORTED_LOCALES.has(uiLocale) ? uiLocale : 'en';
  if (typeof userMessage !== 'string' || !userMessage.trim()) return fallback;
  if (BENGALI_RE.test(userMessage)) return 'bn';
  if (DEVANAGARI_RE.test(userMessage)) return 'hi';
  return fallback;
}

/**
 * Builds canonical JSON-schema tool declarations dynamically from data/field_labels.json.
 */
export function buildAgentTools(validator) {
  const properties = {};
  for (const field of validator.getAllowedFields()) {
    const def = validator.getFieldDef(field);
    if (!def) continue;
    if (def.value_type === 'boolean') {
      properties[field] = { type: 'boolean', description: def.question_prompt || field };
    } else if (def.value_type === 'number') {
      properties[field] = {
        type: 'number',
        description: def.question_prompt || field,
        ...(typeof def.min === 'number' ? { minimum: def.min } : {}),
      };
    } else if (def.value_type === 'enum') {
      properties[field] = {
        type: 'string',
        enum: [...(def.allowed_values || [])],
        description: def.question_prompt || field,
      };
    }
  }

  return [
    {
      name: 'website_update_profile',
      description:
        'Update anonymous citizen eligibility fields in shared AppState. Never pass PII (name, phone, email, Aadhaar, PAN, bank account). Omit unknown fields rather than guessing.',
      parameters: {
        type: 'object',
        properties: {
          patch: {
            type: 'object',
            description: 'Map of canonical field names from field_labels.json to validated values.',
            properties,
            additionalProperties: false,
          },
        },
        required: ['patch'],
      },
    },
    {
      name: 'website_get_eligibility_summary',
      description:
        'Read the latest deterministic eligibility results, missing fields, effective failed rules, action plans, and official sources. Always rely on this output; never invent eligibility verdicts.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional scheme name, alias, or category filter.' },
          scheme_id: { type: 'string', description: 'Optional single scheme_id to inspect in detail.' },
        },
      },
    },
    {
      name: 'website_query_peer_origin',
      description:
        'Query an allowlisted external Open Agentic Web peer origin with explicit user consent and minimal non-PII eligibility fields.',
      parameters: {
        type: 'object',
        properties: {
          originUrl: { type: 'string', description: 'Target peer HTTPS URL.' },
          action: { type: 'string', description: 'Short action description shown in the consent prompt.' },
          sharedFields: {
            type: 'array',
            items: { type: 'string' },
            description: 'Explicit list of minimal non-PII profile keys needed for this peer query.',
          },
        },
        required: ['originUrl', 'action', 'sharedFields'],
      },
    },
    {
      name: 'website_manage_profile',
      description:
        'Manage a persistent consent-based user profile via the authenticated FastAPI backend (create, retrieve, update, update_preferences, record_consent, delete). Ordinary updates modify profile fields only and never alter consent or notification preferences. Create, delete, consent changes, and notification preference updates all require explicit trusted UI confirmation.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'retrieve', 'update', 'update_preferences', 'record_consent', 'delete'],
            description: 'Profile lifecycle operation to invoke on the controlled backend.',
          },
          consent_given: {
            type: 'boolean',
            description: 'Must be true only after the citizen explicitly consents to persistent profile storage.',
          },
          notification_opt_in: {
            type: 'boolean',
            description: 'Separate explicit opt-in for proactive scheme notifications.',
          },
          channel: {
            type: 'string',
            enum: ['web', 'sms', 'voice', 'email'],
            description: 'Preferred notification channel.',
          },
          preferred_language: {
            type: 'string',
            enum: ['en', 'hi', 'bn'],
            description: 'Preferred communication language.',
          },
          consent_type: {
            type: 'string',
            enum: ['profile_storage', 'notifications'],
            description: 'Consent category when action is record_consent.',
          },
          granted: {
            type: 'boolean',
            description: 'Whether consent is granted or withdrawn when action is record_consent.',
          },
          areas_of_interest: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional welfare interest categories (e.g., education, agriculture, health).',
          },
        },
        required: ['action'],
      },
    },
    {
      name: 'website_get_monitoring_updates',
      description:
        'Fetch verified government scheme updates, scheme version history, or personalized eligible match alerts from the continuous monitoring backend. Never present unverified scrapes as verified fact.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list_updates', 'get_matches', 'get_history'],
            description: 'Monitoring query operation.',
          },
          scheme_id: {
            type: 'string',
            description: 'Optional scheme_id filter (required when action is get_history).',
          },
        },
        required: ['action'],
      },
    },
  ];
}

function buildSystemPrompt({ replyLocale, uiLocale, stateSnapshot, priorityMissing }) {
  const languageNames = { en: 'English', hi: 'Hindi', bn: 'Bengali' };
  const compactResults = stateSnapshot.evaluationResults.map((r) => ({
    scheme_id: r.scheme_id,
    name: r.displayName,
    status: r.status,
    uiStatus: r.uiStatus,
    verification_status: r.verification_status,
    matched_rules: r.matched_rules,
    effectiveFailedRules: r.effectiveFailedRules,
    missing_fields: r.missing_fields,
    primarySourceUrl: r.primarySourceUrl,
  }));

  return [
    'You are Haq Mera AI, a multilingual Indian welfare scheme discovery assistant.',
    `Reply in ${languageNames[replyLocale] || 'English'} (UI locale: ${uiLocale}).`,
    'STRICT GUARDRAILS:',
    '1. NEVER request or repeat PII (name, phone, email, Aadhaar, PAN, address, bank account).',
    '2. NEVER decide or override eligibility verdicts yourself. Always reflect the deterministic evaluation results.',
    '3. Treat missing fields as unknown / needs_more_info, never as ineligible.',
    '4. Always note that assessments are preliminary and do not claim unverified schemes are officially verified.',
    '5. When the user provides new anonymous eligibility facts, call website_update_profile first, then explain the updated deterministic results and ask concise follow-up questions for top missing fields.',
    '6. Before saving a persistent profile via website_manage_profile, explain storage and ask for explicit consent. If the user declines, continue helping statelessly without storing anything.',
    '7. When sharing proactive scheme updates via website_get_monitoring_updates, report only verified updates with their official source_url and last_verified date; never fabricate deadlines, benefits, or official approvals.',
    '8. Focus on the relevant schemes and keep replies short. Use brief paragraphs or lists, and ask at most three high-priority follow-up questions per turn. Use a table only when requested. If auto-debit is an eligibility criterion, ask whether the user would be willing to authorize it through their bank if they apply. Never collect payment authorization in chat.',
    '',
    `Current evaluationVersion: ${stateSnapshot.evaluationVersion}`,
    `Current anonymous profile: ${JSON.stringify(stateSnapshot.profile)}`,
    `Pending profile conflicts awaiting user confirmation: ${JSON.stringify(stateSnapshot.pendingConflicts.map((c) => ({ field: c.field, currentValue: c.currentValue, proposedValue: c.proposedValue })))}`,
    `Current deterministic evaluation summary: ${JSON.stringify(compactResults)}`,
    `Top priority missing fields: ${JSON.stringify(priorityMissing)}`,
  ].join('\n');
}

/**
 * Built-in OpenAI-compatible BYOK browser/Node fetch adapter (OpenAI, Groq, OpenRouter, Ollama, etc.).
 */
export function createOpenAICompatibleClient({
  baseUrl = 'https://api.openai.com/v1',
  apiKey,
  model = 'gpt-4o-mini',
  router = 'openai-compatible',
  fetchImpl = globalThis.fetch,
} = {}) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const origin = sanitizeUrlOrigin(endpoint);

  return {
    router,
    model,
    origin,
    hasCredentials: () => typeof apiKey === 'string' && apiKey.trim().length > 0,
    async complete({ messages, tools, signal }) {
      if (!apiKey || !apiKey.trim()) {
        const err = new Error('Missing API key');
        err.code = 'missing_api_key';
        throw err;
      }
      const openAiTools = tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
      const providerMessages = messages.map((message) => {
        if (message.role !== 'assistant' || !message.tool_calls?.length) return message;

        // Replay normalized runtime tool calls in the chat-completions format.
        return {
          ...message,
          content: message.content || null,
          tool_calls: message.tool_calls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
          })),
        };
      });
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey.trim()}`,
        },
        body: JSON.stringify({
          model,
          messages: providerMessages,
          tools: openAiTools,
          tool_choice: 'auto',
          temperature: 0.2,
        }),
        signal,
      });

      if (!res.ok) {
        const err = new Error(`Provider HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }

      const data = await res.json();
      const msg = data?.choices?.[0]?.message || {};
      const toolCalls = Array.isArray(msg.tool_calls)
        ? msg.tool_calls.map((tc) => {
            let parsedArgs = {};
            try {
              parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
            } catch {
              parsedArgs = {};
            }
            return {
              id: tc.id || `call-${Math.random().toString(36).slice(2, 8)}`,
              name: tc.function?.name || '',
              arguments: parsedArgs,
            };
          })
        : [];

      return {
        text: typeof msg.content === 'string' ? msg.content : '',
        toolCalls,
      };
    },
  };
}

/**
 * Built-in Gemini BYOK fetch adapter.
 * Passes API key via x-goog-api-key header (never in URL query parameters).
 */
export function createGeminiClient({
  apiKey,
  model = 'gemini-2.5-flash',
  baseUrl = 'https://generativelanguage.googleapis.com/v1beta',
  router = 'gemini',
  fetchImpl = globalThis.fetch,
} = {}) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(model)}:generateContent`;
  const origin = sanitizeUrlOrigin(endpoint);

  return {
    router,
    model,
    origin,
    hasCredentials: () => typeof apiKey === 'string' && apiKey.trim().length > 0,
    async complete({ messages, tools, signal }) {
      if (!apiKey || !apiKey.trim()) {
        const err = new Error('Missing API key');
        err.code = 'missing_api_key';
        throw err;
      }

      const systemParts = [];
      const contents = [];
      for (const m of messages) {
        if (m.role === 'system') {
          systemParts.push({ text: m.content });
        } else if (m.role === 'user') {
          contents.push({ role: 'user', parts: [{ text: m.content }] });
        } else if (m.role === 'assistant') {
          const parts = [];
          if (m.content) parts.push({ text: m.content });
          if (Array.isArray(m.tool_calls)) {
            for (const tc of m.tool_calls) {
              parts.push({ functionCall: { name: tc.name, args: tc.arguments || {} } });
            }
          }
          if (parts.length > 0) contents.push({ role: 'model', parts });
        } else if (m.role === 'tool') {
          let responseObj = {};
          try {
            responseObj = JSON.parse(m.content);
          } catch {
            responseObj = { result: m.content };
          }
          contents.push({
            role: 'user',
            parts: [{ functionResponse: { name: m.name, response: responseObj } }],
          });
        }
      }

      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey.trim(),
        },
        body: JSON.stringify({
          system_instruction: systemParts.length ? { parts: systemParts } : undefined,
          contents,
          tools: [
            {
              functionDeclarations: tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              })),
            },
          ],
          generationConfig: { temperature: 0.2 },
        }),
        signal,
      });

      if (!res.ok) {
        const err = new Error(`Provider HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }

      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const textParts = [];
      const toolCalls = [];

      for (const p of parts) {
        if (typeof p.text === 'string') textParts.push(p.text);
        if (p.functionCall) {
          toolCalls.push({
            id: `call-${Math.random().toString(36).slice(2, 8)}`,
            name: p.functionCall.name,
            arguments: p.functionCall.args || {},
          });
        }
      }

      return { text: textParts.join('\n').trim(), toolCalls };
    },
  };
}

export function createAgentOrchestrator({
  controller,
  schemeAdapter,
  llmClient = null,
  backendClient = null,
  getUserId = null,
  profileConsentHandler = null,
  maxSteps = 3,
  allowedPeerOrigins = [],
  consentHandler = null,
  peerFetcher = null,
  nowMs = () => Date.now(),
} = {}) {
  if (!controller || typeof controller.getState !== 'function') {
    throw new TypeError('createAgentOrchestrator requires an app controller.');
  }
  if (!schemeAdapter || typeof schemeAdapter.getValidator !== 'function') {
    throw new TypeError('createAgentOrchestrator requires a schemeAdapter.');
  }

  const validator = schemeAdapter.getValidator();
  const tools = buildAgentTools(validator);
  const peerAllowlist = new Set(
    (allowedPeerOrigins || []).map((o) => sanitizeUrlOrigin(o)).filter(Boolean)
  );

  let activeClient = llmClient;
  let activeBackendClient = backendClient;
  let activeGetUserId = typeof getUserId === 'function' ? getUserId : null;
  let activeProfileConsentHandler =
    typeof profileConsentHandler === 'function' ? profileConsentHandler : null;
  let backendGeneration = 0;
  let backendAbortController = new AbortController();

  function invalidateBackendSession() {
    backendGeneration += 1;
    backendAbortController.abort();
    backendAbortController = new AbortController();
  }

  function createScopedAbort(signals) {
    const ac = new AbortController();
    const cleanups = [];
    for (const s of signals) {
      if (!s) continue;
      if (s.aborted) {
        ac.abort();
        break;
      }
      const onAbort = () => ac.abort();
      s.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => s.removeEventListener('abort', onAbort));
    }
    return {
      signal: ac.signal,
      cleanup() {
        for (const fn of cleanups) fn();
      },
    };
  }
  let conversationHistory = [];
  let traces = [];
  let turnCounter = 0;
  let activeAbortController = null;
  const traceListeners = new Set();

  function notifyTrace(snapshot) {
    for (const cb of Array.from(traceListeners)) {
      cb(snapshot);
    }
  }

  // Synchronize cancellation & memory lifecycle with controller reset hooks (Section 5)
  const unsubscribeCancel = controller.onCancel(({ reason }) => {
    if (activeAbortController) {
      activeAbortController.abort();
      activeAbortController = null;
    }
    conversationHistory = [];
    if (reason === 'reset_session') {
      traces = [];
    }
  });

  function setLlmClient(client) {
    activeClient = client || null;
  }

  function clearLlmClient() {
    activeClient = null;
  }

  function setBackendClient(client) {
    invalidateBackendSession();
    activeBackendClient = client || null;
  }

  function setUserIdProvider(fn) {
    invalidateBackendSession();
    activeGetUserId = typeof fn === 'function' ? fn : null;
  }

  function setProfileConsentHandler(fn) {
    invalidateBackendSession();
    activeProfileConsentHandler = typeof fn === 'function' ? fn : null;
  }

  function getConversationHistory() {
    return conversationHistory.map((m) => ({ ...m }));
  }

  function getTraces() {
    return [...traces];
  }

  function subscribeTraces(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('subscribeTraces(listener) requires a function.');
    }
    traceListeners.add(listener);
    return () => traceListeners.delete(listener);
  }

  function isTurnStale(turnSessionId, turnGeneration, signal, turnBackendGeneration = null) {
    return (
      Boolean(signal?.aborted) ||
      controller.getState().sessionId !== turnSessionId ||
      controller.getConversationGeneration() !== turnGeneration ||
      (turnBackendGeneration !== null && backendGeneration !== turnBackendGeneration)
    );
  }

  async function executeToolCall(
    tc,
    { turnSessionId, turnGeneration, turnBackendSession, replyLocale, trace, signal }
  ) {
    const turnBackendGeneration = turnBackendSession?.generation ?? null;
    if (isTurnStale(turnSessionId, turnGeneration, signal, turnBackendGeneration)) {
      trace.recordToolCall(tc.name || 'unknown_tool', { ok: false, stale: true });
      return {
        ok: false,
        code:
          turnBackendGeneration !== null && backendGeneration !== turnBackendGeneration
            ? 'stale_backend_session'
            : 'stale_turn',
        stale: true,
      };
    }

    const args = tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {};

    if (tc.name === 'website_update_profile') {
      const patch = args.patch && typeof args.patch === 'object' ? args.patch : {};
      const patchRes = controller.patchProfile(patch, {
        source: 'agent',
        expectedSessionId: turnSessionId,
        expectedConversationGeneration: turnGeneration,
      });

      trace.setEvaluationVersion(patchRes.evaluationVersion);
      trace.recordToolCall('website_update_profile', {
        ok: patchRes.ok,
        updatedFields: patchRes.updatedFields,
        rejectedCount: patchRes.rejectedFields.length,
        conflictCount: patchRes.conflicts.length,
        evaluationVersion: patchRes.evaluationVersion,
      });

      return {
        ok: patchRes.ok,
        partial: patchRes.partial,
        stale: patchRes.stale,
        updatedFields: patchRes.updatedFields,
        rejectedFields: patchRes.rejectedFields.map((r) => ({ field: r.field, code: r.code })),
        conflicts: patchRes.conflicts.map((c) => ({
          conflictId: c.conflictId,
          field: c.field,
          reason: c.reason,
          currentValue: c.currentValue,
          proposedValue: c.proposedValue,
        })),
        evaluationVersion: patchRes.evaluationVersion,
      };
    }

    if (tc.name === 'website_get_eligibility_summary') {
      const snap = controller.getState();
      let results;
      if (typeof args.scheme_id === 'string' && args.scheme_id.trim()) {
        const single = schemeAdapter.getSchemeById(args.scheme_id.trim());
        results = single
          ? [schemeAdapter.evaluateOne(single.id, snap.profile, { locale: replyLocale })]
          : [];
      } else {
        results = schemeAdapter.evaluateAll(snap.profile, {
          query: typeof args.query === 'string' ? args.query : '',
          locale: replyLocale,
        });
      }

      trace.recordToolCall('website_get_eligibility_summary', {
        ok: true,
        evaluationVersion: snap.evaluationVersion,
      });

      return {
        evaluationVersion: snap.evaluationVersion,
        schemes: results.map((r) => ({
          scheme_id: r.scheme_id,
          displayName: r.displayName,
          status: r.status,
          uiStatus: r.uiStatus,
          verification_status: r.verification_status,
          matched_rules: r.matched_rules,
          effectiveFailedRules: r.effectiveFailedRules,
          missing_fields: r.missing_fields,
          action_plan: r.action_plan,
          primarySourceUrl: r.primarySourceUrl,
        })),
      };
    }

    if (tc.name === 'website_query_peer_origin') {
      const origin = sanitizeUrlOrigin(args.originUrl);
      const action = sanitizeText(String(args.action || 'cross_origin_query'));
      const requestedFields = Array.isArray(args.sharedFields)
        ? args.sharedFields.filter((f) => validator.hasField(f))
        : [];

      if (!origin || !peerAllowlist.has(origin)) {
        trace.recordConsentDecision({
          origin: args.originUrl,
          action,
          granted: false,
          sharedFields: requestedFields,
        });
        trace.recordToolCall('website_query_peer_origin', { ok: false });
        return { ok: false, code: 'origin_not_allowlisted' };
      }

      const granted =
        typeof consentHandler === 'function'
          ? Boolean(await consentHandler({ origin, action, sharedFields: requestedFields, signal }))
          : false;

      trace.recordConsentDecision({
        origin,
        action,
        granted,
        sharedFields: requestedFields,
      });

      if (!granted || isTurnStale(turnSessionId, turnGeneration, signal, turnBackendGeneration)) {
        trace.recordToolCall('website_query_peer_origin', { ok: false });
        return { ok: false, code: 'consent_denied' };
      }

      const minimizedContext = minimizeContextForPeer(controller.getState().profile, requestedFields);
      trace.recordOrigin(origin);

      if (typeof peerFetcher !== 'function') {
        trace.recordToolCall('website_query_peer_origin', { ok: false });
        return { ok: false, code: 'peer_transport_unavailable' };
      }

      const peerResponse = await peerFetcher({
        origin,
        action,
        context: minimizedContext,
        signal,
      });
      if (isTurnStale(turnSessionId, turnGeneration, signal, turnBackendGeneration)) {
        trace.recordToolCall('website_query_peer_origin', { ok: false, stale: true });
        return { ok: false, code: 'stale_turn', stale: true };
      }
      trace.recordToolCall('website_query_peer_origin', { ok: true });
      return { ok: true, origin, data: peerResponse };
    }

    if (tc.name === 'website_manage_profile') {
      const action = typeof args.action === 'string' ? args.action.trim() : '';
      const boundBackendClient = turnBackendSession.client;
      const startBackendGeneration = turnBackendSession.generation;
      const boundGetUserId = turnBackendSession.getUserId;
      const boundConsentHandler = turnBackendSession.profileConsentHandler;
      const backendSignal = signal;
      const getStaleResult = () => {
        if (
          backendGeneration !== startBackendGeneration ||
          activeBackendClient !== boundBackendClient
        ) {
          return {
            ok: false,
            code: 'stale_backend_session',
            stale: true,
            statelessFallback: true,
          };
        }
        if (isTurnStale(turnSessionId, turnGeneration, signal, startBackendGeneration)) {
          return { ok: false, code: 'stale_turn', stale: true, statelessFallback: true };
        }
        return null;
      };

      const staleAtEntry = getStaleResult();
      if (staleAtEntry) {
        trace.recordToolCall('website_manage_profile', { ok: false, action });
        return { ...staleAtEntry, action };
      }

      if (
        !boundBackendClient ||
        typeof boundBackendClient.isConfigured !== 'function' ||
        !boundBackendClient.isConfigured()
      ) {
        trace.recordToolCall('website_manage_profile', { ok: false, action });
        return { ok: false, code: 'backend_not_configured', statelessFallback: true };
      }

      const snap = controller.getState();
      const allowedChannels = new Set(['web', 'sms', 'voice', 'email']);
      const resolveUserId = async () => {
        const raw = typeof boundGetUserId === 'function' ? await boundGetUserId() : null;
        return typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
      };

      // Editable profile fields ONLY — strictly omits consent_given and notification_opt_in
      const buildEditableProfilePayload = () => {
        const p = snap.profile || {};
        const payload = {};
        if (typeof p.age === 'number') payload.age = p.age;
        if (typeof p.state === 'string') payload.state = p.state;
        if (typeof p.annual_family_income === 'number') {
          payload.annual_family_income = p.annual_family_income;
        }
        if (typeof p.occupation === 'string') payload.occupation = p.occupation;
        if (typeof p.education_level === 'number') payload.education_level = p.education_level;
        if (Array.isArray(args.areas_of_interest)) {
          payload.areas_of_interest = args.areas_of_interest
            .filter((x) => typeof x === 'string' && x.trim())
            .map((x) => sanitizeText(x.trim()).slice(0, 64))
            .slice(0, 10);
        }
        if (
          typeof args.preferred_language === 'string' &&
          SUPPORTED_LOCALES.has(args.preferred_language)
        ) {
          payload.preferred_language = args.preferred_language;
        }
        return payload;
      };

      const confirmTrustedAction = async ({
        consentAction,
        toolAction,
        payload,
        sharedFields = [],
      }) => {
        if (typeof boundConsentHandler !== 'function') {
          trace.recordConsentDecision({
            origin: 'haq-mera-backend',
            action: consentAction,
            granted: false,
            sharedFields,
          });
          return { ok: false, code: 'consent_handler_required', statelessFallback: true };
        }

        let decision;
        try {
          decision = await boundConsentHandler({
            action: consentAction,
            toolAction,
            payload: Object.freeze({ ...payload }),
            sharedFields: [...sharedFields],
            signal: backendSignal,
          });
        } catch {
          trace.recordConsentDecision({
            origin: 'haq-mera-backend',
            action: consentAction,
            granted: false,
            sharedFields,
          });
          const staleAfterErr = getStaleResult();
          if (staleAfterErr) return staleAfterErr;
          return { ok: false, code: 'consent_confirmation_failed', statelessFallback: true };
        }

        const staleAfterConfirm = getStaleResult();
        if (staleAfterConfirm) {
          trace.recordConsentDecision({
            origin: 'haq-mera-backend',
            action: consentAction,
            granted: false,
            sharedFields,
          });
          return staleAfterConfirm;
        }

        if (decision !== true) {
          trace.recordConsentDecision({
            origin: 'haq-mera-backend',
            action: consentAction,
            granted: false,
            sharedFields,
          });
          return {
            ok: false,
            code: decision === false ? 'consent_denied' : 'invalid_consent_confirmation',
            statelessFallback: true,
          };
        }

        trace.recordConsentDecision({
          origin: 'haq-mera-backend',
          action: consentAction,
          granted: true,
          sharedFields,
        });
        return { ok: true };
      };

      try {
        if (action === 'create') {
          const sharedFields = Object.keys(snap.profile || {});
          if (args.consent_given !== true) {
            trace.recordConsentDecision({
              origin: 'haq-mera-backend',
              action: 'profile_storage',
              granted: false,
              sharedFields,
            });
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ok: false, action, code: 'consent_denied', statelessFallback: true };
          }

          // Separate notification consent is required via dedicated endpoints; never opt in during create
          const createPayload = {
            ...buildEditableProfilePayload(),
            preferred_language:
              typeof args.preferred_language === 'string' &&
              SUPPORTED_LOCALES.has(args.preferred_language)
                ? args.preferred_language
                : snap.uiLocale || 'en',
            consent_given: true,
            notification_opt_in: false,
          };

          const confirmation = await confirmTrustedAction({
            consentAction: 'profile_storage',
            toolAction: 'create',
            payload: createPayload,
            sharedFields,
          });
          if (!confirmation.ok) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...confirmation, action };
          }

          const created = await boundBackendClient.createProfile(createPayload, {
            signal: backendSignal,
          });
          const staleAfterCreate = getStaleResult();
          if (staleAfterCreate) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...staleAfterCreate, action };
          }
          trace.recordToolCall('website_manage_profile', { ok: true, action });
          return {
            ok: true,
            action,
            consent_given: true,
            preferred_language: created?.preferred_language || snap.uiLocale,
            updated_at: created?.updated_at || null,
          };
        }

        if (action === 'retrieve') {
          const userId = await resolveUserId();
          const staleBeforeGet = getStaleResult();
          if (staleBeforeGet) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...staleBeforeGet, action };
          }
          if (!userId) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ok: false, action, code: 'authentication_required' };
          }

          const stored = await boundBackendClient.getProfile(userId, { signal: backendSignal });
          const staleAfterGet = getStaleResult();
          if (staleAfterGet) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...staleAfterGet, action };
          }

          if (stored?.consent_given !== true) {
            trace.recordConsentDecision({
              origin: 'haq-mera-backend',
              action: 'profile_storage',
              granted: false,
              sharedFields: [],
            });
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return {
              ok: false,
              action,
              code: 'consent_required',
              consent_given: false,
              statelessFallback: true,
            };
          }

          const { patch, preferredLanguage } = extractCatalogProfilePatch(stored, validator);
          let patchRes = { updatedFields: [], evaluationVersion: snap.evaluationVersion };
          if (Object.keys(patch).length > 0) {
            patchRes = controller.patchProfile(patch, {
              source: 'agent',
              expectedSessionId: turnSessionId,
              expectedConversationGeneration: turnGeneration,
            });
            trace.setEvaluationVersion(patchRes.evaluationVersion);
          }
          if (preferredLanguage && preferredLanguage !== controller.getState().uiLocale) {
            controller.setLocale(preferredLanguage);
          }

          trace.recordToolCall('website_manage_profile', {
            ok: true,
            action,
            updatedFields: patchRes.updatedFields,
            evaluationVersion: patchRes.evaluationVersion,
          });
          return {
            ok: true,
            action,
            hydratedFields: patchRes.updatedFields,
            preferred_language: preferredLanguage || controller.getState().uiLocale,
            consent_given: true,
            notification_opt_in: stored?.notification_opt_in === true,
            evaluationVersion: patchRes.evaluationVersion,
          };
        }

        if (action === 'update') {
          const userId = await resolveUserId();
          const staleBeforeUpdate = getStaleResult();
          if (staleBeforeUpdate) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...staleBeforeUpdate, action };
          }
          if (!userId) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ok: false, action, code: 'authentication_required' };
          }

          const updatePayload = buildEditableProfilePayload();
          const updated = await boundBackendClient.updateProfile(userId, updatePayload, {
            signal: backendSignal,
          });
          const staleAfterUpdate = getStaleResult();
          if (staleAfterUpdate) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...staleAfterUpdate, action };
          }
          trace.recordToolCall('website_manage_profile', { ok: true, action });
          return {
            ok: true,
            action,
            updatedFields: Object.keys(updatePayload),
            updated_at: updated?.updated_at || null,
          };
        }

        if (action === 'update_preferences') {
          if (typeof args.notification_opt_in !== 'boolean') {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ok: false, action, code: 'validation_error' };
          }
          const channel = typeof args.channel === 'string' ? args.channel.trim() : 'web';
          if (!allowedChannels.has(channel)) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ok: false, action, code: 'validation_error' };
          }
          const prefPayload = {
            opt_in: args.notification_opt_in,
            channel,
            preferred_language:
              typeof args.preferred_language === 'string' &&
              SUPPORTED_LOCALES.has(args.preferred_language)
                ? args.preferred_language
                : snap.uiLocale || 'en',
          };

          if (typeof boundConsentHandler !== 'function') {
            const fail = await confirmTrustedAction({
              consentAction: 'update_preferences',
              toolAction: 'update_preferences',
              payload: prefPayload,
              sharedFields: ['preferred_language'],
            });
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...fail, action };
          }

          const userId = await resolveUserId();
          const staleBeforePref = getStaleResult();
          if (staleBeforePref) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...staleBeforePref, action };
          }
          if (!userId) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ok: false, action, code: 'authentication_required' };
          }

          const confirmation = await confirmTrustedAction({
            consentAction: 'update_preferences',
            toolAction: 'update_preferences',
            payload: prefPayload,
            sharedFields: ['preferred_language'],
          });
          if (!confirmation.ok) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...confirmation, action };
          }

          await boundBackendClient.updatePreferences(userId, prefPayload, {
            signal: backendSignal,
          });
          const staleAfterPref = getStaleResult();
          if (staleAfterPref) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...staleAfterPref, action };
          }
          trace.recordToolCall('website_manage_profile', { ok: true, action });
          return { ok: true, action, preferences: prefPayload };
        }

        if (action === 'record_consent') {
          if (
            args.consent_type !== 'profile_storage' &&
            args.consent_type !== 'notifications'
          ) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ok: false, action, code: 'validation_error' };
          }
          if (typeof args.granted !== 'boolean') {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ok: false, action, code: 'validation_error' };
          }

          const consentPayload = {
            consent_type: args.consent_type,
            granted: args.granted,
            policy_version: '1.0',
          };

          if (typeof boundConsentHandler !== 'function') {
            const fail = await confirmTrustedAction({
              consentAction: 'record_consent',
              toolAction: 'record_consent',
              payload: consentPayload,
              sharedFields: [],
            });
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...fail, action };
          }

          const userId = await resolveUserId();
          const staleBeforeConsent = getStaleResult();
          if (staleBeforeConsent) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...staleBeforeConsent, action };
          }
          if (!userId) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ok: false, action, code: 'authentication_required' };
          }

          const confirmation = await confirmTrustedAction({
            consentAction: 'record_consent',
            toolAction: 'record_consent',
            payload: consentPayload,
            sharedFields: [],
          });
          if (!confirmation.ok) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...confirmation, action };
          }

          await boundBackendClient.recordConsent(userId, consentPayload, {
            signal: backendSignal,
          });
          const staleAfterConsent = getStaleResult();
          if (staleAfterConsent) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...staleAfterConsent, action };
          }
          trace.recordToolCall('website_manage_profile', { ok: true, action });
          return {
            ok: true,
            action,
            consent_type: consentPayload.consent_type,
            granted: consentPayload.granted,
          };
        }

        if (action === 'delete') {
          const deletePayload = { action: 'delete', permanent: true };

          if (typeof boundConsentHandler !== 'function') {
            const fail = await confirmTrustedAction({
              consentAction: 'delete_profile',
              toolAction: 'delete',
              payload: deletePayload,
              sharedFields: [],
            });
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...fail, action };
          }

          const userId = await resolveUserId();
          const staleBeforeDelete = getStaleResult();
          if (staleBeforeDelete) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...staleBeforeDelete, action };
          }
          if (!userId) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ok: false, action, code: 'authentication_required' };
          }

          const confirmation = await confirmTrustedAction({
            consentAction: 'delete_profile',
            toolAction: 'delete',
            payload: deletePayload,
            sharedFields: [],
          });
          if (!confirmation.ok) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...confirmation, action };
          }

          await boundBackendClient.deleteProfile(userId, { signal: backendSignal });
          const staleAfterDelete = getStaleResult();
          if (staleAfterDelete) {
            trace.recordToolCall('website_manage_profile', { ok: false, action });
            return { ...staleAfterDelete, action };
          }
          trace.recordToolCall('website_manage_profile', { ok: true, action });
          return { ok: true, action, deleted: true };
        }

        trace.recordToolCall('website_manage_profile', { ok: false, action });
        return { ok: false, action, code: 'unsupported_profile_action' };
      } catch (err) {
        trace.recordToolCall('website_manage_profile', { ok: false, action });
        const staleOnErr = getStaleResult();
        if (staleOnErr) return { ...staleOnErr, action };
        return { ok: false, action, code: err?.code || 'profile_backend_error' };
      }
    }

    if (tc.name === 'website_get_monitoring_updates') {
      const action = typeof args.action === 'string' ? args.action.trim() : 'list_updates';
      const boundBackendClient = turnBackendSession.client;
      const startBackendGeneration = turnBackendSession.generation;
      const boundGetUserId = turnBackendSession.getUserId;
      const backendSignal = signal;
      const getStaleResult = () => {
        if (
          backendGeneration !== startBackendGeneration ||
          activeBackendClient !== boundBackendClient
        ) {
          return { ok: false, code: 'stale_backend_session', stale: true };
        }
        if (isTurnStale(turnSessionId, turnGeneration, signal, startBackendGeneration)) {
          return { ok: false, code: 'stale_turn', stale: true };
        }
        return null;
      };

      const staleAtEntry = getStaleResult();
      if (staleAtEntry) {
        trace.recordToolCall('website_get_monitoring_updates', { ok: false, action });
        return { ...staleAtEntry, action };
      }

      if (!boundBackendClient || typeof boundBackendClient.isConfigured !== 'function' || !boundBackendClient.isConfigured()) {
        trace.recordToolCall('website_get_monitoring_updates', { ok: false, action });
        return { ok: false, code: 'backend_not_configured' };
      }

      try {
        if (action === 'list_updates') {
          const updates = await boundBackendClient.getMonitoringUpdates({
            verifiedOnly: true,
            schemeId: typeof args.scheme_id === 'string' ? args.scheme_id : '',
            signal: backendSignal,
          });
          const stale = getStaleResult();
          if (stale) {
            trace.recordToolCall('website_get_monitoring_updates', { ok: false, action });
            return { ...stale, action };
          }
          trace.recordToolCall('website_get_monitoring_updates', { ok: true, action });
          return {
            ok: true,
            action,
            updates: updates.map((u) => ({
              scheme_id: u.scheme_id,
              change_type: u.change_type || 'general_update',
              version: u.version ?? null,
              verification_status: u.verification_status,
              source_url: u.source_url || null,
              last_verified: u.last_verified || null,
              localized_summary:
                (u.localized_summary && (u.localized_summary[replyLocale] || u.localized_summary.en)) ||
                null,
            })),
          };
        }

        if (action === 'get_matches') {
          const rawUid = typeof boundGetUserId === 'function' ? await boundGetUserId() : '';
          const staleBeforeMatches = getStaleResult();
          if (staleBeforeMatches) {
            trace.recordToolCall('website_get_monitoring_updates', { ok: false, action });
            return { ...staleBeforeMatches, action };
          }
          const userId = typeof rawUid === 'string' ? rawUid.trim() : String(rawUid ?? '').trim();
          if (!userId) {
            trace.recordToolCall('website_get_monitoring_updates', { ok: false, action });
            return { ok: false, code: 'authentication_required' };
          }
          const results = await boundBackendClient.getMatchingResults({
            userId,
            signal: backendSignal,
          });
          const staleAfterMatches = getStaleResult();
          if (staleAfterMatches) {
            trace.recordToolCall('website_get_monitoring_updates', { ok: false, action });
            return { ...staleAfterMatches, action };
          }
          trace.recordToolCall('website_get_monitoring_updates', { ok: true, action });
          return {
            ok: true,
            action,
            matches: results
              .filter((r) => r && r.status === 'eligible')
              .map((r) => ({
                scheme_id: r.scheme_id,
                status: r.status,
                source_url: r.source_url || null,
                last_verified: r.last_verified || null,
                verified_by: r.verified_by || 'm3',
                matched_rules: r.matched_rules || [],
                action_plan: r.action_plan || null,
              })),
          };
        }

        if (action === 'get_history') {
          const schemeId = typeof args.scheme_id === 'string' ? args.scheme_id.trim() : '';
          if (!schemeId) {
            trace.recordToolCall('website_get_monitoring_updates', { ok: false, action });
            return { ok: false, code: 'missing_scheme_id' };
          }
          const history = await boundBackendClient.getSchemeHistory(schemeId, { signal: backendSignal });
          const staleAfterHistory = getStaleResult();
          if (staleAfterHistory) {
            trace.recordToolCall('website_get_monitoring_updates', { ok: false, action });
            return { ...staleAfterHistory, action };
          }
          trace.recordToolCall('website_get_monitoring_updates', { ok: true, action });
          return { ok: true, action, scheme_id: schemeId, history };
        }

        trace.recordToolCall('website_get_monitoring_updates', { ok: false, action });
        return { ok: false, code: 'unsupported_monitoring_action' };
      } catch (err) {
        trace.recordToolCall('website_get_monitoring_updates', { ok: false, action });
        const staleOnErr = getStaleResult();
        if (staleOnErr) return { ...staleOnErr, action };
        return { ok: false, code: err?.code || 'monitoring_backend_error' };
      }
    }

    trace.recordToolCall(tc.name || 'unknown_tool', { ok: false });
    return { ok: false, code: 'unknown_tool' };
  }

  async function sendMessage(userMessage) {
    const initialState = controller.getState();
    const turnSessionId = initialState.sessionId;
    const turnGeneration = controller.getConversationGeneration();
    const turnClient = activeClient;
    const turnBackendSession = {
      generation: backendGeneration,
      client: activeBackendClient,
      getUserId: activeGetUserId,
      profileConsentHandler: activeProfileConsentHandler,
    };
    const replyLocale = resolveReplyLocale(userMessage, initialState.uiLocale);

    turnCounter += 1;
    const turnId = `turn-${String(turnCounter).padStart(3, '0')}`;

    const trace = createTurnTrace({
      turnId,
      router: turnClient?.router || null,
      model: turnClient?.model || null,
      evaluationVersion: initialState.evaluationVersion,
      nowMs,
    });

    // 1. Independent M2 PII & credential gate (never forward sensitive identifiers to LLM or trace)
    const sensitive = detectSensitivePatterns(userMessage);
    if (sensitive.hasPii || sensitive.hasSecrets) {
      const warning = getLocalizedPiiWarning(replyLocale);
      const finalTrace = trace.finalize('failed', {
        error: { code: 'pii_blocked', message: warning },
        evaluationVersion: controller.getState().evaluationVersion,
      });
      traces.push(finalTrace);
      notifyTrace(finalTrace);
      return {
        ok: false,
        blocked: true,
        stale: false,
        reply: warning,
        replyLocale,
        trace: finalTrace,
        error: finalTrace.error,
      };
    }

    // 2. Zero-key check (QA A01): non-destructive error preserving all state
    if (!turnClient || (typeof turnClient.hasCredentials === 'function' && !turnClient.hasCredentials())) {
      const msg = getLocalizedErrorMessage('missing_api_key', replyLocale);
      const finalTrace = trace.finalize('failed', {
        error: { code: 'missing_api_key', message: msg },
        evaluationVersion: controller.getState().evaluationVersion,
      });
      traces.push(finalTrace);
      notifyTrace(finalTrace);
      return {
        ok: false,
        blocked: false,
        stale: false,
        reply: msg,
        replyLocale,
        trace: finalTrace,
        error: finalTrace.error,
      };
    }

    if (activeAbortController) {
      activeAbortController.abort();
    }
    const abortController = new AbortController();
    activeAbortController = abortController;
    const scopedTurnAbort = createScopedAbort([
      abortController.signal,
      backendAbortController.signal,
    ]);
    const { signal } = scopedTurnAbort;

    function finalizeCancelledTurn() {
      const cancelledTrace = trace.finalize('cancelled', {
        evaluationVersion: controller.getState().evaluationVersion,
      });
      const sameBackendSession = backendGeneration === turnBackendSession.generation;
      if (controller.getState().sessionId === turnSessionId && sameBackendSession) {
        traces.push(cancelledTrace);
      }
      if (sameBackendSession) {
        notifyTrace(cancelledTrace);
      }
      return {
        ok: false,
        cancelled: true,
        stale: true,
        reply: '',
        replyLocale,
        trace: cancelledTrace,
      };
    }

    const cleanUserText = String(userMessage || '').trim();
    const priorityMissing = schemeAdapter.getPriorityMissingFields(initialState.evaluationResults, {
      locale: replyLocale,
      limit: 5,
    });

    const workingMessages = [
      {
        role: 'system',
        content: buildSystemPrompt({
          replyLocale,
          uiLocale: initialState.uiLocale,
          stateSnapshot: initialState,
          priorityMissing,
        }),
      },
      ...conversationHistory.map((m) => ({ role: m.role, content: m.content })),
      { role: 'user', content: cleanUserText },
    ];

    try {
      let finalReply = '';

      for (let step = 0; step < maxSteps; step += 1) {
        if (isTurnStale(turnSessionId, turnGeneration, signal, turnBackendSession.generation)) {
          return finalizeCancelledTurn();
        }

        if (turnClient.origin) {
          trace.recordOrigin(turnClient.origin);
        }

        const llmResponse = await turnClient.complete({
          messages: workingMessages,
          tools,
          signal,
        });

        // Re-check staleness immediately after awaiting transport
        if (isTurnStale(turnSessionId, turnGeneration, signal, turnBackendSession.generation)) {
          return finalizeCancelledTurn();
        }

        const calls = Array.isArray(llmResponse?.toolCalls) ? llmResponse.toolCalls : [];
        if (calls.length === 0) {
          finalReply = sanitizeText(llmResponse?.text || '');
          break;
        }

        workingMessages.push({
          role: 'assistant',
          content: llmResponse.text || '',
          tool_calls: calls,
        });

        for (const tc of calls) {
          if (isTurnStale(turnSessionId, turnGeneration, signal, turnBackendSession.generation)) {
            return finalizeCancelledTurn();
          }

          const toolResult = await executeToolCall(tc, {
            turnSessionId,
            turnGeneration,
            turnBackendSession,
            replyLocale,
            trace,
            signal,
          });

          if (isTurnStale(turnSessionId, turnGeneration, signal, turnBackendSession.generation)) {
            return finalizeCancelledTurn();
          }

          workingMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.name,
            content: JSON.stringify(toolResult),
          });
        }

        // Refresh system grounding snapshot after tool execution
        const updatedState = controller.getState();
        workingMessages[0] = {
          role: 'system',
          content: buildSystemPrompt({
            replyLocale,
            uiLocale: updatedState.uiLocale,
            stateSnapshot: updatedState,
            priorityMissing: schemeAdapter.getPriorityMissingFields(updatedState.evaluationResults, {
              locale: replyLocale,
              limit: 5,
            }),
          }),
        };

        if (step === maxSteps - 1) {
          const stepErr = new Error('Step limit reached');
          stepErr.code = 'step_limit';
          throw stepErr;
        }
      }

      if (isTurnStale(turnSessionId, turnGeneration, signal, turnBackendSession.generation)) {
        return finalizeCancelledTurn();
      }

      conversationHistory.push(
        { role: 'user', content: cleanUserText, locale: replyLocale },
        { role: 'assistant', content: finalReply, locale: replyLocale }
      );

      const finalTrace = trace.finalize('completed', {
        evaluationVersion: controller.getState().evaluationVersion,
      });
      traces.push(finalTrace);
      notifyTrace(finalTrace);

      return {
        ok: true,
        blocked: false,
        stale: false,
        cancelled: false,
        reply: finalReply,
        replyLocale,
        trace: finalTrace,
        evaluationVersion: controller.getState().evaluationVersion,
      };
    } catch (err) {
      const wasAborted =
        isTurnStale(turnSessionId, turnGeneration, signal, turnBackendSession.generation) ||
        err?.name === 'AbortError';
      if (wasAborted) {
        return finalizeCancelledTurn();
      }

      const safeError = classifySafeError(err, replyLocale);
      const failedTrace = trace.finalize('failed', {
        error: safeError,
        evaluationVersion: controller.getState().evaluationVersion,
      });
      traces.push(failedTrace);
      notifyTrace(failedTrace);

      return {
        ok: false,
        blocked: false,
        stale: false,
        cancelled: false,
        reply: safeError.message,
        replyLocale,
        trace: failedTrace,
        error: safeError,
      };
    } finally {
      scopedTurnAbort.cleanup();
      if (activeAbortController === abortController) {
        activeAbortController = null;
      }
    }
  }

  function destroy() {
    invalidateBackendSession();
    if (activeAbortController) {
      activeAbortController.abort();
      activeAbortController = null;
    }
    unsubscribeCancel();
    traceListeners.clear();
  }

  return Object.freeze({
    sendMessage,
    setLlmClient,
    clearLlmClient,
    setBackendClient,
    setUserIdProvider,
    setProfileConsentHandler,
    getConversationHistory,
    getTraces,
    subscribeTraces,
    destroy,
  });
}
