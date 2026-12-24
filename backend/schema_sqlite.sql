PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, is_active BOOLEAN NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS user_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  age INTEGER CHECK (age IS NULL OR age BETWEEN 0 AND 120), state TEXT,
  district_encrypted BLOB, annual_family_income TEXT, occupation TEXT,
  education_level INTEGER CHECK (education_level IS NULL OR education_level >= 0),
  areas_of_interest TEXT NOT NULL DEFAULT '[]',
  preferred_language TEXT NOT NULL CHECK (preferred_language IN ('en','hi','bn')),
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS consent_records (
  consent_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  consent_type TEXT NOT NULL CHECK (consent_type IN ('profile_storage','notifications')),
  granted BOOLEAN NOT NULL, policy_version TEXT NOT NULL, recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_consent_user_type ON consent_records(user_id, consent_type, recorded_at DESC);
CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  opt_in BOOLEAN NOT NULL DEFAULT 0, channel TEXT NOT NULL CHECK (channel IN ('web','sms','voice','email')),
  preferred_language TEXT NOT NULL CHECK (preferred_language IN ('en','hi','bn')), updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS profile_audit_log (
  log_id TEXT PRIMARY KEY, user_id TEXT, action TEXT NOT NULL, actor TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_user ON profile_audit_log(user_id, created_at DESC);
