/**
 * Controlled FastAPI Backend Client for Haq Mera AI (M2 Browser/Node Runtime).
 * Pure ESM (zero external dependencies).
 *
 * Wraps Feature A (Secure User Profiles) and Feature B (Continuous Scheme Monitoring):
 *   - POST/GET/PUT/DELETE /api/profiles/{user_id}
 *   - POST /api/profiles/{user_id}/consent
 *   - GET/PUT /api/profiles/{user_id}/preferences
 *   - GET /api/monitoring/status, /api/monitoring/updates
 *   - GET /api/schemes/history/{scheme_id}
 *   - GET /api/matching/results
 */

const SUPPORTED_LOCALES = new Set(['en', 'hi', 'bn']);
const ALLOWED_CONSENT_TYPES = new Set(['profile_storage', 'notifications']);
const ALLOWED_CHANNELS = new Set(['web', 'sms', 'voice', 'email']);

export class BackendClientError extends Error {
  constructor(message, { code = 'backend_error', status = 0 } = {}) {
    super(message);
    this.name = 'BackendClientError';
    this.code = code;
    this.status = status;
  }
}

function normalizeBaseUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return '';
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BackendClientError('Invalid backend baseUrl.', { code: 'invalid_base_url' });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new BackendClientError('Backend baseUrl must use http or https.', {
      code: 'invalid_base_url',
    });
  }
  return trimmed;
}

function requireUserId(userId) {
  const cleaned = typeof userId === 'string' ? userId.trim() : String(userId ?? '').trim();
  if (!cleaned) {
    throw new BackendClientError('user_id is required for authenticated profile operations.', {
      code: 'missing_user_id',
    });
  }
  return encodeURIComponent(cleaned);
}

/**
 * Safely maps an M3 ProfileOutput JSON object into:
 *   - `patch`: only canonical keys present in data/field_labels.json (coercing Decimal strings to numbers)
 *   - `preferredLanguage`: validated locale ("en" | "hi" | "bn") or null
 *   - `ignoredFields`: non-catalog metadata keys (district, areas_of_interest, user_id, etc.)
 *
 * Missing/null fields are omitted so deterministic evaluation keeps them as "unknown".
 */
/**
 * Extracts the `sub` claim from a JWT payload for client-side route construction only.
 * Does NOT verify signatures or expiry — the FastAPI backend remains the sole auth authority.
 */
export function extractJwtSubject(token) {
  if (typeof token !== 'string') return null;
  const cleaned = token.trim().replace(/^Bearer\s+/i, '');
  const parts = cleaned.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const decoded =
      typeof globalThis.atob === 'function'
        ? globalThis.atob(padded)
        : Buffer.from(padded, 'base64').toString('utf8');
    const payload = JSON.parse(decoded);
    const sub = typeof payload?.sub === 'string' ? payload.sub.trim() : '';
    return sub || null;
  } catch {
    return null;
  }
}

export function extractCatalogProfilePatch(backendProfile, validator) {
  const patch = {};
  const ignoredFields = [];
  let preferredLanguage = null;

  if (!backendProfile || typeof backendProfile !== 'object') {
    return { patch, preferredLanguage, ignoredFields };
  }

  if (
    typeof backendProfile.preferred_language === 'string' &&
    SUPPORTED_LOCALES.has(backendProfile.preferred_language)
  ) {
    preferredLanguage = backendProfile.preferred_language;
  }

  for (const [key, rawValue] of Object.entries(backendProfile)) {
    if (rawValue === null || rawValue === undefined) continue;

    if (!validator || typeof validator.hasField !== 'function' || !validator.hasField(key)) {
      ignoredFields.push(key);
      continue;
    }

    const def = typeof validator.getFieldDef === 'function' ? validator.getFieldDef(key) : null;
    let candidate = rawValue;

    // Coerce numeric strings serialized from Python Decimal (e.g. annual_family_income: "120000.00")
    if (def?.value_type === 'number' && typeof rawValue === 'string' && rawValue.trim() !== '') {
      const parsedNum = Number(rawValue);
      if (Number.isFinite(parsedNum)) {
        candidate = parsedNum;
      }
    }

    const check = validator.validateField(key, candidate);
    if (check && check.ok) {
      patch[key] = check.value;
    } else {
      ignoredFields.push(key);
    }
  }

  return { patch, preferredLanguage, ignoredFields };
}

/**
 * Creates a controlled FastAPI client for the browser/Node runtime.
 * Auth tokens are passed strictly via Authorization header and never logged or placed in URLs.
 */
