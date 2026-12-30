from datetime import datetime, timezone
from decimal import Decimal
import importlib
import uuid

import pytest
from cryptography.fernet import Fernet, InvalidToken

import services.profile_service as profile_service
from services.profile_service import (
    ConsentRequiredError,
    ProfileInput,
    build_eligibility_input,
    decrypt_field,
    encrypt_field,
    prepare_profile_for_storage,
    serialize_profile_from_db,
)
from services.monitor_schemes import (
    StagedSchemeUpdate,
    compute_content_hash,
    match_verified_scheme_to_profiles,
    promote_verified_update,
)


@pytest.fixture
def fernet_key(monkeypatch):
    key = Fernet.generate_key().decode("utf-8")
    monkeypatch.setenv("PROFILE_ENCRYPTION_KEY", key)
    monkeypatch.setattr(profile_service, "_cipher", Fernet(key.encode("utf-8")))
    return key


# ---------------------------------------------------------------------------
# profile_service.py tests
# ---------------------------------------------------------------------------

def test_profile_requires_explicit_consent(fernet_key):
    payload = ProfileInput(
        age=25,
        state="West Bengal",
        district="Kolkata",
        annual_family_income=Decimal("120000.50"),
        education_level=12,
        consent_given=False,
    )
    with pytest.raises(ConsentRequiredError):
        prepare_profile_for_storage(uuid.uuid4(), payload)


def test_encrypt_decrypt_district_round_trip(fernet_key):
    encrypted = encrypt_field("Kolkata")
    assert encrypted is not None
    assert encrypted != b"Kolkata"
    assert decrypt_field(encrypted) == "Kolkata"


def test_missing_or_invalid_encryption_key_raises(monkeypatch):
    monkeypatch.delenv("PROFILE_ENCRYPTION_KEY", raising=False)
    monkeypatch.setattr(profile_service, "_cipher", None)
    with pytest.raises(RuntimeError):
        encrypt_field("Kolkata")

    monkeypatch.setenv("PROFILE_ENCRYPTION_KEY", "not-a-valid-fernet-key")
    with pytest.raises(ValueError):
        importlib.reload(profile_service)


def test_serialize_profile_gates_decryption_on_consent(fernet_key):
    uid = uuid.uuid4()
    row = {
        "user_id": str(uid),
        "age": 24,
        "state": "West Bengal",
        "district_encrypted": encrypt_field("Howrah"),
        "annual_family_income": Decimal("95000.75"),
        "occupation": "student",
        "education_level": 10,
        "areas_of_interest": ["education"],
        "preferred_language": "bn",
        "updated_at": datetime.now(timezone.utc),
    }

    active = serialize_profile_from_db(row, consent_given=True, notification_opt_in=True)
    assert active.district == "Howrah"
    assert active.education_level == 10
    assert isinstance(active.annual_family_income, Decimal)
    assert active.annual_family_income == Decimal("95000.75")

    revoked = serialize_profile_from_db(row, consent_given=False, notification_opt_in=False)
    assert revoked.district is None


def test_build_eligibility_input_preserves_none_as_unknown(fernet_key):
    uid = uuid.uuid4()
    row = {
        "user_id": str(uid),
        "age": None,
        "state": "West Bengal",
        "district_encrypted": None,
        "annual_family_income": None,
        "occupation": None,
        "education_level": None,
        "areas_of_interest": [],
        "preferred_language": "en",
        "updated_at": datetime.now(timezone.utc),
    }
    profile = serialize_profile_from_db(row, consent_given=True, notification_opt_in=False)
    elig_input = build_eligibility_input(profile)

    assert elig_input["age"] is None
    assert elig_input["annual_family_income"] is None
    assert elig_input["education_level"] is None
    assert elig_input["preferred_language"] == "en"


# ---------------------------------------------------------------------------
# monitor_schemes.py tests
# ---------------------------------------------------------------------------

def _make_staged_update(**overrides):
    defaults = dict(
        scheme_id="pm_kisan_v1",
        source_url="https://pmkisan.gov.in",
        change_type="benefit_change",
        previous_hash="old_hash",
        new_hash="new_hash",
        version=2,
        detected_at="2026-12-24T00:00:00+00:00",
        raw_excerpt="Updated benefit rules",
        extracted_payload={"benefit_amount": 6000},
        localized_summary={"en": "Updated", "hi": "अपडेटेड", "bn": "আপডেট"},
    )
    defaults.update(overrides)
    return StagedSchemeUpdate(**defaults)


