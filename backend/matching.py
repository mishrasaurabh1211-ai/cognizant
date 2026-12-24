import json
import subprocess

from services.monitor_schemes import match_verified_scheme_to_profiles

from .config import ROOT
from .monitoring import MonitoringService, dump
from .profiles import DomainError


class MatchingService:
    def __init__(self, db, settings, profiles, evaluator=None):
        self.db, self.settings, self.profiles = db, settings, profiles
        self.evaluator = evaluator or self.evaluate

    def evaluate(self, scheme, profile):
        attrs = {key: value for key, value in profile.items() if key in self.profiles.catalog}
        try:
            proc = subprocess.run([self.settings.node_binary, str(ROOT / "backend/evaluate.mjs")],
                                  input=dump({"scheme": scheme, "profile": attrs}), text=True,
                                  encoding="utf-8", capture_output=True, timeout=8, check=True)
            result = json.loads(proc.stdout)
            if result.get("status") not in {"eligible", "not_eligible", "unknown"}:
                raise ValueError("Invalid evaluator response")
            return result
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            raise DomainError(503, "evaluator_unavailable", "The deterministic eligibility engine is unavailable.") from exc

    def refresh(self, user_id):
        """Recheck current consent under the same transaction used to persist results."""
        with self.db.transaction() as s:
            uid = self.profiles._uid(s, user_id)
            profile = self.profiles.matching_profile(s, user_id)
            s.execute("DELETE FROM matching_results WHERE user_id=?", (uid,))
            if profile is None:
                return []
            events = []
            for row in MonitoringService.active(s):
                scheme = json.loads(row["approved_scheme_json"])
                update = json.loads(row["update_json"])
                for event in match_verified_scheme_to_profiles(scheme, [profile], self.evaluator):
                    event.update(version=row["version"], verification_status="verified",
                                 change_type=update["change_type"], localized_summary=update["localized_summary"])
                    s.execute("INSERT INTO matching_results(user_id,scheme_id,version,event_json) VALUES(?,?,?,?)",
                              (uid, event["scheme_id"], event["version"], dump(event)))
                    events.append(event)
            return events

    def refresh_all(self):
        checked, failed = 0, 0
        for user_id in self.profiles.eligible_for_matching():
            try:
                self.refresh(user_id)
                checked += 1
            except Exception:
                # A failed match never promotes anything or exposes an old match to the API.
                failed += 1
        return {"profiles_checked": checked, "matching_failures": failed}
