"""
M2 Government Scheme Monitoring Extraction & Alert Formatting Agent.

Aligns with M3's StagedSchemeUpdate contract in services/monitor_schemes.py:
- Populates `extracted_payload` and `localized_summary` ("en" / "hi" / "bn").
- Supports pluggable LLM extraction with strict JSON validation + deterministic
  zero-key fallback so M1/M3/M4 can run tests without an LLM API key.
- Hard guardrails:
  1. Never promotes `verification_status` away from "unverified".
  2. Never fabricates benefit amounts, deadlines, URLs, or official approvals.
  3. Flags missing/ambiguous details for M3 manual review.
"""

from __future__ import annotations

import json
import re
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urlparse

ALLOWED_CHANGE_TYPES = frozenset(
    {
        "new_scheme",
        "eligibility_change",
        "benefit_change",
        "deadline_update",
        "general_update",
    }
)
SUPPORTED_LOCALES = ("en", "hi", "bn")

LLMExtractorFn = Callable[[str, str], Any]

SYSTEM_EXTRACTION_PROMPT = (
    "You are Haq Mera AI's Government Scheme Monitoring Extraction Agent. "
    "Extract ONLY facts explicitly stated in the provided official government notice. "
    "Rules: "
    "(1) Never invent or estimate benefit amounts, deadlines, eligibility conditions, or URLs. "
    "(2) Use null for absent scalar fields and [] for absent lists. "
    "(3) Do not claim official government approval or mark the scheme as verified. "
    "(4) Return strict JSON with keys: scheme_name, change_type, summary, benefits, "
    "eligibility_notes, required_documents, application_deadline, official_application_url, "
    "ambiguities, localized_summary (with en, hi, bn keys)."
)

_DEADLINE_RE = re.compile(
    r"(?:last\s+date|deadline|apply\s+by|valid\s+(?:till|until)|due\s+date)"
    r"[\s:,-]*([0-9]{1,2}\s+[A-Za-z]{3,9}\s+[0-9]{4}|[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{1,2}/[0-9]{1,2}/[0-9]{4})",
    re.IGNORECASE,
)
_BENEFIT_RE = re.compile(
    r"(?:rs\.?|inr|₹)\s*[0-9,]+(?:\.[0-9]{1,2})?(?:\s*(?:per\s+month|per\s+year|annually|monthly|one[- ]time|lakh|thousand))?",
    re.IGNORECASE,
)
_URL_RE = re.compile(r"https?://[^\s)\]>\"']+", re.IGNORECASE)
_DOCUMENT_KEYWORDS: Tuple[Tuple[str, str], ...] = (
    ("income certificate", "Income Certificate"),
    ("domicile certificate", "Domicile Certificate"),
    ("caste certificate", "Caste Certificate"),
    ("bank passbook", "Bank Passbook"),
    ("bank account", "Bank Account Details"),
    ("ration card", "Ration Card"),
    ("birth certificate", "Birth Certificate"),
    ("age proof", "Age Proof"),
    ("school certificate", "School/Institution Certificate"),
    ("land record", "Land Ownership Record"),
    ("identity proof", "Government Identity Proof"),
)
_ELIGIBILITY_CUES = (
    "eligib",
    "age ",
    "aged ",
    "income",
    "resident",
    "citizen",
    "student",
    "farmer",
    "women",
    "family",
    "bpl",
)

_PRELIMINARY_DISCLAIMER: Dict[str, str] = {
    "en": "Preliminary update pending verification against the official source; not official government approval.",
    "hi": "यह आधिकारिक स्रोत से सत्यापन के अधीन प्रारंभिक जानकारी है; इसे आधिकारिक सरकारी स्वीकृति न मानें।",
    "bn": "এটি সরকারি উৎসের সঙ্গে যাচাইসাপেক্ষ প্রাথমিক তথ্য; এটি সরকারি অনুমোদন নয়।",
}