def test_compute_content_hash_normalizes_whitespace():
    h1 = compute_content_hash("Benefit:   Rs 6000\nper year")
    h2 = compute_content_hash("Benefit: Rs 6000 per year")
    assert h1 == h2


def test_promote_verified_update_sets_utc_timestamp_and_strips_verifier():
    update = _make_staged_update()
    assert update.last_verified is None

    promoted = promote_verified_update(update, verifier_id="  m3  ")
    assert promoted.verification_status == "verified"
    assert promoted.verified_by == "m3"
    assert promoted.last_verified is not None
    parsed = datetime.fromisoformat(promoted.last_verified)
    assert parsed.tzinfo is not None


def test_promote_verified_update_rejects_blank_or_rejected_status():
    update = _make_staged_update()
    with pytest.raises(ValueError):
        promote_verified_update(update, verifier_id="   ")

    rejected = _make_staged_update(verification_status="rejected")
    with pytest.raises(ValueError):
        promote_verified_update(rejected, verifier_id="m3")


def test_matcher_blocks_unverified_scheme():
    scheme = {"scheme_id": "pm_kisan_v1", "verification_status": "unverified"}
    with pytest.raises(ValueError):
        match_verified_scheme_to_profiles(scheme, [], lambda s, p: {"status": "eligible"})


def test_matcher_unknown_eligibility_does_not_emit_match():
    uid = uuid.uuid4()
    scheme = {
        "scheme_id": "pm_kisan_v1",
        "verification_status": "verified",
        "last_verified": "2026-12-24T07:30:00+00:00",
        "sources": [{"url": "https://pmkisan.gov.in"}],
    }
    profiles = [
        {
            "user_id": uid,
            "consent_given": True,
            "notification_opt_in": True,
            "preferred_language": "en",
        }
    ]
    events = match_verified_scheme_to_profiles(
        scheme,
        profiles,
        lambda s, p: {"status": "unknown"},
    )
    assert events == []


def test_matcher_strict_bools_source_fallback_uuid_and_explainability():
    uid = uuid.uuid4()
    scheme = {
        "scheme_id": "pm_kisan_v1",
        "verification_status": "verified",
        "last_verified": "2026-12-24T07:30:00+00:00",
        "sources": [{"url": "https://pmkisan.gov.in"}],
    }
    profiles = [
        {"user_id": None, "consent_given": True, "notification_opt_in": True},
        {"user_id": uid, "consent_given": "true", "notification_opt_in": True},
        {"user_id": uid, "consent_given": True, "notification_opt_in": "false"},
        {
            "user_id": uid,
            "consent_given": True,
            "notification_opt_in": True,
            "preferred_language": None,
        },
    ]

    def evaluator(s, p):
        return {
            "status": "eligible",
            "matched_rules": ["r1"],
            "action_plan": ["apply_online"],
            "evidence_refs": ["clause_1"],
        }

    events = match_verified_scheme_to_profiles(scheme, profiles, evaluator)
    assert len(events) == 1
    ev = events[0]
    assert ev["user_id"] == str(uid)
    assert ev["source_url"] == "https://pmkisan.gov.in"
    assert ev["preferred_language"] == "en"
    assert ev["matched_rules"] == ["r1"]
    assert ev["action_plan"] == ["apply_online"]
    assert ev["evidence_refs"] == ["clause_1"]

def test_annapurna_income_tax_exclusion_and_source():
    import json
    from pathlib import Path

    lb = json.loads(
        (Path(__file__).resolve().parent.parent / "data" / "schemes" / "lakshmir_bhandar.json").read_text(encoding="utf-8")
    )
    rules = lb["eligibility"]["all"]
    tax_rules = [r for r in rules if r["field"] == "is_income_tax_payer"]
    assert len(tax_rules) == 1
    assert tax_rules[0]["op"] == "eq"
    assert tax_rules[0]["value"] is False
    assert all(r["evidence_ref"] == "wb-wcd-annapurna-yojana" for r in rules)

    # Confirm old Lakshmir Bhandar PDF is gone from sources
    urls = [s["url"] for s in lb["sources"]]
    assert not any("Lakshmir" in u or "vikaspedia" in u for u in urls)
    assert any("https://wb.gov.in/government-schemes-details-annaapurna-yojana.aspx" == u for u in urls)
