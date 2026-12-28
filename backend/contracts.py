from decimal import Decimal
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, field_validator

from services.profile_service import (
    ProfileInput, ProfileOutput, ConsentUpdate, NotificationPreferencesUpdate,
)


class ProfileWrite(ProfileInput):
    model_config = ConfigDict(extra="forbid")
    age: Annotated[StrictInt, Field(ge=0, le=120)] | None = None
    education_level: Annotated[StrictInt, Field(ge=0)] | None = None
    annual_family_income: Annotated[Decimal, Field(ge=0, max_digits=14, decimal_places=2, allow_inf_nan=False)] | None = None
    areas_of_interest: list[Annotated[str, Field(max_length=64)]] = Field(default_factory=list, max_length=10)
    consent_given: StrictBool = False
    notification_opt_in: StrictBool = False


class StrictConsent(ConsentUpdate):
    model_config = ConfigDict(extra="forbid")
    granted: StrictBool
    policy_version: str = Field(default="1.0", min_length=1, max_length=16)


class StrictPreferences(NotificationPreferencesUpdate):
    model_config = ConfigDict(extra="forbid")
    opt_in: StrictBool


class VerificationDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    decision: Literal["verified", "rejected"]
    # Only a human reviewer may supply a reviewed canonical rule document.
    scheme: dict[str, Any] | None = None
    localized_summary: dict[str, Annotated[str, Field(min_length=1, max_length=2000)]] | None = None

    @field_validator("localized_summary")
    @classmethod
    def supported_languages(cls, value):
        if value is not None and set(value) != {"en", "hi", "bn"}:
            raise ValueError("Provide summaries in en, hi and bn.")
        return value
