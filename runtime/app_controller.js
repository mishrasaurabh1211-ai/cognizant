/**
 * Canonical Shared AppState Controller for Haq Mera AI (M2 + M4 integration boundary).
 * Implements docs/frontend_agent_integration.md Sections 2-5.
 * Pure ESM (browser + Node compatible, zero external dependencies).
 */

const SUPPORTED_LOCALES = new Set(['en', 'hi', 'bn']);
const VALID_SOURCES = new Set(['manual', 'agent']);

function generateId(prefix = 'id') {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

function deepClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(deepClone);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = deepClone(v);
  }
  return out;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const v of Object.values(value)) {
    if (v && typeof v === 'object' && !Object.isFrozen(v)) {
      deepFreeze(v);
    }
  }
  return value;
}

function valuesEqual(a, b) {
  return Object.is(a, b);
}

export function createAppController({
  schemeAdapter,
  initialLocale = 'en',
  sessionIdFactory = () => generateId('sess'),
  conflictIdFactory = () => generateId('conf'),
  nowFactory = () => new Date().toISOString(),
  onResetConversation = null,
  onResetSession = null,
} = {}) {
  if (!schemeAdapter || typeof schemeAdapter.evaluateAll !== 'function') {
    throw new TypeError('createAppController requires a schemeAdapter created via createSchemeAdapter().');
  }

  const validator = schemeAdapter.getValidator();
  const listeners = new Set();
  const cancelListeners = new Set();

  let state = {
    sessionId: sessionIdFactory(),
    profile: {},
    profileMetadata: {},
    pendingConflicts: [],
    evaluationResults: [],
    evaluationVersion: 0,
    uiLocale: SUPPORTED_LOCALES.has(initialLocale) ? initialLocale : 'en',
    isEvaluating: false,
  };

  let conversationGeneration = 0;
  let fieldRevisions = {};
  let activeQuery = '';

  function getFieldRevision(field) {
    return fieldRevisions[field] || 0;
  }

  function bumpFieldRevision(field) {
    fieldRevisions[field] = getFieldRevision(field) + 1;
    return fieldRevisions[field];
  }

  function buildSnapshot() {
    return deepFreeze(deepClone(state));
  }

  function notify() {
    const snapshot = buildSnapshot();
    for (const listener of Array.from(listeners)) {
      listener(snapshot);
    }
  }

  function notifyCancellation(reason) {
    for (const cb of Array.from(cancelListeners)) {
      cb({ reason, sessionId: state.sessionId, conversationGeneration });
    }
  }

  function runEvaluation({ query = activeQuery } = {}) {
    const targetSessionId = state.sessionId;
    const targetVersion = state.evaluationVersion;
    state.isEvaluating = true;

    try {
      const results = schemeAdapter.evaluateAll(state.profile, {
        query,
        locale: state.uiLocale,
      });

      // Discard stale evaluation if session or version advanced
      if (state.sessionId !== targetSessionId || state.evaluationVersion !== targetVersion) {
        return state.evaluationResults;
      }

      state.evaluationResults = results;
      return deepFreeze(deepClone(results));
    } finally {
      state.isEvaluating = false;
    }
  }

  // Initial deterministic evaluation for empty anonymous profile
  runEvaluation();

  function getState() {
    return buildSnapshot();
  }

  function getConversationGeneration() {
    return conversationGeneration;
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('subscribe(listener) requires a function.');
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function onCancel(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('onCancel(listener) requires a function.');
    }
    cancelListeners.add(listener);
    return () => {
      cancelListeners.delete(listener);
    };
  }

  function upsertConflict(entry) {
    state.pendingConflicts = state.pendingConflicts.filter((c) => c.field !== entry.field);
    state.pendingConflicts.push(entry);
    return entry;
  }

  function removeConflictsForField(field) {
    state.pendingConflicts = state.pendingConflicts.filter((c) => c.field !== field);
  }

  /**
   * Validates and applies a batch of profile updates atomically.
   * Implements Section 3 & Section 4 conflict rules.
   */
  function patchProfile(patch, options = {}) {
    const {
      source = 'manual',
      expectedSessionId = null,
      expectedConversationGeneration = null,
    } = options || {};

    if (!VALID_SOURCES.has(source)) {
      throw new TypeError(`Invalid patch source "${String(source)}". Expected "manual" or "agent".`);
    }

    // Stale turn / session guard (Section 5 & QA A06)
    if (
      (expectedSessionId !== null && expectedSessionId !== state.sessionId) ||
      (expectedConversationGeneration !== null && expectedConversationGeneration !== conversationGeneration)
    ) {
      return {
        ok: false,
        partial: false,
        stale: true,
        updatedFields: [],
        unchangedFields: [],
        rejectedFields: [],
        conflicts: [],
        evaluationVersion: state.evaluationVersion,
      };
    }

    const validation = validator.validatePatch(patch);
    const updatedFields = [];
    const unchangedFields = [];
    const rejectedFields = [...validation.rejected];
    const createdConflicts = [];

    for (const [field, incomingValue] of Object.entries(validation.accepted)) {
      const hasExisting = Object.prototype.hasOwnProperty.call(state.profile, field);

      if (!hasExisting) {
        state.profile[field] = incomingValue;
        const revision = bumpFieldRevision(field);
        state.profileMetadata[field] = { source, revision };
        removeConflictsForField(field);
        updatedFields.push(field);
        continue;
      }

      const existingValue = state.profile[field];
      const existingSource = state.profileMetadata[field]?.source || 'manual';

      // Identical value: no change, preserve manual provenance if already manual
      if (valuesEqual(existingValue, incomingValue)) {
        if (source === 'manual' && existingSource !== 'manual') {
          state.profileMetadata[field] = {
            source: 'manual',
            revision: getFieldRevision(field),
          };
          removeConflictsForField(field);
        }
        unchangedFields.push(field);
        continue;
      }

      // Manual always supersedes agent or older manual values
      if (source === 'manual') {
        state.profile[field] = incomingValue;
        const revision = bumpFieldRevision(field);
        state.profileMetadata[field] = { source: 'manual', revision };
        removeConflictsForField(field);
        updatedFields.push(field);
        continue;
      }

      // Incoming agent value conflicts with existing manual or agent value -> hold for confirmation
      const conflict = upsertConflict({
        conflictId: conflictIdFactory(),
        sessionId: state.sessionId,
        field,
        currentValue: existingValue,
        currentSource: existingSource,
        currentRevision: getFieldRevision(field),
        proposedValue: incomingValue,
        proposedSource: 'agent',
        reason: existingSource === 'manual' ? 'manual_vs_agent' : 'agent_vs_agent',
        createdAt: nowFactory(),
      });
      createdConflicts.push(deepClone(conflict));
    }

    const profileChanged = updatedFields.length > 0;
    if (profileChanged) {
      state.evaluationVersion += 1;
      runEvaluation();
    }

    if (profileChanged || createdConflicts.length > 0) {
      notify();
    }

    const hasIssues = rejectedFields.length > 0 || createdConflicts.length > 0;
    return {
      ok: !hasIssues,
      partial: updatedFields.length > 0 && hasIssues,
      stale: false,
      updatedFields,
      unchangedFields,
      rejectedFields,
      conflicts: createdConflicts,
      evaluationVersion: state.evaluationVersion,
    };
  }

  function updateProfileField(field, value, options = {}) {
    return patchProfile({ [field]: value }, { source: 'manual', ...options });
  }

  function clearProfileField(field) {
    const existed = Object.prototype.hasOwnProperty.call(state.profile, field);
    const hadConflict = state.pendingConflicts.some((c) => c.field === field);

    if (!existed && !hadConflict) {
      return {
        ok: true,
        cleared: false,
        field,
        evaluationVersion: state.evaluationVersion,
      };
    }

    if (existed) {
      delete state.profile[field];
      delete state.profileMetadata[field];
      bumpFieldRevision(field);
    }
    removeConflictsForField(field);

    if (existed) {
      state.evaluationVersion += 1;
      runEvaluation();
    }
    notify();

    return {
      ok: true,
      cleared: existed,
      field,
      evaluationVersion: state.evaluationVersion,
    };
  }

  function resolveProfileConflict(conflictId, decision) {
    if (decision !== 'accept' && decision !== 'reject') {
      return {
        ok: false,
        code: 'invalid_decision',
        message: 'decision must be "accept" or "reject".',
      };
    }

    const idx = state.pendingConflicts.findIndex((c) => c.conflictId === conflictId);
    if (idx === -1) {
      return {
        ok: false,
        code: 'conflict_not_found_or_stale',
        message: 'Pending conflict no longer exists or was invalidated by a newer update.',
      };
    }

    const conflict = state.pendingConflicts[idx];
    const currentRev = getFieldRevision(conflict.field);

    // Reject stale confirmation if session or field revision changed
    if (conflict.sessionId !== state.sessionId || conflict.currentRevision !== currentRev) {
      state.pendingConflicts.splice(idx, 1);
      notify();
      return {
        ok: false,
        code: 'stale_conflict',
        field: conflict.field,
        message: 'Conflict is stale because the field or session has changed.',
      };
    }

    state.pendingConflicts.splice(idx, 1);

    if (decision === 'reject') {
      notify();
      return {
        ok: true,
        decision: 'reject',
        field: conflict.field,
        evaluationVersion: state.evaluationVersion,
      };
    }

    // Confirmed replacement retains user-confirmed ("manual") provenance
    state.profile[conflict.field] = conflict.proposedValue;
    const newRevision = bumpFieldRevision(conflict.field);
    state.profileMetadata[conflict.field] = { source: 'manual', revision: newRevision };
    state.evaluationVersion += 1;
    runEvaluation();
    notify();

    return {
      ok: true,
      decision: 'accept',
      field: conflict.field,
      value: conflict.proposedValue,
      source: 'manual',
      evaluationVersion: state.evaluationVersion,
    };
  }

  function evaluateEligibility({ query } = {}) {
    if (typeof query === 'string') {
      activeQuery = query;
    }
    const results = runEvaluation({ query: activeQuery });
    notify();
    return results;
  }

  function setLocale(locale) {
    if (!SUPPORTED_LOCALES.has(locale)) {
      return {
        ok: false,
        code: 'unsupported_locale',
        locale,
        supportedLocales: Array.from(SUPPORTED_LOCALES),
      };
    }
    if (state.uiLocale === locale) {
      return { ok: true, locale, changed: false };
    }
    state.uiLocale = locale;
    // Re-localize evaluation results without mutating profile or evaluationVersion
    runEvaluation();
    notify();
    return { ok: true, locale, changed: true };
  }

  /**
   * Section 5: Clears pending requests/conflicts and advances conversation generation;
   * preserves profile, metadata, evaluation results, and locale.
   */
  function resetConversation() {
    conversationGeneration += 1;
    state.pendingConflicts = [];
    notifyCancellation('reset_conversation');
    if (typeof onResetConversation === 'function') {
      onResetConversation({ sessionId: state.sessionId, conversationGeneration });
    }
    notify();
    return {
      ok: true,
      sessionId: state.sessionId,
      conversationGeneration,
      evaluationVersion: state.evaluationVersion,
    };
  }

  /**
   * Section 5: Clears profile, metadata, pending conflicts, starts a new anonymous session,
   * and recomputes evaluation results for an empty profile while preserving uiLocale.
   */
  function resetSession() {
    conversationGeneration += 1;
    const previousSessionId = state.sessionId;
    state.sessionId = sessionIdFactory();
    state.profile = {};
    state.profileMetadata = {};
    state.pendingConflicts = [];
    state.evaluationVersion = 0;
    fieldRevisions = {};
    activeQuery = '';

    notifyCancellation('reset_session');
    if (typeof onResetSession === 'function') {
      onResetSession({ previousSessionId, sessionId: state.sessionId, conversationGeneration });
    }

    runEvaluation();
    notify();
    return {
      ok: true,
      sessionId: state.sessionId,
      conversationGeneration,
      evaluationVersion: state.evaluationVersion,
    };
  }

  return Object.freeze({
    getState,
    getConversationGeneration,
    subscribe,
    onCancel,
    patchProfile,
    updateProfileField,
    clearProfileField,
    resolveProfileConflict,
    evaluateEligibility,
    setLocale,
    resetConversation,
    resetSession,
  });
}
