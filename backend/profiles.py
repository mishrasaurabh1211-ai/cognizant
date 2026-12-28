from datetime import datetime, timezone
from decimal import Decimal
import json
from uuid import UUID, uuid4

from cryptography.fernet import Fernet, MultiFernet

from services.profile_service import ProfileOutput, build_eligibility_input

from .config import Settings
from .database import Database


def utc_now():
    return datetime.now(timezone.utc)


class DomainError(Exception):
    def __init__(self, status: int, code: str, message: str):
        self.status, self.code, self.message = status, code, message


class ProfileRepository:
    """M3 profile contract backed by transactions and authoritative consent records."""
    fields = ("age", "state", "district", "annual_family_income", "occupation",
              "education_level", "areas_of_interest", "preferred_language")

    def __init__(self, db: Database, settings: Settings, catalog: set[str]):
        self.db = db
        self.cipher = MultiFernet([Fernet(k.encode()) for k in
                                  (settings.encryption_key, *settings.previous_encryption_keys)])
        self.catalog = catalog

    @staticmethod
    def _uid(s, user_id):
        return UUID(str(user_id)) if s.pg else str(user_id)

    @staticmethod
    def _now(s):
        return utc_now() if s.pg else utc_now().isoformat()

    def _consent(self, s, uid, kind):
        row = s.one("SELECT granted FROM consent_records WHERE user_id=? AND consent_type=? "
                    "ORDER BY recorded_at DESC, consent_id DESC LIMIT 1", (uid, kind))
        return bool(row and row["granted"])

    def _audit(self, s, uid, action):
        s.execute("INSERT INTO profile_audit_log(log_id,user_id,action,actor,created_at) VALUES(?,?,?,?,?)",
                  (self._uid(s, uuid4()), uid, action, "user", self._now(s)))

    def _record(self, s, uid, kind, granted, policy_version="1.0"):
        s.execute("INSERT INTO consent_records(consent_id,user_id,consent_type,granted,policy_version,recorded_at) "
                  "VALUES(?,?,?,?,?,?)",
                  (self._uid(s, uuid4()), uid, kind, granted, policy_version, self._now(s)))
        self._audit(s, uid, "consent_granted" if granted else "consent_revoked")

    def _require_storage(self, s, uid):
        if not s.lock_user(uid):
            raise DomainError(404, "not_found", "Profile not found.")
        if not self._consent(s, uid, "profile_storage"):
            raise DomainError(403, "consent_required", "Active profile-storage consent is required.")

    def _read_row(self, s, uid):
        row = s.one("SELECT * FROM user_profiles WHERE user_id=?", (uid,))
        if row is None:
            raise DomainError(404, "not_found", "Profile not found.")
        return row

    def _preferences(self, s, uid):
        return s.one("SELECT * FROM notification_preferences WHERE user_id=?", (uid,))

    def _effective_opt_in(self, s, uid):
        pref = self._preferences(s, uid)
        return bool(pref and pref["opt_in"] and self._consent(s, uid, "notifications")
                    and self._consent(s, uid, "profile_storage"))

    def _output(self, s, uid, row=None):
        self._require_storage(s, uid)
        row = row or self._read_row(s, uid)
        cipher = row["district_encrypted"]
        district = self.cipher.decrypt(bytes(cipher)).decode("utf-8") if cipher is not None else None
        areas = row.get("areas_of_interest") or []
        if isinstance(areas, str):
            areas = json.loads(areas)
        return ProfileOutput(
            user_id=UUID(str(uid)), age=row["age"], state=row["state"], district=district,
            annual_family_income=Decimal(str(row["annual_family_income"])) if row["annual_family_income"] is not None else None,
            occupation=row["occupation"], education_level=row["education_level"],
            areas_of_interest=areas, preferred_language=row["preferred_language"],
            consent_given=True, notification_opt_in=self._effective_opt_in(s, uid),
            updated_at=row["updated_at"],
        )

    def _storage_values(self, s, values):
        return (
            values["age"], values["state"],
            self.cipher.encrypt(values["district"].encode()) if values["district"] is not None else None,
            (values["annual_family_income"] if s.pg else str(values["annual_family_income"]))
            if values["annual_family_income"] is not None else None,
            values["occupation"], values["education_level"],
            values["areas_of_interest"] if s.pg else json.dumps(values["areas_of_interest"], ensure_ascii=False),
            values["preferred_language"], self._now(s),
        )

    def create(self, user_id, payload):
        if payload.consent_given is not True:
            raise DomainError(403, "consent_required", "Explicit storage consent is required.")
        if payload.notification_opt_in is True:
            raise DomainError(403, "notification_consent_required",
                              "Grant notification consent and opt in through the separate consent/preferences endpoints.")
        values = payload.model_dump(include=set(self.fields))
        with self.db.transaction() as s:
            uid = self._uid(s, user_id)
            now = self._now(s)
            s.execute("INSERT INTO users(user_id,created_at,updated_at,is_active) VALUES(?,?,?,?) "
                      "ON CONFLICT(user_id) DO NOTHING", (uid, now, now, True))
            s.lock_user(uid)
            if s.one("SELECT user_id FROM user_profiles WHERE user_id=?", (uid,)):
                raise DomainError(409, "profile_exists", "Profile already exists; use PUT to update.")
            self._record(s, uid, "profile_storage", True)
            s.execute("INSERT INTO user_profiles(user_id,age,state,district_encrypted,annual_family_income,occupation,"
                      "education_level,areas_of_interest,preferred_language,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                      (uid, *self._storage_values(s, values)))
            s.execute("INSERT INTO notification_preferences(user_id,opt_in,channel,preferred_language,updated_at) "
                      "VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET opt_in=excluded.opt_in,"
                      "preferred_language=excluded.preferred_language,updated_at=excluded.updated_at",
                      (uid, False, "web", values["preferred_language"], now))
            self._audit(s, uid, "create")
            return self._output(s, uid)

    def retrieve(self, user_id):
        with self.db.transaction() as s:
            uid = self._uid(s, user_id)
            result = self._output(s, uid)
            self._audit(s, uid, "retrieve")
            return result

    def update(self, user_id, payload):
        if "consent_given" in payload.model_fields_set and payload.consent_given is not True:
            raise DomainError(403, "consent_required", "Use the consent endpoint to revoke storage consent.")
        with self.db.transaction() as s:
            uid = self._uid(s, user_id)
            old = self._output(s, uid)
            values = old.model_dump(include=set(self.fields))
            values.update(payload.model_dump(include=set(self.fields), exclude_unset=True))
            s.execute("UPDATE user_profiles SET age=?,state=?,district_encrypted=?,annual_family_income=?,"
                      "occupation=?,education_level=?,areas_of_interest=?,preferred_language=?,updated_at=? "
                      "WHERE user_id=?", (*self._storage_values(s, values), uid))
            # PUT never grants or revokes independently recorded consent/preferences.
            s.execute("DELETE FROM matching_results WHERE user_id=?", (uid,))
            self._audit(s, uid, "update")
            return self._output(s, uid)

    def record_consent(self, user_id, payload):
        with self.db.transaction() as s:
            uid = self._uid(s, user_id)
            if not s.lock_user(uid):
                raise DomainError(404, "not_found", "Profile not found.")
            if payload.consent_type == "notifications" and payload.granted is True:
                self._require_storage(s, uid)
                self._read_row(s, uid)
            self._record(s, uid, payload.consent_type, payload.granted, payload.policy_version)
            if payload.granted is False:
                if payload.consent_type == "profile_storage":
                    # Revocation is an actual data-removal operation, not merely a UI flag.
                    s.execute("DELETE FROM user_profiles WHERE user_id=?", (uid,))
                    self._record(s, uid, "notifications", False, payload.policy_version)
                    s.execute("DELETE FROM notification_preferences WHERE user_id=?", (uid,))
                else:
                    s.execute("UPDATE notification_preferences SET opt_in=?,updated_at=? WHERE user_id=?",
                              (False, self._now(s), uid))
                s.execute("DELETE FROM matching_results WHERE user_id=?", (uid,))
            return {"user_id": str(uid), "consent_type": payload.consent_type, "granted": payload.granted,
                    "policy_version": payload.policy_version}

    def get_preferences(self, user_id):
        with self.db.transaction() as s:
            uid = self._uid(s, user_id)
            self._require_storage(s, uid)
            self._read_row(s, uid)
            pref = self._preferences(s, uid)
            return {"user_id": str(uid), "opt_in": self._effective_opt_in(s, uid),
                    "channel": pref["channel"] if pref else "web",
                    "preferred_language": pref["preferred_language"] if pref else "en"}

    def set_preferences(self, user_id, payload):
        with self.db.transaction() as s:
            uid = self._uid(s, user_id)
            self._require_storage(s, uid)
            self._read_row(s, uid)
            if payload.opt_in is True and not self._consent(s, uid, "notifications"):
                raise DomainError(403, "notification_consent_required", "Grant notification consent first.")
            s.execute("INSERT INTO notification_preferences(user_id,opt_in,channel,preferred_language,updated_at) "
                      "VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET opt_in=excluded.opt_in,"
                      "channel=excluded.channel,preferred_language=excluded.preferred_language,updated_at=excluded.updated_at",
                      (uid, payload.opt_in, payload.channel, payload.preferred_language, self._now(s)))
            s.execute("DELETE FROM matching_results WHERE user_id=?", (uid,))
            return {"user_id": str(uid), "opt_in": payload.opt_in, "channel": payload.channel,
                    "preferred_language": payload.preferred_language}

    def delete(self, user_id):
        with self.db.transaction() as s:
            uid = self._uid(s, user_id)
            if not s.lock_user(uid):
                raise DomainError(404, "not_found", "Profile not found.")
            s.execute("DELETE FROM users WHERE user_id=?", (uid,))
            # No linked audit trail survives full deletion; keep only an anonymous deletion marker.
            s.execute("DELETE FROM profile_audit_log WHERE user_id=?", (uid,))
            self._audit(s, None, "delete")

    def eligible_for_matching(self):
        # IDs only; authorization and consent are rechecked while reading each profile.
        with self.db.transaction() as s:
            return [str(r["user_id"]) for r in s.all("SELECT user_id FROM user_profiles")]

    def matching_profile(self, s, user_id):
        uid = self._uid(s, user_id)
        if not s.lock_user(uid) or not self._consent(s, uid, "profile_storage") or not self._effective_opt_in(s, uid):
            return None
        profile = self._output(s, uid)
        if profile.notification_opt_in is not True:
            return None
        attrs = {k: v for k, v in build_eligibility_input(profile).items() if k in self.catalog}
        pref = self._preferences(s, uid)
        return {**attrs, "user_id": str(uid), "consent_given": True, "notification_opt_in": True,
                "preferred_language": pref["preferred_language"] if pref else profile.preferred_language}
