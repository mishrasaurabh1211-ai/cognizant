/**
 * Public entry point for the Haq Mera AI browser/Node M2 runtime.
 * Pure ESM (zero external dependencies, zero build step).
 */

import { createFieldValidator, validateFieldValue, validateProfilePatch } from './profile_validator.js';
import {
  createSchemeAdapter,
  extractEffectiveFailedRules,
  loadSchemeBundle,
  mapStatusToUiStatus,
} from './scheme_adapter.js';
import { createAppController } from './app_controller.js';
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
import {
  BackendClientError,
  createBackendClient,
  extractCatalogProfilePatch,
  extractJwtSubject,
} from './backend_client.js';
import {
  buildAgentTools,
  createAgentOrchestrator,
  createGeminiClient,
  createOpenAICompatibleClient,
  resolveReplyLocale,
} from './agent_orchestrator.js';

export {
  BackendClientError,
  buildAgentTools,
  classifySafeError,
  createAgentOrchestrator,
  createAppController,
  createBackendClient,
  createFieldValidator,
  createGeminiClient,
  createOpenAICompatibleClient,
  createSchemeAdapter,
  createTurnTrace,
  detectSensitivePatterns,
  extractCatalogProfilePatch,
  extractEffectiveFailedRules,
  extractJwtSubject,
  getLocalizedErrorMessage,
  getLocalizedPiiWarning,
  loadSchemeBundle,
  mapStatusToUiStatus,
  minimizeContextForPeer,
  resolveReplyLocale,
  sanitizeText,
  sanitizeUrlOrigin,
  validateFieldValue,
  validateProfilePatch,
};

export const PROVIDER_PRESETS = Object.freeze({
  gemini: Object.freeze({
    router: 'gemini',
    baseUrl: 'https:' + '//generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
  }),
  openai: Object.freeze({
    router: 'openai',
    baseUrl: 'https:' + '//api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
  }),
  groq: Object.freeze({
    router: 'groq',
    baseUrl: 'https:' + '//api.groq.com/openai/v1',
    defaultModel: 'openai/gpt-oss-20b',
  }),
  openrouter: Object.freeze({
    router: 'openrouter',
    baseUrl: 'https:' + '//openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
  }),
  custom: Object.freeze({
    router: 'openai-compatible',
    baseUrl: '',
    defaultModel: '',
  }),
});

/**
 * Builds a BYOK LLM client from M4 Settings UI values.
 * Returns null if no API key is configured (keeping zero-key mode active).
 */
export function createLlmClientFromSettings({
  provider = 'gemini',
  apiKey = '',
  model = '',
  baseUrl = '',
  fetchImpl = globalThis.fetch,
} = {}) {
  const trimmedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!trimmedKey) return null;

  const key = String(provider || 'gemini').trim().toLowerCase();
  const preset = PROVIDER_PRESETS[key] || PROVIDER_PRESETS.custom;
  const resolvedModel = (typeof model === 'string' && model.trim()) || preset.defaultModel;
  const resolvedBaseUrl = (typeof baseUrl === 'string' && baseUrl.trim()) || preset.baseUrl;

  if (!resolvedBaseUrl) {
    throw new Error('A valid baseUrl is required for custom OpenAI-compatible providers.');
  }

  if (key === 'gemini') {
    return createGeminiClient({
      apiKey: trimmedKey,
      model: resolvedModel,
      baseUrl: resolvedBaseUrl,
      router: preset.router,
      fetchImpl,
    });
  }

  return createOpenAICompatibleClient({
    apiKey: trimmedKey,
    model: resolvedModel,
    baseUrl: resolvedBaseUrl,
    router: preset.router,
    fetchImpl,
  });
}

/**
 * Synchronous factory when schemes, fieldCatalog, and manifest are already loaded.
 */
export function createHaqMeraRuntime({
  schemes,
  fieldCatalog,
  manifest = null,
  initialLocale = 'en',
  llmClient = null,
  backendClient = null,
  backendBaseUrl = '',
  getAuthToken = null,
  getUserId = null,
  profileConsentHandler = null,
  fetchImpl = globalThis.fetch,
  maxSteps = 3,
  allowedPeerOrigins = [],
  consentHandler = null,
  peerFetcher = null,
} = {}) {
  const schemeAdapter = createSchemeAdapter({ schemes, fieldCatalog, manifest });
  const controller = createAppController({ schemeAdapter, initialLocale });
  let resolvedBackend =
    backendClient ||
    (backendBaseUrl
      ? createBackendClient({ baseUrl: backendBaseUrl, getAuthToken, fetchImpl })
      : null);

  const agent = createAgentOrchestrator({
    controller,
    schemeAdapter,
    llmClient,
    backendClient: resolvedBackend,
    getUserId,
    profileConsentHandler,
    maxSteps,
    allowedPeerOrigins,
    consentHandler,
    peerFetcher,
  });

  return Object.freeze({
    schemeAdapter,
    controller,
    agent,
    getBackendClient() {
      return resolvedBackend;
    },
    configureBackend(settings = {}) {
      const {
        baseUrl = '',
        getAuthToken = null,
        getUserId: nextGetUserId,
        profileConsentHandler: nextConsentHandler,
        fetchImpl: nextFetchImpl = fetchImpl,
      } = settings || {};
      resolvedBackend = baseUrl
        ? createBackendClient({ baseUrl, getAuthToken, fetchImpl: nextFetchImpl })
        : null;
      agent.setBackendClient(resolvedBackend);
      if (nextGetUserId !== undefined) {
        agent.setUserIdProvider(typeof nextGetUserId === 'function' ? nextGetUserId : null);
      }
      if (nextConsentHandler !== undefined) {
        agent.setProfileConsentHandler(
          typeof nextConsentHandler === 'function' ? nextConsentHandler : null
        );
      }
      return Boolean(resolvedBackend && resolvedBackend.isConfigured());
    },
    clearBackend() {
      resolvedBackend = null;
      agent.setBackendClient(null);
      agent.setUserIdProvider(null);
      agent.setProfileConsentHandler(null);
    },
    configureLlm(settings) {
      const client = createLlmClientFromSettings(settings);
      agent.setLlmClient(client);
      return Boolean(client);
    },
    clearLlm() {
      agent.clearLlmClient();
    },
    destroy() {
      agent.destroy();
    },
  });
}

/**
 * Async browser bootstrapper: fetches manifest, 10 production schemes, and field_labels.json,
 * then initializes the shared controller and agent orchestrator.
 */
export async function bootHaqMeraRuntime({
  manifestUrl = '../data/schemes/source_audit_manifest.json',
  schemesBaseUrl = '../data/schemes/',
  fieldLabelsUrl = '../data/field_labels.json',
  fetchImpl = globalThis.fetch,
  ...runtimeOptions
} = {}) {
  const bundle = await loadSchemeBundle({
    manifestUrl,
    schemesBaseUrl,
    fieldLabelsUrl,
    fetchImpl,
  });
  return createHaqMeraRuntime({
    ...bundle,
    fetchImpl,
    ...runtimeOptions,
  });
}
