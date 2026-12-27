/**
 * Sanitized execution trace builder for M4's collapsible trace drawer.
 * Implements docs/frontend_agent_integration.md Section 6.
 * Pure ESM (browser + Node compatible, zero external dependencies).
 */

import { sanitizeText, sanitizeUrlOrigin } from './pii_guard.js';

const VALID_STATUSES = new Set(['running', 'completed', 'failed', 'cancelled']);

function cloneAndFreeze(obj) {
  return Object.freeze(JSON.parse(JSON.stringify(obj)));
}

export function createTurnTrace({
  turnId,
  router = null,
  model = null,
  evaluationVersion = 0,
  nowMs = () => Date.now(),
} = {}) {
  const startedAt = nowMs();

  const trace = {
    turnId: String(turnId || `turn-${startedAt}`),
    status: 'running',
    router: router ? sanitizeText(String(router)) : null,
    model: model ? sanitizeText(String(model)) : null,
    toolsCalled: [],
    contactedOrigins: [],
    consentDecisions: [],
    actionReceipts: [],
    evaluationVersion: Number.isFinite(evaluationVersion) ? evaluationVersion : 0,
    durationMs: 0,
    error: null,
  };

  function recordOrigin(urlOrOrigin) {
    const clean = sanitizeUrlOrigin(urlOrOrigin);
    if (clean && !trace.contactedOrigins.includes(clean)) {
      trace.contactedOrigins.push(clean);
    }
  }

  function recordToolCall(toolName, receipt = null) {
    if (typeof toolName !== 'string' || !toolName.trim()) return;
    trace.toolsCalled.push(toolName.trim());

    if (receipt && typeof receipt === 'object') {
      // Strictly allowlist non-sensitive receipt metadata (never profile values or raw prompts)
      trace.actionReceipts.push({
        tool: toolName.trim(),
        ok: Boolean(receipt.ok),
        updatedFields: Array.isArray(receipt.updatedFields) ? [...receipt.updatedFields] : [],
        rejectedCount: Number.isFinite(receipt.rejectedCount) ? receipt.rejectedCount : 0,
        conflictCount: Number.isFinite(receipt.conflictCount) ? receipt.conflictCount : 0,
        evaluationVersion: Number.isFinite(receipt.evaluationVersion)
          ? receipt.evaluationVersion
          : trace.evaluationVersion,
      });
    }
  }

  function recordConsentDecision({ origin, action, granted, sharedFields = [] }) {
    const cleanOrigin = sanitizeUrlOrigin(origin) || 'invalid-origin';
    trace.consentDecisions.push({
      origin: cleanOrigin,
      action: sanitizeText(String(action || 'cross_origin_query')),
      granted: Boolean(granted),
      sharedFields: Array.isArray(sharedFields) ? sharedFields.map(String) : [],
      decidedAt: new Date(nowMs()).toISOString(),
    });
  }

  function setEvaluationVersion(version) {
    if (Number.isFinite(version)) {
      trace.evaluationVersion = version;
    }
  }

  function finalize(status, { error = null, evaluationVersion: finalVersion } = {}) {
    trace.status = VALID_STATUSES.has(status) ? status : 'failed';
    if (Number.isFinite(finalVersion)) {
      trace.evaluationVersion = finalVersion;
    }
    if (error && typeof error === 'object') {
      trace.error = {
        code: sanitizeText(String(error.code || 'provider_error')),
        message: sanitizeText(String(error.message || 'An error occurred.')),
      };
    } else if (typeof error === 'string' && error.trim()) {
      trace.error = {
        code: 'provider_error',
        message: sanitizeText(error),
      };
    } else {
      trace.error = null;
    }
    trace.durationMs = Math.max(0, Math.round(nowMs() - startedAt));
    return snapshot();
  }

  function snapshot() {
    const current = {
      ...trace,
      durationMs: trace.status === 'running' ? Math.max(0, Math.round(nowMs() - startedAt)) : trace.durationMs,
    };
    return cloneAndFreeze(current);
  }

  return Object.freeze({
    recordOrigin,
    recordToolCall,
    recordConsentDecision,
    setEvaluationVersion,
    finalize,
    snapshot,
  });
}
