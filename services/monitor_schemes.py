import hashlib
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Literal, Optional

VerificationStatus = Literal["unverified", "verified", "rejected"]
ChangeType = Literal["new_scheme", "eligibility_change", "benefit_change", "deadline_update", "general_update"]


@dataclass
class MonitoredSource:
    scheme_id: str
    source_url: str
    department: str
    level: Literal["central", "state"]
    state_applicability: str = "all"
    last_hash: Optional[str] = None
    version: int = 1


@dataclass
class StagedSchemeUpdate:
    scheme_id: str
    source_url: str
    change_type: ChangeType
    previous_hash: Optional[str]
    new_hash: str
    version: int
    detected_at: str
    raw_excerpt: str
    verification_status: VerificationStatus = "unverified"
    verified_by: Optional[str] = None
    last_verified: Optional[str] = None
    extracted_payload: Optional[Dict[str, Any]] = None
    localized_summary: Optional[Dict[str, str]] = None
    change_history: List[Dict[str, Any]] = field(default_factory=list)


def compute_content_hash(text: str) -> str:
    """Computes a normalized SHA-256 hash to ignore trivial whitespace diffs."""
    normalized = " ".join(text.split()).strip().lower()
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def detect_source_change(
    source: MonitoredSource,
    fetched_text: str,
    change_type: ChangeType = "general_update",
) -> Optional[StagedSchemeUpdate]:
    """
    Compares fetched government page/PDF text against the last known hash.
    Returns a StagedSchemeUpdate (unverified) if changed, or None if unchanged.
    """
    new_hash = compute_content_hash(fetched_text)
    if source.last_hash == new_hash:
        return None

    now = datetime.now(timezone.utc).isoformat()
    effective_change: ChangeType = "new_scheme" if source.last_hash is None else change_type
    next_version = source.version if source.last_hash is None else source.version + 1

    history_entry = {
        "version": source.version,
        "hash": source.last_hash,
        "archived_at": now,
    } if source.last_hash else None

    return StagedSchemeUpdate(
        scheme_id=source.scheme_id,
        source_url=source.source_url,
        change_type=effective_change,
        previous_hash=source.last_hash,
        new_hash=new_hash,
        version=next_version,
        detected_at=now,
        raw_excerpt=fetched_text[:500].strip(),
        verification_status="unverified",
        verified_by=None,
        change_history=[history_entry] if history_entry else [],
    )


def promote_verified_update(update: StagedSchemeUpdate, verifier_id: str = "m3") -> StagedSchemeUpdate:
    """
    Verification gate: only explicitly verified updates can enter the active registry.
    """
    cleaned_verifier = (verifier_id or "").strip()
    if not cleaned_verifier:
        raise ValueError("verifier_id is required to promote a scheme update.")
    if update.verification_status == "rejected":
        raise ValueError("Cannot promote a rejected scheme update.")
    update.verification_status = "verified"
    update.verified_by = cleaned_verifier
    update.last_verified = datetime.now(timezone.utc).isoformat()
    return update


def match_verified_scheme_to_profiles(
    scheme: Dict[str, Any],
    profiles: List[Dict[str, Any]],
    evaluator: Callable[[Dict[str, Any], Dict[str, Any]], Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """
    Runs deterministic eligibility evaluation across consented profiles only.
    Emits match events ONLY when status == 'eligible' and notification_opt_in is True.
    Never coerces 'unknown' to False / not_eligible.
    Note: The injected evaluator wrapper should accept eligibility attributes
    (e.g., via build_eligibility_input()) and ignore profile metadata fields.
    """
    if scheme.get("verification_status") != "verified":
        raise ValueError("Refusing to match an unverified scheme against user profiles.")

    sources = scheme.get("sources") or []
    first_source_url = sources[0].get("url") if sources and isinstance(sources[0], dict) else None
    source_url = (
        scheme.get("source_url")
        or scheme.get("official_source_url")
        or first_source_url
    )

    match_events: List[Dict[str, Any]] = []
    for profile in profiles:
        raw_user_id = profile.get("user_id")
        if raw_user_id is None or str(raw_user_id).strip() == "":
            continue

        if profile.get("consent_given") is not True:
            continue

        result = evaluator(scheme, profile)
        status = result.get("status", "unknown")

        # Keep unknown strictly as unknown; only notify on explicit eligible match + opt-in
        if status == "eligible" and profile.get("notification_opt_in") is True:
            event: Dict[str, Any] = {
                "user_id": str(raw_user_id),
                "scheme_id": scheme["scheme_id"],
                "status": "eligible",
                "preferred_language": profile.get("preferred_language") or "en",
                "source_url": source_url,
                "last_verified": scheme.get("last_verified"),
                "verified_by": scheme.get("verified_by", "m3"),
            }
            for key in ("matched_rules", "action_plan", "evidence_refs"):
                if key in result:
                    event[key] = result[key]
            match_events.append(event)

    return match_events