_VERIFIED_ALERT_TEMPLATES: Dict[str, str] = {
    "en": (
        "Haq Mera AI update: You may be eligible for {scheme_label} ({change_label}). "
        "{summary} Official source: {source_url} (verified: {last_verified}). "
        "Note: This is a preliminary rule-based check, not official government approval."
    ),
    "hi": (
        "हक मेरा AI अपडेट: आप {scheme_label} ({change_label}) के लिए संभावित रूप से पात्र हो सकते हैं। "
        "{summary} आधिकारिक स्रोत: {source_url} (सत्यापित: {last_verified})। "
        "नोट: यह प्रारंभिक नियम-आधारित जांच है, आधिकारिक सरकारी स्वीकृति नहीं।"
    ),
    "bn": (
        "হক মেরা AI আপডেট: আপনি {scheme_label} ({change_label})-এর জন্য সম্ভাব্যভাবে যোগ্য হতে পারেন। "
        "{summary} সরকারি উৎস: {source_url} (যাচাইকৃত: {last_verified})। "
        "দ্রষ্টব্য: এটি প্রাথমিক নিয়ম-ভিত্তিক যাচাই, সরকারি অনুমোদন নয়।"
    ),
}

_CHANGE_LABELS: Dict[str, Dict[str, str]] = {
    "new_scheme": {"en": "new scheme", "hi": "नई योजना", "bn": "নতুন প্রকল্প"},
    "eligibility_change": {"en": "eligibility updated", "hi": "पात्रता में बदलाव", "bn": "যোগ্যতার শর্ত পরিবর্তন"},
    "benefit_change": {"en": "benefit revised", "hi": "लाभ राशि में बदलाव", "bn": "সুবিধা সংশোধিত"},
    "deadline_update": {"en": "deadline updated", "hi": "अंतिम तिथि अपडेट", "bn": "আবেদনের শেষ তারিখ আপডেট"},
    "general_update": {"en": "scheme update", "hi": "योजना अपडेट", "bn": "প্রকল্প আপডেট"},
}


def _clean_optional_str(value: Any, max_len: int = 400) -> Optional[str]:
    if not isinstance(value, str):
        return None
    cleaned = " ".join(value.split()).strip()
    if not cleaned:
        return None
    return cleaned[:max_len]


def _clean_str_list(value: Any, max_items: int = 12, max_len: int = 240) -> List[str]:
    if not isinstance(value, list):
        return []
    seen = set()
    items: List[str] = []
    for raw in value:
        cleaned = _clean_optional_str(raw, max_len=max_len)
        if cleaned and cleaned.lower() not in seen:
            seen.add(cleaned.lower())
            items.append(cleaned)
        if len(items) >= max_items:
            break
    return items