export function createBackendClient({
  baseUrl = '',
  getAuthToken = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);

  async function request(method, path, { body = undefined, signal = undefined } = {}) {
    if (!normalizedBaseUrl) {
      throw new BackendClientError('Backend API baseUrl is not configured.', {
        code: 'backend_not_configured',
      });
    }
    if (typeof fetchImpl !== 'function') {
      throw new BackendClientError('Fetch implementation is unavailable.', {
        code: 'fetch_unavailable',
      });
    }

    const headers = { Accept: 'application/json' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const token = typeof getAuthToken === 'function' ? await getAuthToken() : null;
    if (typeof token === 'string' && token.trim()) {
      headers.Authorization = `Bearer ${token.trim()}`;
    }

    let response;
    try {
      response = await fetchImpl(`${normalizedBaseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new BackendClientError('Backend request cancelled.', { code: 'aborted' });
      }
      throw new BackendClientError('Backend service unreachable.', { code: 'network_error' });
    }

    const contentType = response.headers?.get?.('content-type') || '';
    const isJson = contentType.includes('application/json');
    let data = null;
    if (response.status !== 204) {
      try {
        data = isJson ? await response.json() : await response.text();
      } catch {
        data = null;
      }
    }

    if (!response.ok) {
      const code =
        response.status === 401
          ? 'unauthorized'
          : response.status === 403
            ? 'forbidden'
            : response.status === 404
              ? 'not_found'
              : response.status === 422
                ? 'validation_error'
                : 'http_error';
      throw new BackendClientError(`Backend request failed (${response.status}).`, {
        code,
        status: response.status,
      });
    }

    return data;
  }

  return Object.freeze({
    isConfigured() {
      return Boolean(normalizedBaseUrl);
    },

    // --- Feature A: Secure User Profile Management ---

    async createProfile(payload, { signal } = {}) {
      if (!payload || payload.consent_given !== true) {
        throw new BackendClientError(
          'Explicit user consent (consent_given: true) is required before storing a profile.',
          { code: 'consent_required', status: 403 }
        );
      }
      return request('POST', '/api/profiles', { body: payload, signal });
    },

    async getProfile(userId, { signal } = {}) {
      const safeId = requireUserId(userId);
      return request('GET', `/api/profiles/${safeId}`, { signal });
    },

    async updateProfile(userId, payload, { signal } = {}) {
      const safeId = requireUserId(userId);
      if (!payload || typeof payload !== 'object') {
        throw new BackendClientError('Profile update payload must be an object.', {
          code: 'validation_error',
        });
      }
      return request('PUT', `/api/profiles/${safeId}`, { body: payload, signal });
    },

    async deleteProfile(userId, { signal } = {}) {
      const safeId = requireUserId(userId);
      return request('DELETE', `/api/profiles/${safeId}`, { signal });
    },

    async recordConsent(
      userId,
      { consent_type, granted, policy_version = '1.0' } = {},
      { signal } = {}
    ) {
      const safeId = requireUserId(userId);
      if (!ALLOWED_CONSENT_TYPES.has(consent_type)) {
        throw new BackendClientError('Invalid consent_type.', { code: 'validation_error' });
      }
      if (typeof granted !== 'boolean') {
        throw new BackendClientError('granted must be a strict boolean.', {
          code: 'validation_error',
        });
      }
      return request('POST', `/api/profiles/${safeId}/consent`, {
        body: { consent_type, granted, policy_version },
        signal,
      });
    },

    async getPreferences(userId, { signal } = {}) {
      const safeId = requireUserId(userId);
      return request('GET', `/api/profiles/${safeId}/preferences`, { signal });
    },

    async updatePreferences(
      userId,
      { opt_in, channel = 'web', preferred_language = 'en' } = {},
      { signal } = {}
    ) {
      const safeId = requireUserId(userId);
      if (typeof opt_in !== 'boolean') {
        throw new BackendClientError('opt_in must be a strict boolean.', {
          code: 'validation_error',
        });
      }
      if (!ALLOWED_CHANNELS.has(channel)) {
        throw new BackendClientError('Invalid notification channel.', { code: 'validation_error' });
      }
      if (!SUPPORTED_LOCALES.has(preferred_language)) {
        throw new BackendClientError('Unsupported preferred_language.', {
          code: 'validation_error',
        });
      }
      return request('PUT', `/api/profiles/${safeId}/preferences`, {
        body: { opt_in, channel, preferred_language },
        signal,
      });
    },

    // --- Feature B: Continuous Government Scheme Monitoring ---

    async getMonitoringStatus({ signal } = {}) {
      return request('GET', '/api/monitoring/status', { signal });
    },

    async getMonitoringUpdates({ verifiedOnly = true, schemeId = '', signal } = {}) {
      const params = new URLSearchParams();
      if (verifiedOnly) params.set('verified_only', 'true');
      if (typeof schemeId === 'string' && schemeId.trim()) {
        params.set('scheme_id', schemeId.trim());
      }
      const qs = params.toString() ? `?${params.toString()}` : '';
      const raw = await request('GET', `/api/monitoring/updates${qs}`, { signal });
      const items = Array.isArray(raw) ? raw : Array.isArray(raw?.updates) ? raw.updates : [];
      // Defense-in-depth: never treat unverified scrapes as verified updates
      return verifiedOnly ? items.filter((u) => u && u.verification_status === 'verified') : items;
    },

    async getSchemeHistory(schemeId, { signal } = {}) {
      const cleaned = typeof schemeId === 'string' ? schemeId.trim() : '';
      if (!cleaned) {
        throw new BackendClientError('scheme_id is required.', { code: 'validation_error' });
      }
      return request('GET', `/api/schemes/history/${encodeURIComponent(cleaned)}`, { signal });
    },

    async getMatchingResults({ userId = '', signal } = {}) {
      const qs =
        typeof userId === 'string' && userId.trim()
          ? `?user_id=${encodeURIComponent(userId.trim())}`
          : '';
      const raw = await request('GET', `/api/matching/results${qs}`, { signal });
      return Array.isArray(raw) ? raw : Array.isArray(raw?.results) ? raw.results : [];
    },
  });
}
