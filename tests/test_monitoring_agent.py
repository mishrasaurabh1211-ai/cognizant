import json
import unittest
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from services.monitoring_agent import (
    enrich_staged_update,
    extract_scheme_update,
    format_verified_match_alert,
)


@dataclass
class _MockStagedUpdate:
    scheme_id: str
    source_url: str
    change_type: str = "general_update"
    verification_status: str = "unverified"
    verified_by: Optional[str] = None
    extracted_payload: Optional[Dict[str, Any]] = None
    localized_summary: Optional[Dict[str, str]] = None
    change_history: List[Dict[str, Any]] = field(default_factory=list)


class MonitoringAgentTests(unittest.TestCase):
    def test_deterministic_extraction_populates_slots_without_promoting_verification(self):
        notice = (
            "Lakshmir Bhandar Revised Notification\n"
            "Monthly assistance enhanced to Rs. 1200 per month for eligible women aged 25-60 in West Bengal.\n"
            "Required documents: Income Certificate, Bank Passbook, Ration Card.\n"
            "Last date: 31 March 2027. Apply at https://socialsecurity.wb.gov.in/apply."
        )
        staged = _MockStagedUpdate(
            scheme_id="lakshmir_bhandar_v1",
            source_url="https://socialsecurity.wb.gov.in",
        )

        result = enrich_staged_update(staged, notice)

        self.assertEqual(result.verification_status, "unverified")
        self.assertIsNone(result.verified_by)
        self.assertIsNotNone(result.extracted_payload)
        self.assertEqual(result.extracted_payload["application_deadline"], "31 March 2027")
        self.assertIn("Rs. 1200 per month", result.extracted_payload["benefits"])
        self.assertIn("Bank Passbook", result.extracted_payload["required_documents"])
        self.assertEqual(
            result.extracted_payload["official_application_url"],
            "https://socialsecurity.wb.gov.in/apply",
        )
        self.assertEqual(result.change_type, "deadline_update")
        self.assertEqual(set(result.localized_summary.keys()), {"en", "hi", "bn"})

    def test_empty_notice_flags_manual_review_and_invents_nothing(self):
        payload, localized = extract_scheme_update(
            "   ",
            scheme_id="pm_kisan_v1",
            source_url="https://pmkisan.gov.in",
        )
        self.assertTrue(payload["requires_manual_review"])
        self.assertIsNone(payload["application_deadline"])
        self.assertEqual(payload["benefits"], [])
        self.assertEqual(set(localized.keys()), {"en", "hi", "bn"})

    def test_llm_extraction_validates_json_sanitizes_urls_and_preserves_unverified(self):
        def fake_llm(_system: str, _user: str) -> str:
            return "```json\n" + json.dumps(
                {
                    "scheme_name": "WB Student Scholarship",
                    "change_type": "new_scheme",
                    "summary": "New undergraduate scholarship announced for West Bengal students.",
                    "benefits": ["Rs. 12,000 per year"],
                    "eligibility_notes": ["Resident of West Bengal", "Enrolled in undergraduate course"],
                    "required_documents": ["Income Certificate", "Domicile Certificate"],
                    "application_deadline": "2027-02-15",
                    "official_application_url": "javascript:alert(1)",
                    "ambiguities": [],
                    "localized_summary": {
                        "en": "New WB undergraduate scholarship announced.",
                        "hi": "पश्चिम बंगाल के स्नातक छात्रों के लिए नई छात्रवृत्ति घोषित।",
                        "bn": "পশ্চিমবঙ্গের স্নাতক শিক্ষার্থীদের জন্য নতুন বৃত্তি ঘোষিত হয়েছে।",
                    },
                }
            ) + "\n```"

        staged = _MockStagedUpdate(
            scheme_id="wb_scholarship_v1",
            source_url="https://wb.gov.in/scholarship",
        )
        enrich_staged_update(staged, "Official scholarship notice text.", llm_extractor=fake_llm)

        self.assertEqual(staged.verification_status, "unverified")
        self.assertEqual(staged.change_type, "new_scheme")
        self.assertEqual(staged.extracted_payload["extraction_mode"], "llm_validated")
        self.assertIsNone(staged.extracted_payload["official_application_url"])
        self.assertEqual(staged.extracted_payload["application_deadline"], "2027-02-15")

    def test_malformed_llm_response_falls_back_cleanly(self):
        def broken_llm(_system: str, _user: str) -> str:
            return "not-valid-json"

        payload, localized = extract_scheme_update(
            "Updated deadline: 15 February 2027 for eligible farmers.",
            scheme_id="pm_kisan_v1",
            source_url="https://pmkisan.gov.in",
            llm_extractor=broken_llm,
        )
        self.assertEqual(payload["extraction_mode"], "deterministic_fallback")
        self.assertTrue(payload["requires_manual_review"])
        self.assertEqual(payload["application_deadline"], "15 February 2027")
        self.assertIn("en", localized)

    def test_rejected_staged_update_is_blocked(self):
        staged = _MockStagedUpdate(
            scheme_id="s1",
            source_url="https://gov.in",
            verification_status="rejected",
        )
        with self.assertRaises(ValueError):
            enrich_staged_update(staged, "Some notice text")

    def test_verified_match_alert_localizes_and_includes_disclaimer(self):
        event = {
            "user_id": "11111111-1111-1111-1111-111111111111",
            "scheme_id": "lakshmir_bhandar_v1",
            "status": "eligible",
            "preferred_language": "bn",
            "source_url": "https://socialsecurity.wb.gov.in",
            "last_verified": "2026-12-24T10:00:00+00:00",
        }
        alert = format_verified_match_alert(
            event,
            localized_summary={"bn": "মাসিক সহায়তা হালনাগাদ হয়েছে।"},
            scheme_name="লক্ষ্মীর ভাণ্ডার",
            change_type="benefit_change",
        )
        self.assertIn("https://socialsecurity.wb.gov.in", alert)
        self.assertIn("2026-12-24T10:00:00+00:00", alert)
        self.assertIn("প্রাথমিক", alert)

    def test_alert_formatter_rejects_non_eligible_events(self):
        with self.assertRaises(ValueError):
            format_verified_match_alert({"scheme_id": "s1", "status": "unknown"})


if __name__ == "__main__":
    unittest.main()