def _sanitize_http_url(value: Any) -> Optional[str]:
    cleaned = _clean_optional_str(value, max_len=500)
    if not cleaned:
        return None
    cleaned = cleaned.rstrip(".,;:")
    parsed = urlparse(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    return cleaned


def _strip_json_fences(raw_text: str) -> str:
    text = raw_text.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s*```$", "", text)
    return text.strip()


def _infer_change_type(raw_text: str, current_change_type: str = "general_update") -> str:
    if current_change_type in ALLOWED_CHANGE_TYPES and current_change_type != "general_update":
        return current_change_type
    lower = raw_text.lower()
    if any(tok in lower for tok in ("newly launched", "new scheme", "announces launch", "launched a new")):
        return "new_scheme"
    if _DEADLINE_RE.search(raw_text) or "deadline" in lower or "last date" in lower:
        return "deadline_update"
    if any(tok in lower for tok in ("revised benefit", "enhanced to", "increased to", "monthly assistance")) or _BENEFIT_RE.search(raw_text):
        if any(tok in lower for tok in ("eligib", "age limit", "income limit", "criteria revised")):
            return "eligibility_change"
        return "benefit_change"
    if any(tok in lower for tok in ("eligib", "age limit", "income limit", "criteria")):
        return "eligibility_change"
    return "general_update"


def _build_default_localized_summary(
    scheme_id: str,
    scheme_name: Optional[str],
    change_type: str,
    summary_en: Optional[str],
    deadline: Optional[str],
    benefits: List[str],
) -> Dict[str, str]:
    label = scheme_name or scheme_id
    change_en = _CHANGE_LABELS.get(change_type, _CHANGE_LABELS["general_update"])["en"]
    change_hi = _CHANGE_LABELS.get(change_type, _CHANGE_LABELS["general_update"])["hi"]
    change_bn = _CHANGE_LABELS.get(change_type, _CHANGE_LABELS["general_update"])["bn"]

    extras_en: List[str] = []
    if benefits:
        extras_en.append(f"Mentioned benefit: {benefits[0]}.")
    if deadline:
        extras_en.append(f"Mentioned deadline: {deadline}.")
    detail_en = summary_en or f"Detected {change_en} for {label}."
    if extras_en and not summary_en:
        detail_en = f"{detail_en} {' '.join(extras_en)}"

    hi_parts = [f"{label} के लिए {change_hi} दर्ज किया गया है।"]
    if benefits:
        hi_parts.append(f"उल्लिखित लाभ: {benefits[0]}।")
    if deadline:
        hi_parts.append(f"अंतिम तिथि: {deadline}।")
    hi_parts.append(_PRELIMINARY_DISCLAIMER["hi"])

    bn_parts = [f"{label}-এর জন্য {change_bn} শনাক্ত হয়েছে।"]
    if benefits:
        bn_parts.append(f"উল্লিখিত সুবিধা: {benefits[0]}।")
    if deadline:
        bn_parts.append(f"শেষ তারিখ: {deadline}।")
    bn_parts.append(_PRELIMINARY_DISCLAIMER["bn"])

    return {
        "en": f"{detail_en} {_PRELIMINARY_DISCLAIMER['en']}".strip(),
        "hi": " ".join(hi_parts).strip(),
        "bn": " ".join(bn_parts).strip(),
    }


def deterministic_extract_notice(
    raw_text: str,
    *,
    scheme_id: str,
    source_url: Optional[str] = None,
    current_change_type: str = "general_update",
) -> Tuple[Dict[str, Any], Dict[str, str]]:
    """
    Zero-key deterministic parser for official government notices.
    Extracts only text-grounded spans and marks gaps in `ambiguities`.
    """
    cleaned_text = (raw_text or "").strip()
    if not cleaned_text:
        ambiguities = ["Empty notice text; manual review required before promotion."]
        payload = {
            "scheme_id": scheme_id,
            "scheme_name": None,
            "change_type": "general_update",
            "summary": None,
            "benefits": [],
            "eligibility_notes": [],
            "required_documents": [],
            "application_deadline": None,
            "official_application_url": None,
            "official_source_url": _sanitize_http_url(source_url),
            "ambiguities": ambiguities,
            "extraction_mode": "deterministic_fallback",
            "requires_manual_review": True,
        }
        localized = _build_default_localized_summary(
            scheme_id, None, "general_update", None, None, []
        )
        return payload, localized

    lines = [line.strip() for line in cleaned_text.splitlines() if line.strip()]
    first_line = lines[0][:140] if lines else None
    scheme_name = first_line if first_line and len(first_line) <= 100 else None

    benefits = _clean_str_list([m.group(0) for m in _BENEFIT_RE.finditer(cleaned_text)])
    deadline_match = _DEADLINE_RE.search(cleaned_text)
    deadline = _clean_optional_str(deadline_match.group(1)) if deadline_match else None

    lower = cleaned_text.lower()
    documents = [label for kw, label in _DOCUMENT_KEYWORDS if kw in lower]

    sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+|\n+", cleaned_text) if s.strip()]
    eligibility_notes = _clean_str_list(
        [s for s in sentences if any(cue in s.lower() for cue in _ELIGIBILITY_CUES)],
        max_items=6,
    )

    urls = [_sanitize_http_url(m.group(0)) for m in _URL_RE.finditer(cleaned_text)]
    valid_urls = [u for u in urls if u]
    app_url = valid_urls[0] if valid_urls else None

    change_type = _infer_change_type(cleaned_text, current_change_type)
    summary = _clean_optional_str(" ".join(sentences[:2]), max_len=280)

    ambiguities: List[str] = []
    if not eligibility_notes:
        ambiguities.append("No explicit eligibility criteria extracted; verify against full official notice.")
    if not benefits:
        ambiguities.append("No explicit benefit amount extracted.")
    if not deadline:
        ambiguities.append("No explicit application deadline extracted.")

    payload: Dict[str, Any] = {
        "scheme_id": scheme_id,
        "scheme_name": scheme_name,
        "change_type": change_type,
        "summary": summary,
        "benefits": benefits,
        "eligibility_notes": eligibility_notes,
        "required_documents": documents,
        "application_deadline": deadline,
        "official_application_url": app_url,
        "official_source_url": _sanitize_http_url(source_url),
        "ambiguities": ambiguities,
        "extraction_mode": "deterministic_fallback",
        "requires_manual_review": bool(ambiguities),
    }
    localized = _build_default_localized_summary(
        scheme_id, scheme_name, change_type, summary, deadline, benefits
    )
    return payload, localized


def _validate_llm_extraction(
    raw_output: Any,
    *,
    scheme_id: str,
    source_url: Optional[str],
    current_change_type: str,
) -> Tuple[Dict[str, Any], Dict[str, str]]:
    if isinstance(raw_output, str):
        parsed = json.loads(_strip_json_fences(raw_output))
    elif isinstance(raw_output, dict):
        parsed = raw_output
    else:
        raise ValueError("LLM extraction output must be a JSON string or dict.")

    if not isinstance(parsed, dict):
        raise ValueError("Parsed LLM extraction output must be a JSON object.")

    raw_ct = parsed.get("change_type")
    change_type = (
        raw_ct
        if isinstance(raw_ct, str) and raw_ct in ALLOWED_CHANGE_TYPES
        else (current_change_type if current_change_type in ALLOWED_CHANGE_TYPES else "general_update")
    )

    scheme_name = _clean_optional_str(parsed.get("scheme_name"), max_len=140)
    summary = _clean_optional_str(parsed.get("summary"), max_len=320)
    benefits = _clean_str_list(parsed.get("benefits"))
    eligibility_notes = _clean_str_list(parsed.get("eligibility_notes"))
    required_documents = _clean_str_list(parsed.get("required_documents"))
    deadline = _clean_optional_str(parsed.get("application_deadline"), max_len=80)
    app_url = _sanitize_http_url(parsed.get("official_application_url"))
    ambiguities = _clean_str_list(parsed.get("ambiguities"))

    payload: Dict[str, Any] = {
        "scheme_id": scheme_id,
        "scheme_name": scheme_name,
        "change_type": change_type,
        "summary": summary,
        "benefits": benefits,
        "eligibility_notes": eligibility_notes,
        "required_documents": required_documents,
        "application_deadline": deadline,
        "official_application_url": app_url,
        "official_source_url": _sanitize_http_url(source_url),
        "ambiguities": ambiguities,
        "extraction_mode": "llm_validated",
        "requires_manual_review": bool(ambiguities),
    }

    defaults = _build_default_localized_summary(
        scheme_id, scheme_name, change_type, summary, deadline, benefits
    )
    raw_loc = parsed.get("localized_summary") if isinstance(parsed.get("localized_summary"), dict) else {}
    localized: Dict[str, str] = {}
    for lang in SUPPORTED_LOCALES:
        candidate = _clean_optional_str(raw_loc.get(lang), max_len=400)
        localized[lang] = candidate if candidate else defaults[lang]

    return payload, localized


def extract_scheme_update(
    raw_text: str,
    *,
    scheme_id: str,
    source_url: Optional[str] = None,
    current_change_type: str = "general_update",
    llm_extractor: Optional[LLMExtractorFn] = None,
) -> Tuple[Dict[str, Any], Dict[str, str]]:
    """
    Runs LLM-backed structured extraction when `llm_extractor` is provided,
    strictly validating output and falling back safely to deterministic extraction
    if the LLM is absent, fails, or returns malformed JSON.
    """
    cleaned_text = (raw_text or "").strip()
    if not cleaned_text or llm_extractor is None:
        return deterministic_extract_notice(
            cleaned_text,
            scheme_id=scheme_id,
            source_url=source_url,
            current_change_type=current_change_type,
        )

    user_prompt = (
        f"scheme_id: {scheme_id}\n"
        f"official_source_url: {source_url or 'unknown'}\n"
        f"detected_change_type: {current_change_type}\n"
        f"--- OFFICIAL NOTICE TEXT ---\n{cleaned_text[:6000]}"
    )
    try:
        raw_output = llm_extractor(SYSTEM_EXTRACTION_PROMPT, user_prompt)
        return _validate_llm_extraction(
            raw_output,
            scheme_id=scheme_id,
            source_url=source_url,
            current_change_type=current_change_type,
        )
    except Exception:
        payload, localized = deterministic_extract_notice(
            cleaned_text,
            scheme_id=scheme_id,
            source_url=source_url,
            current_change_type=current_change_type,
        )
        payload["ambiguities"].append("LLM extraction failed validation; fell back to deterministic parser.")
        payload["requires_manual_review"] = True
        return payload, localized


def enrich_staged_update(
    staged_update: Any,
    raw_text: str,
    *,
    llm_extractor: Optional[LLMExtractorFn] = None,
) -> Any:
    """
    Populates `extracted_payload` and `localized_summary` on an M3 StagedSchemeUpdate
    (duck-typed so it works across branches without circular imports).

    Guardrail: NEVER alters `verification_status` or `verified_by`.
    Only M3's `promote_verified_update()` may promote an update to "verified".
    """
    if getattr(staged_update, "verification_status", None) == "rejected":
        raise ValueError("Refusing to enrich a rejected StagedSchemeUpdate.")

    scheme_id = getattr(staged_update, "scheme_id", "unknown_scheme")
    source_url = getattr(staged_update, "source_url", None)
    current_ct = getattr(staged_update, "change_type", "general_update")

    payload, localized = extract_scheme_update(
        raw_text,
        scheme_id=scheme_id,
        source_url=source_url,
        current_change_type=current_ct,
        llm_extractor=llm_extractor,
    )

    staged_update.extracted_payload = payload
    staged_update.localized_summary = localized

    # Refine generic "general_update" only when extraction detected a specific change type
    if current_ct == "general_update" and payload["change_type"] in ALLOWED_CHANGE_TYPES:
        staged_update.change_type = payload["change_type"]

    return staged_update


def format_verified_match_alert(
    match_event: Dict[str, Any],
    *,
    localized_summary: Optional[Dict[str, str]] = None,
    scheme_name: Optional[str] = None,
    change_type: str = "general_update",
) -> str:
    """
    Formats a verified match event emitted by M3's `match_verified_scheme_to_profiles()`
    into a concise, localized (en/hi/bn) citizen notification with source attribution
    and preliminary-eligibility disclaimer.
    """
    if match_event.get("status") != "eligible":
        raise ValueError("Alert formatter only accepts match events with status == 'eligible'.")

    raw_lang = match_event.get("preferred_language") or "en"
    lang = raw_lang if raw_lang in SUPPORTED_LOCALES else "en"

    scheme_label = _clean_optional_str(scheme_name) or str(match_event.get("scheme_id") or "Government Scheme")
    ct = change_type if change_type in ALLOWED_CHANGE_TYPES else "general_update"
    change_label = _CHANGE_LABELS[ct][lang]

    summary_text = ""
    if isinstance(localized_summary, dict):
        summary_text = (
            _clean_optional_str(localized_summary.get(lang))
            or _clean_optional_str(localized_summary.get("en"))
            or ""
        )

    source_url = _sanitize_http_url(match_event.get("source_url")) or "official government portal"
    last_verified = _clean_optional_str(match_event.get("last_verified")) or "pending timestamp"

    return _VERIFIED_ALERT_TEMPLATES[lang].format(
        scheme_label=scheme_label,
        change_label=change_label,
        summary=summary_text,
        source_url=source_url,
        last_verified=last_verified,
    ).replace("  ", " ").strip()
