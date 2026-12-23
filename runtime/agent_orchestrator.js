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
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey.trim()}`,
        },
        body: JSON.stringify({
          model,
          messages,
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

  function isTurnStale(turnSessionId, turnGeneration, signal) {
    return (
      Boolean(signal?.aborted) ||
      controller.getState().sessionId !== turnSessionId ||
      controller.getConversationGeneration() !== turnGeneration
    );
  }

  async function executeToolCall(tc, { turnSessionId, turnGeneration, replyLocale, trace, signal }) {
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

      if (!granted || isTurnStale(turnSessionId, turnGeneration, signal)) {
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
      trace.recordToolCall('website_query_peer_origin', { ok: true });
      return { ok: true, origin, data: peerResponse };
    }

    trace.recordToolCall(tc.name || 'unknown_tool', { ok: false });
    return { ok: false, code: 'unknown_tool' };
  }

  async function sendMessage(userMessage) {
    const initialState = controller.getState();
    const turnSessionId = initialState.sessionId;
    const turnGeneration = controller.getConversationGeneration();
    const replyLocale = resolveReplyLocale(userMessage, initialState.uiLocale);

    turnCounter += 1;
    const turnId = `turn-${String(turnCounter).padStart(3, '0')}`;

    const trace = createTurnTrace({
      turnId,
      router: activeClient?.router || null,
      model: activeClient?.model || null,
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
    if (!activeClient || (typeof activeClient.hasCredentials === 'function' && !activeClient.hasCredentials())) {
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
    const { signal } = abortController;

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
        if (isTurnStale(turnSessionId, turnGeneration, signal)) {
          const cancelledTrace = trace.finalize('cancelled', {
            evaluationVersion: controller.getState().evaluationVersion,
          });
          if (controller.getState().sessionId === turnSessionId) {
            traces.push(cancelledTrace);
          }
          notifyTrace(cancelledTrace);
          return { ok: false, cancelled: true, stale: true, reply: '', replyLocale, trace: cancelledTrace };
        }

        if (activeClient.origin) {
          trace.recordOrigin(activeClient.origin);
        }

        const llmResponse = await activeClient.complete({
          messages: workingMessages,
          tools,
          signal,
        });

        // Re-check staleness immediately after awaiting transport
        if (isTurnStale(turnSessionId, turnGeneration, signal)) {
          const cancelledTrace = trace.finalize('cancelled', {
            evaluationVersion: controller.getState().evaluationVersion,
          });
          if (controller.getState().sessionId === turnSessionId) {
            traces.push(cancelledTrace);
          }
          notifyTrace(cancelledTrace);
          return { ok: false, cancelled: true, stale: true, reply: '', replyLocale, trace: cancelledTrace };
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
          const toolResult = await executeToolCall(tc, {
            turnSessionId,
            turnGeneration,
            replyLocale,
            trace,
            signal,
          });

          if (isTurnStale(turnSessionId, turnGeneration, signal)) {
            const cancelledTrace = trace.finalize('cancelled', {
              evaluationVersion: controller.getState().evaluationVersion,
            });
            if (controller.getState().sessionId === turnSessionId) {
              traces.push(cancelledTrace);
            }
            notifyTrace(cancelledTrace);
            return { ok: false, cancelled: true, stale: true, reply: '', replyLocale, trace: cancelledTrace };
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

      if (isTurnStale(turnSessionId, turnGeneration, signal)) {
        const cancelledTrace = trace.finalize('cancelled', {
          evaluationVersion: controller.getState().evaluationVersion,
        });
        if (controller.getState().sessionId === turnSessionId) {
          traces.push(cancelledTrace);
        }
        notifyTrace(cancelledTrace);
        return { ok: false, cancelled: true, stale: true, reply: '', replyLocale, trace: cancelledTrace };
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
      const wasAborted = isTurnStale(turnSessionId, turnGeneration, signal) || err?.name === 'AbortError';
      if (wasAborted) {
        const cancelledTrace = trace.finalize('cancelled', {
          evaluationVersion: controller.getState().evaluationVersion,
        });
        if (controller.getState().sessionId === turnSessionId) {
          traces.push(cancelledTrace);
        }
        notifyTrace(cancelledTrace);
        return {
          ok: false,
          cancelled: true,
          stale: true,
          reply: '',
          replyLocale,
          trace: cancelledTrace,
        };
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
      if (activeAbortController === abortController) {
        activeAbortController = null;
      }
    }
  }

  function destroy() {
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
    getConversationHistory,
    getTraces,
    subscribeTraces,
    destroy,
  });
}
