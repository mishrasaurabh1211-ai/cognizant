import json
from pathlib import Path
import tempfile
import unittest
from uuid import uuid4

from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from backend.auth import issue_development_token
from backend.config import Settings
from backend.main import create_app


class BackendTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.settings = Settings(database_url=f"sqlite:///{Path(self.tmp.name) / 'test.db'}",
                                 jwt_secret="test-only-secret-" * 4, encryption_key=Fernet.generate_key().decode())
        self.uid, self.other, self.admin = uuid4(), uuid4(), uuid4()
        self.user_headers = self.headers(self.uid)
        self.admin_headers = self.headers(self.admin, "reviewer")
        self.raw = "Synthetic source fixture for monitoring."
        self.source = "atal_pension_yojana_v1"
        self.evaluations = []
        self.app = create_app(self.settings, fetcher=lambda _: self.raw, enricher=self.enrich)
        self.client = TestClient(self.app).__enter__()
        self.addCleanup(self.client.__exit__, None, None, None)

    def headers(self, uid, role="user"):
        return {"Authorization": "Bearer " + issue_development_token(self.settings, uid, role)}

    @staticmethod
    def enrich(update, raw):
        update.extracted_payload = {"fixture": True}
        update.localized_summary = {"en": "Unverified test", "hi": "Unverified test", "bn": "Unverified test"}
        return update

    def create(self, **kwargs):
        return self.client.post("/api/profiles", headers=self.user_headers,
                                json={"age": 30, "district": "Test district", "annual_family_income": "12345.67",
                                      "consent_given": True, **kwargs})

    @property
    def path(self):
        return f"/api/profiles/{self.uid}"

    def consent(self, kind, granted):
        return self.client.post(self.path + "/consent", headers=self.user_headers,
                                json={"consent_type": kind, "granted": granted})

    def prefs(self, opt_in):
        return self.client.put(self.path + "/preferences", headers=self.user_headers,
                               json={"opt_in": opt_in, "channel": "web", "preferred_language": "bn"})

    def stage(self):
        return self.client.post("/api/monitoring/run", headers=self.admin_headers)

    def decision(self, version=1, *, scheme=None, decision="verified", headers=None):
        # A deliberately synthetic rule fixture, not a claim about actual scheme eligibility.
        if scheme is None:
            scheme = {"id": self.source, "eligibility": {"all": [
                {"id": "fixture-age", "field": "age", "op": "gte", "value": 18, "evidence_ref": "fixture"}]},
                "sources": [{"ref_id": "fixture", "url": "https://example.invalid/test-only"}]}
        return self.client.post(f"/api/monitoring/updates/{self.source}/{version}/verify",
                                headers=headers or self.admin_headers, json={"decision": decision, "scheme": scheme,
                                    "localized_summary": {"en": "Test", "hi": "Test", "bn": "Test"}})

    def matches(self):
        r = self.client.get("/api/matching/results", headers=self.user_headers)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["results"]

    def test_health_and_auth(self):
        self.assertEqual(self.client.get("/health").json(), {"status": "ok"})
        self.assertEqual(self.client.get("/ready").status_code, 200)
        self.assertEqual(self.client.get(self.path).status_code, 401)
        self.assertEqual(self.client.get(self.path, headers={"Authorization": "Bearer nope"}).status_code, 401)
        self.assertEqual(self.client.get(self.path, headers=self.headers(self.other)).status_code, 403)
        self.assertEqual(self.client.get(f"/api/matching/results?user_id={self.other}", headers=self.user_headers).status_code, 403)

    def test_strict_consent_and_validation(self):
        for v in (True, False, "true", 1, None):
            if v is True:
                continue
            self.assertIn(self.create(consent_given=v).status_code, (403, 422))
        self.assertEqual(self.create(notification_opt_in=True).status_code, 403)
        self.assertEqual(self.create(age="30").status_code, 422)
        self.assertEqual(self.create(annual_family_income="0.001").status_code, 422)
        self.assertEqual(self.create(user_id=str(self.other)).status_code, 422)
        with self.app.state.db.transaction() as s:
            self.assertEqual(s.one("SELECT COUNT(*) AS n FROM users")["n"], 0)

    def test_profile_lifecycle_and_encrypted_district(self):
        r = self.create(preferred_language="hi", education_level=12)
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual(r.json()["user_id"], str(self.uid))
        self.assertEqual(r.json()["annual_family_income"], "12345.67")
        self.assertEqual(r.json()["district"], "Test district")
        with self.app.state.db.transaction() as s:
            self.assertNotIn(b"Test district", s.one("SELECT district_encrypted FROM user_profiles")["district_encrypted"])
        self.assertEqual(self.create().status_code, 409)
        r = self.client.put(self.path, headers=self.user_headers, json={"age": 31})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["preferred_language"], "hi")
        self.assertEqual(r.json()["education_level"], 12)
        self.assertEqual(r.json()["district"], "Test district")
        self.assertEqual(r.headers["cache-control"], "no-store")
        self.assertEqual(self.client.delete(self.path, headers=self.user_headers).status_code, 204)
        self.assertEqual(self.client.get(self.path, headers=self.user_headers).status_code, 404)
        with self.app.state.db.transaction() as s:
            self.assertEqual(s.one("SELECT COUNT(*) AS n FROM user_profiles")["n"], 0)
            self.assertEqual(s.one("SELECT COUNT(*) AS n FROM consent_records")["n"], 0)
            self.assertEqual(s.one("SELECT COUNT(*) AS n FROM profile_audit_log WHERE user_id IS NOT NULL")["n"], 0)

    def test_consent_revocation_and_separate_notification_opt_in(self):
        self.assertEqual(self.create().status_code, 201)
        self.assertEqual(self.prefs(True).status_code, 403)
        self.assertEqual(self.consent("notifications", "true").status_code, 422)
        self.assertEqual(self.consent("notifications", True).status_code, 200)
        self.assertEqual(self.prefs(True).status_code, 200)
        self.assertTrue(self.client.get(self.path, headers=self.user_headers).json()["notification_opt_in"])
        self.assertEqual(self.consent("notifications", False).status_code, 200)
        self.assertFalse(self.client.get(self.path, headers=self.user_headers).json()["notification_opt_in"])
        self.assertEqual(self.prefs(True).status_code, 403)
        self.assertEqual(self.consent("profile_storage", False).status_code, 200)
        self.assertEqual(self.client.get(self.path, headers=self.user_headers).status_code, 403)
        self.assertEqual(self.client.put(self.path, headers=self.user_headers, json={"consent_given": True, "age": 40}).status_code, 403)
        self.assertEqual(self.matches(), [])
        with self.app.state.db.transaction() as s:
            self.assertEqual(s.one("SELECT COUNT(*) AS n FROM user_profiles")["n"], 0)
        self.assertEqual(self.create().status_code, 201)
        self.assertFalse(self.client.get(self.path, headers=self.user_headers).json()["notification_opt_in"])

    def test_monitor_verification_history_and_deduplication(self):
        self.assertEqual(self.client.post("/api/monitoring/run", headers=self.user_headers).status_code, 403)
        r = self.stage()
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["staged"], 10)
        self.assertEqual(self.stage().json()["unchanged"], 10)
        self.assertEqual(self.client.get("/api/monitoring/updates").json()["updates"], [])
        self.assertEqual(self.client.get("/api/monitoring/updates?verified_only=false").status_code, 401)
        self.assertEqual(self.client.get("/api/monitoring/updates?verified_only=false", headers=self.user_headers).status_code, 403)
        staged = self.client.get("/api/monitoring/updates?verified_only=false", headers=self.admin_headers).json()["updates"]
        self.assertEqual(len(staged), 10)
        self.assertTrue(all(u["verification_status"] == "unverified" and u["extracted_payload"] for u in staged))
        self.assertEqual(self.decision(headers=self.user_headers).status_code, 403)
        self.assertEqual(self.decision(scheme={"id": self.source, "eligibility": {"all": []}}).status_code, 422)
        r = self.decision()
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["update"]["verified_by"], str(self.admin))
        self.assertEqual(self.decision().status_code, 409)
        public = self.client.get("/api/monitoring/updates").json()["updates"]
        self.assertEqual(len(public), 1)
        self.assertNotIn("raw_excerpt", public[0])
        self.raw += " Changed."
        self.assertEqual(self.stage().json()["staged"], 10)
        self.assertEqual(self.decision(2, decision="rejected").status_code, 200)
        self.assertEqual(self.decision(2).status_code, 409)
        history = self.client.get(f"/api/schemes/history/{self.source}").json()["history"]
        self.assertEqual([u["version"] for u in history], [1])

    def test_matching_real_m3_engine_and_revocation(self):
        self.assertEqual(self.create(age=30).status_code, 201)
        self.stage()
        self.assertEqual(self.matches(), [])
        self.assertEqual(self.consent("notifications", True).status_code, 200)
        self.assertEqual(self.prefs(True).status_code, 200)
        self.assertEqual(self.matches(), [])  # staged/unverified rules are never evaluated
        r = self.decision()
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["matching"]["matching_failures"], 0, r.text)
        result = self.matches()
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]["status"], "eligible")
        self.assertEqual(result[0]["preferred_language"], "bn")
        self.assertEqual(result[0]["source_url"], "https://jansuraksha.gov.in/Files/APY/ENGLISH/APY.pdf")
        self.assertIn("matched_rules", result[0])
        self.assertIn("action_plan", result[0])
        self.assertEqual(self.client.put(self.path, headers=self.user_headers, json={"age": None}).status_code, 200)
        self.assertEqual(self.matches(), [])  # missing age remains unknown
        self.assertEqual(self.client.put(self.path, headers=self.user_headers, json={"age": 10}).status_code, 200)
        self.assertEqual(self.matches(), [])  # not eligible
        self.assertEqual(self.client.put(self.path, headers=self.user_headers, json={"age": 30}).status_code, 200)
        self.assertEqual(len(self.matches()), 1)
        self.assertEqual(self.consent("profile_storage", False).status_code, 200)
        self.assertEqual(self.matches(), [])
        with self.app.state.db.transaction() as s:
            self.assertEqual(s.one("SELECT COUNT(*) AS n FROM matching_results")["n"], 0)

    def test_source_failure_does_not_advance_hash(self):
        self.raw = "  "
        self.assertEqual(self.stage().json()["failed"], 10)
        self.raw = "Recovered fixture."
        self.assertEqual(self.stage().json()["staged"], 10)
        self.assertEqual(self.app.state.monitor.status()["failed_sources"], 0)

    def test_restart_persists_profile_and_history(self):
        self.assertEqual(self.create().status_code, 201)
        self.stage()
        self.assertEqual(self.decision().status_code, 200)
        with TestClient(create_app(self.settings, fetcher=lambda _: self.raw, enricher=self.enrich)) as other_client:
            self.assertEqual(other_client.get(self.path, headers=self.user_headers).status_code, 200)
            self.assertEqual(len(other_client.get("/api/monitoring/updates").json()["updates"]), 1)
            self.assertEqual(other_client.post("/api/monitoring/run", headers=self.admin_headers).json()["unchanged"], 10)


if __name__ == "__main__":
    unittest.main()
