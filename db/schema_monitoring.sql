-- Shared persistent monitoring/index tables (compatible with PostgreSQL).
CREATE TABLE IF NOT EXISTS monitored_sources (
  scheme_id TEXT PRIMARY KEY, source_url TEXT NOT NULL, department TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('central','state')), state_applicability TEXT NOT NULL,
  last_hash TEXT, version INTEGER NOT NULL DEFAULT 1, last_checked_at TEXT, last_error TEXT
);
CREATE TABLE IF NOT EXISTS staged_scheme_updates (
  scheme_id TEXT NOT NULL REFERENCES monitored_sources(scheme_id),
  version INTEGER NOT NULL, verification_status TEXT NOT NULL CHECK (verification_status IN ('unverified','verified','rejected')),
  update_json TEXT NOT NULL, approved_scheme_json TEXT,
  PRIMARY KEY (scheme_id, version)
);
CREATE INDEX IF NOT EXISTS idx_updates_status ON staged_scheme_updates(verification_status, scheme_id, version);
CREATE TABLE IF NOT EXISTS matching_results (
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  scheme_id TEXT NOT NULL, version INTEGER NOT NULL, event_json TEXT NOT NULL,
  PRIMARY KEY (user_id, scheme_id, version),
  FOREIGN KEY (scheme_id, version) REFERENCES staged_scheme_updates(scheme_id, version)
);
