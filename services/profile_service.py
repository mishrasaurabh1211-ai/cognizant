import os
from datetime import datetime
from decimal import Decimal, timezone
from typing import Any, Dict, List, Literal, Optional
from uuid import UUID

from cryptography.fernet import Fernet
from pydantic import BaseModel, Field, field_validator

# Load encryption key from environment (generate once with: Fernet.generate_key())
_FERNET_KEY = os.environ.get("PROFILE_ENCRYPTION_KEY")
_cipher = Fernet(_FERNET_KEY.encode()) if _FERNET_KEY else None


def encrypt_field(value: Optional[str]) -> Optional[bytes]:
    if value is None:
        return None
    if _cipher is None:
        raise RuntimeError("PROFILE_ENCRYPTION_KEY environment variable is not set")
    return _cipher.encrypt(value.encode("utf-8"))


def decrypt_field(token: Optional[bytes]) -> Optional[str]:
    if token is None:
        return None
    if _cipher is None:
        raise RuntimeError("PROFILE_ENCRYPTION_KEY environment variable is not set")
    return _cipher.decrypt(token).decode("utf-8")


# --- Pydantic Contracts (shared with M1 FastAPI & M4 Frontend) ---

class ProfileInput(BaseModel):
    age: Optional[int] = Field(default=None, ge=0, le=120)
    state: Optional[str] = Field(default=None, max_length=64)
    district: Optional[str] = Field(default=None, max_length=128)
    annual_family_income: Optional[Decimal] = Field(default=None, ge=0)
    occupation: Optional[str] = Field(default=None, max_length=64)
    education_level: Optional[int] = Field(default=None, ge=0)
    areas_of_interest: List[str] = Field(default_factory=list)
    preferred_language: Literal["en", "hi", "bn"] = "en"
    consent_given: bool = False
    notification_opt_in: bool = False

    @field_validator("state", "district", "occupation", mode="before")
    @classmethod
    def normalize_blank_to_none(cls, v: Any) -> Optional[str]:
        if isinstance(v, str) and not v.strip():
            return None
        return v.strip() if isinstance(v, str) else v


class ConsentUpdate(BaseModel):
    consent_type: Literal["profile_storage", "notifications"]
    granted: bool
    policy_version: str = "1.0"


class NotificationPreferencesUpdate(BaseModel):
    opt_in: bool
    channel: Literal["web", "sms", "voice", "email"] = "web"
    preferred_language: Literal["en", "hi", "bn"] = "en"


class ProfileOutput(BaseModel):
    user_id: UUID
    age: Optional[int] = None
    state: Optional[str] = None
    district: Optional[str] = None
    annual_family_income: Optional[Decimal] = None
    occupation: Optional[str] = None
    education_level: Optional[int] = None
    areas_of_interest: List[str] = Field(default_factory=list)
    preferred_language: Literal["en", "hi", "bn"] = "en"
    consent_given: bool
    notification_opt_in: bool
    updated_at: datetime


# --- Core Lifecycle Logic (DB-agnostic interface for M1 to wire into SQLAlchemy/asyncpg) ---

class ConsentRequiredError(PermissionError):
    """Raised when attempting to persist a profile without explicit user consent."""


def prepare_profile_for_storage(user_id: UUID, payload: ProfileInput) -> Dict[str, Any]:
    """
    Validates explicit consent and encrypts PII fields before DB insert/update.
    Raises ConsentRequiredError if consent_given is False.
    """
    if not payload.consent_given:
        raise ConsentRequiredError(
            "Explicit consent (consent_given=True) is required before storing a profile."
        )

    now = datetime.now(timezone.utc)
    return {
        "user_id": str(user_id),
        "age": payload.age,
        "state": payload.state,
        "district_encrypted": encrypt_field(payload.district),
        "annual_family_income": payload.annual_family_income,
        "occupation": payload.occupation,
        "education_level": payload.education_level,
        "areas_of_interest": payload.areas_of_interest,
        "preferred_language": payload.preferred_language,
        "updated_at": now,
    }


def serialize_profile_from_db(row: Dict[str, Any], consent_given: bool, notification_opt_in: bool) -> ProfileOutput:
    """Decrypts stored PII only when storage consent is active and returns ProfileOutput."""
    return ProfileOutput(
        user_id=UUID(str(row["user_id"])),
        age=row.get("age"),
        state=row.get("state"),
        district=decrypt_field(row.get("district_encrypted")) if consent_given is True else None,
        annual_family_income=Decimal(str(row["annual_family_income"])) if row.get("annual_family_income") is not None else None,
        occupation=row.get("occupation"),
        education_level=row.get("education_level"),
        areas_of_interest=row.get("areas_of_interest") or [],
        preferred_language=row.get("preferred_language", "en"),
        consent_given=consent_given,
        notification_opt_in=notification_opt_in,
        updated_at=row["updated_at"],
    )


def build_eligibility_input(profile: ProfileOutput) -> Dict[str, Any]:
    """
    Maps a validated ProfileOutput directly into the evaluateScheme() input contract.
    Missing fields remain None -> evaluated as 'unknown'.
    Note: Returns eligibility attributes only. Outer metadata fields
    (user_id, consent_given, notification_opt_in) remain on ProfileOutput
    for the monitoring matcher wrapper.
    """
    return {
        "age": profile.age,
        "state": profile.state,
        "district": profile.district,
        "annual_family_income": profile.annual_family_income,
        "occupation": profile.occupation,
        "education_level": profile.education_level,
        "preferred_language": profile.preferred_language,
    }
