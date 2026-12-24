-- Haq Mera AI — Feature A: Secure User Profile Management
-- Data minimization: stores only attributes required by evaluateScheme()

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS users (
    user_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS user_profiles (
    user_id UUID PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
    -- Non-sensitive / enum fields used for scheme filtering & eligibility
    age INTEGER CHECK (age IS NULL OR (age >= 0 AND age <= 120)),
    state VARCHAR(64),
    district_encrypted BYTEA,              -- Fernet-encrypted PII
    annual_family_income NUMERIC(14, 2) CHECK (annual_family_income IS NULL OR annual_family_income >= 0),
    occupation VARCHAR(64),
    education_level INTEGER CHECK (education_level IS NULL OR education_level >= 0),
    areas_of_interest TEXT[] DEFAULT '{}',
    preferred_language VARCHAR(8) NOT NULL DEFAULT 'en' CHECK (preferred_language IN ('en', 'hi', 'bn')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS consent_records (
    consent_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    consent_type VARCHAR(32) NOT NULL CHECK (consent_type IN ('profile_storage', 'notifications')),
    granted BOOLEAN NOT NULL,
    policy_version VARCHAR(16) NOT NULL DEFAULT '1.0',
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notification_preferences (
    user_id UUID PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
    opt_in BOOLEAN NOT NULL DEFAULT FALSE,
    channel VARCHAR(16) NOT NULL DEFAULT 'web' CHECK (channel IN ('web', 'sms', 'voice', 'email')),
    preferred_language VARCHAR(8) NOT NULL DEFAULT 'en' CHECK (preferred_language IN ('en', 'hi', 'bn')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS profile_audit_log (
    log_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID,                          -- Nullable so deletion logs survive if needed
    action VARCHAR(32) NOT NULL CHECK (action IN ('create', 'retrieve', 'update', 'delete', 'consent_granted', 'consent_revoked')),
    actor VARCHAR(32) NOT NULL DEFAULT 'user',
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_consent_user_type ON consent_records(user_id, consent_type, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_user ON profile_audit_log(user_id, created_at DESC);
