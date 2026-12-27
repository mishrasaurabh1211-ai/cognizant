/**
 * Independent M2 privacy, PII detection, credential scrubbing, and peer context minimization.
 * Implements docs/frontend_agent_integration.md Sections 6 & 7.
 * Pure ESM (browser + Node compatible, zero external dependencies).
 */

const PII_PATTERNS = [
  { type: 'aadhaar', regex: /\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b/g },
  { type: 'pan', regex: /\b[A-Z]{5}\d{4}[A-Z]\b/gi },
  { type: 'email', regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi },
  { type: 'ifsc', regex: /\b[A-Z]{4}0[A-Z0-9]{6}\b/gi },
  { type: 'bank_account', regex: /\b(?:account|a\/c|acct|bank\s*account)\s*(?:no\.?|number|#|:|-)?\s*\d{9,18}\b/gi },
  { type: 'phone', regex: /(?<!\d)(?:\+91[\s-]?|0)?[6-9]\d{9}(?!\d)/g },
];

const SECRET_PATTERNS = [
  { type: 'bearer_token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi },
  { type: 'api_key', regex: /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9]{16,}|xai-[A-Za-z0-9_-]{16,})\b/g },
  { type: 'query_secret', regex: /([?&](?:key|api_key|apikey|token|access_token|secret)=)[^&\s]+/gi },
  { type: 'header_secret', regex: /\b(?:x-api-key|x-goog-api-key|authorization)\s*[:=]\s*[^\s,;]+/gi },
];

const LOCALIZED_PII_WARNINGS = {
  en: 'For your privacy, please do not share personal identifiers such as Aadhaar, PAN, phone number, email, or bank account details. Share only anonymous eligibility details (like age, state, income, or category).',
  hi: 'आपकी गोपनीयता के लिए, कृपया आधार, पैन, फ़ोन नंबर, ईमेल या बैंक खाता विवरण जैसी व्यक्तिगत जानकारी साझा न करें। केवल अनाम पात्रता विवरण (जैसे आयु, राज्य, आय या श्रेणी) साझा करें।',
  bn: 'আপনার গোপনীয়তার জন্য অনুগ্রহ করে আধার, প্যান, ফোন নম্বর, ইমেইল বা ব্যাংক অ্যাকাউন্টের মতো ব্যক্তিগত তথ্য শেয়ার করবেন না। শুধুমাত্র বেনামী যোগ্যতার তথ্য (যেমন বয়স, রাজ্য, আয় বা শ্রেণি) জানান।',
};

const LOCALIZED_ERRORS = {
  missing_api_key: {
    en: 'No API key is configured. You can add a key in Settings to use conversational mode, or continue checking eligibility manually right away.',
    hi: 'कोई API कुंजी कॉन्फ़िगर नहीं की गई है। बातचीत मोड के लिए सेटिंग्स में कुंजी जोड़ें, या मैन्युअल रूप से पात्रता की जाँच जारी रखें।',
    bn: 'কোনো API কী সেট করা নেই। কথোপকথন মোডের জন্য সেটিংসে কী যোগ করুন, অথবা এখনই ম্যানুয়ালি যোগ্যতা যাচাই চালিয়ে যান।',
  },
  auth_failed: {
    en: 'The configured API key was rejected by the provider. Please check Settings or continue manually.',
    hi: 'प्रदाता द्वारा कॉन्फ़िगर की गई API कुंजी अस्वीकार कर दी गई। कृपया सेटिंग्स जाँचें या मैन्युअल रूप से जारी रखें।',
    bn: 'প্রোভাইডার আপনার API কী গ্রহণ করেনি। অনুগ্রহ করে সেটিংস যাচাই করুন অথবা ম্যানুয়ালি চালিয়ে যান।',
  },
  rate_limited: {
    en: 'The model provider rate limit was reached. Please wait a moment and try again, or continue manually.',
    hi: 'मॉडल प्रदाता की दर सीमा पूरी हो गई है। कृपया थोड़ी देर बाद फिर प्रयास करें, या मैन्युअल रूप से जारी रखें।',
    bn: 'মডেল প্রোভাইডারের রেট লিমিট পূর্ণ হয়েছে। একটু পরে আবার চেষ্টা করুন অথবা ম্যানুয়ালি চালিয়ে যান।',
  },
  network_or_cors: {
    en: 'Could not reach the model provider due to a network or CORS error. Your profile and results are preserved.',
    hi: 'नेटवर्क या CORS त्रुटि के कारण मॉडल प्रदाता से संपर्क नहीं हो सका। आपकी प्रोफ़ाइल और परिणाम सुरक्षित हैं।',
    bn: 'নেটওয়ার্ক বা CORS ত্রুটির কারণে মডেল প্রোভাইডারের সাথে সংযোগ করা যায়নি। আপনার প্রোফাইল ও ফলাফল সুরক্ষিত আছে।',
  },
  cancelled: {
    en: 'This request was cancelled.',
    hi: 'यह अनुरोध रद्द कर दिया गया।',
    bn: 'এই অনুরোধটি বাতিল করা হয়েছে।',
  },
  step_limit: {
    en: 'The assistant reached its step limit for this turn. Your saved profile and deterministic results remain intact.',
    hi: 'सहायक इस चरण की अधिकतम सीमा तक पहुँच गया। आपकी सहेजी गई प्रोफ़ाइल और परिणाम सुरक्षित हैं।',
    bn: 'সহকারী এই ধাপের সর্বোচ্চ সীমায় পৌঁছেছে। আপনার সংরক্ষিত প্রোফাইল ও ফলাফল অক্ষত রয়েছে।',
  },
  provider_error: {
    en: 'The assistant could not complete this request due to a provider error. Your profile and results are preserved.',
    hi: 'प्रदाता त्रुटि के कारण सहायक यह अनुरोध पूरा नहीं कर सका। आपकी प्रोफ़ाइल और परिणाम सुरक्षित हैं।',
    bn: 'প্রোভাইডার ত্রুটির কারণে অনুরোধটি সম্পূর্ণ করা যায়নি। আপনার প্রোফাইল ও ফলাফল সুরক্ষিত আছে।',
  },
};

function pickLocale(locale) {
  return locale === 'hi' || locale === 'bn' ? locale : 'en';
}

/**
 * Inspects text for PII and secret credentials without returning raw matched values.
 */
export function detectSensitivePatterns(text) {
  if (typeof text !== 'string' || !text) {
    return { hasPii: false, hasSecrets: false, piiTypes: [], secretTypes: [] };
  }

  const piiTypes = [];
  for (const { type, regex } of PII_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(text)) {
      piiTypes.push(type);
    }
  }

  const secretTypes = [];
  for (const { type, regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(text)) {
      secretTypes.push(type);
    }
  }

  return {
    hasPii: piiTypes.length > 0,
    hasSecrets: secretTypes.length > 0,
    piiTypes,
    secretTypes,
  };
}

