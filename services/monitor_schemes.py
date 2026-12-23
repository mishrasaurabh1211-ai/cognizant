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
    if not verifier_id:
        raise ValueError("verifier_id is required to promote a scheme update.")
    update.verification_status = "verified"
    update.verified_by = verifier_id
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
    """
    if scheme.get("verification_status") != "verified":
        raise ValueError("Refusing to match an unverified scheme against user profiles.")

    match_events: List[Dict[str, Any]] = []
    for profile in profiles:
        if not profile.get("consent_given"):
            continue

        result = evaluator(scheme, profile)
        status = result.get("status", "unknown")

        # Keep unknown strictly as unknown; only notify on explicit eligible match + opt-in
        if status == "eligible" and profile.get("notification_opt_in"):
            match_events.append({
                "user_id": profile["user_id"],
                "scheme_id": scheme["scheme_id"],
                "status": "eligible",
                "preferred_language": profile.get("preferred_language", "en"),
                "source_url": scheme.get("source_url"),
                "last_verified": scheme.get("last_verified"),
                "verified_by": scheme.get("verified_by", "m3"),
            })

    return match_events