/**
 * Redacts PII and secret credentials from any free-form string before logging or displaying.
 */
export function sanitizeText(text) {
  if (typeof text !== 'string') return '';
  let output = text;

  for (const { type, regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    if (type === 'query_secret') {
      output = output.replace(regex, '$1[REDACTED]');
    } else {
      output = output.replace(regex, `[REDACTED_${type.toUpperCase()}]`);
    }
  }

  for (const { type, regex } of PII_PATTERNS) {
    regex.lastIndex = 0;
    output = output.replace(regex, `[REDACTED_${type.toUpperCase()}]`);
  }

  return output;
}

/**
 * Strips path, query parameters, fragments, and embedded credentials, leaving only origin.
 */
export function sanitizeUrlOrigin(urlString) {
  if (typeof urlString !== 'string' || !urlString.trim()) return null;
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function getLocalizedPiiWarning(locale = 'en') {
  return LOCALIZED_PII_WARNINGS[pickLocale(locale)];
}

export function getLocalizedErrorMessage(code, locale = 'en') {
  const table = LOCALIZED_ERRORS[code] || LOCALIZED_ERRORS.provider_error;
  return table[pickLocale(locale)];
}

/**
 * Classifies a provider/runtime error into a safe code + localized message without leaking raw secrets.
 */
export function classifySafeError(err, locale = 'en') {
  const status = err?.status || err?.statusCode || null;
  const codeHint = err?.code || '';
  const name = err?.name || '';
  const rawMessage = typeof err?.message === 'string' ? err.message : '';

  let code = 'provider_error';
  if (name === 'AbortError' || codeHint === 'cancelled') {
    code = 'cancelled';
  } else if (codeHint === 'missing_api_key') {
    code = 'missing_api_key';
  } else if (codeHint === 'step_limit') {
    code = 'step_limit';
  } else if (status === 401 || status === 403 || /unauthorized|invalid.*key|forbidden/i.test(rawMessage)) {
    code = 'auth_failed';
  } else if (status === 429 || /rate\s*limit|quota/i.test(rawMessage)) {
    code = 'rate_limited';
  } else if (name === 'TypeError' || /failed to fetch|network|cors|econnrefused/i.test(rawMessage)) {
    code = 'network_or_cors';
  }

  return {
    code,
    message: getLocalizedErrorMessage(code, locale),
  };
}

/**
 * Data minimization for cross-origin peer requests: returns ONLY explicitly allowlisted keys.
 */
export function minimizeContextForPeer(profile, allowedFields = []) {
  if (!profile || typeof profile !== 'object') return {};
  const allowed = new Set(Array.isArray(allowedFields) ? allowedFields : []);
  const minimized = {};
  for (const field of allowed) {
    if (Object.prototype.hasOwnProperty.call(profile, field)) {
      minimized[field] = profile[field];
    }
  }
  return minimized;
}
