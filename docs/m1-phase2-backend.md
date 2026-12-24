# M1 Phase 2 — FastAPI integration

This branch implements the Cognizant web backend, not the Twilio voice project. It builds on main (M3 monitoring service) and the approved PR #3 profile schema/contracts. The M2 PR #5 remains a separate dependency: when `services/monitoring_agent.py` lands, the scheduler automatically imports `enrich_staged_update`. Until then, a monitoring run returns 503 and does not advance hashes or stage unenriched content. PR #5's trusted consent UI changes remain required before enabling agent-driven persistence.

## Start locally (Windows PowerShell)

From the Cognizant repository root, with Python 3.11+ and Node.js 22+:

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements-m1.txt
Copy-Item .env.example .env
python -c "import secrets; print(secrets.token_urlsafe(48))"
python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
notepad .env
```

Copy the first generated value to `M1_JWT_SECRET`, the second to `PROFILE_ENCRYPTION_KEY`. Keep both private. Leave `MONITORING_ENABLED=false` for local development. Do not replace an existing key for a database containing encrypted data: migrate/rotate with the previous key and a controlled re-encryption process. `.env` and `.runtime/` are ignored by Git.

```powershell
python -m uvicorn backend.main:create_app --factory --host 127.0.0.1 --port 8000
```

Open `http://127.0.0.1:8000/docs` (Swagger) or `/health` and `/ready`. If the frontend is on another local port, change `M1_CORS_ORIGINS` to the exact frontend origin. The database persists in `.runtime/m1.db` by default. Do not run with real citizen profiles or expose this development server publicly.

### Auth for a controlled demo

In a second terminal, from the same repository and activated virtualenv:

```powershell
python -m backend.issue_token --role user --minutes 60
python -m backend.issue_token --role reviewer --minutes 60
```

Each command prints a UUID and a private JWT. Reissue a token for an existing UUID with `--user-id <uuid>`. Requests pass `Authorization: Bearer <token>`. The authenticated subject establishes profile ownership; never accept a claimed owner in a payload. Only a reviewer token can inspect unverified updates/run monitoring/review a staged version. This operator-issued JWT flow is for team testing; connect the real identity provider and trusted consent UX before production. Never embed the signing key or a reviewer token in frontend code.

## M2/M4 endpoint mapping

| Method | Route | Notes |
| --- | --- | --- |
| POST | `/api/profiles` | Explicit JSON boolean `consent_given: true`; authenticated subject; 201 with M3 ProfileOutput |
| GET/PUT/DELETE | `/api/profiles/{user_id}` | Owner only; PUT preserves omitted fields; DELETE removes persisted profile/consent/preferences/matches |
| POST | `/api/profiles/{user_id}/consent` | `consent_type`, strict `granted`, optional policy version |
| GET/PUT | `/api/profiles/{user_id}/preferences` | `opt_in`, `channel`, `preferred_language`; separate notification consent necessary to opt in |
| GET | `/api/monitoring/status` | Scheduler enabled/running, enrichment availability, counts |
| GET | `/api/monitoring/updates?verified_only=true&scheme_id=...` | `{updates: [...]}`; default verified-only; nonverified access requires reviewer |
| GET | `/api/schemes/history/{scheme_id}` | `{scheme_id, history: [...]}` verified versions only |
| GET | `/api/matching/results?user_id=...` | `{results: [...]}`; authenticated user only; omitted ID uses token subject |
| POST | `/api/monitoring/run` | Reviewer-only; one manual poll of configured sources |
| POST | `/api/monitoring/updates/{scheme_id}/{version}/verify` | Reviewer-only explicit decision; verified requires canonical reviewed `scheme` and reviewed `localized_summary` for `en`, `hi`, `bn` |

M2's backend client can use `bootHaqMeraRuntime({ backendBaseUrl, getAuthToken, getUserId, profileConsentHandler })`. The `getUserId` callback must return the token subject. A creation payload may not enable notifications; use the separate consent and preference endpoints after explicit user confirmation. PUT cannot regrant revoked storage consent or change notification preferences. Revoking storage consent physically removes stored eligibility attributes, district, preferences and match results; the consent ledger remains for explicit re-creation. Missing fields are null/unknown, not false. `annual_family_income` serializes as a precise decimal string. `district` is field-encrypted; the other profile attributes require database access controls/encryption at rest in deployment.

The backend cannot infer whether a true boolean was produced by a user or an LLM. M2 must enforce the trusted, fail-closed consent callback and never grant consent through model output alone. Keep profile writes unavailable to an untrusted agent until that fix is integrated.

## Monitoring and verification

The scheduler is off unless `MONITORING_ENABLED=true`. Enable only after integrating M2 enrichment and reviewing the manifest. Run **one Uvicorn worker** when scheduling is enabled. Polling reads only the checked-in HTTPS manifest, refuses redirects, caps response size/PDF pages, and stages changed content with M3's normalized hash/version function. Failures leave the prior hash intact. Enrichment does not promote updates. No real source was fetched during automated tests. Source changes require a manual migration/review rather than dynamically accepting supplied URLs.

Review staged versions using the reviewer-only list. To verify, send `decision: "verified"`, a human-reviewed full canonical scheme rule document (`id`, nonempty eligibility tree, typed field-catalog rules, unique leaf IDs, valid evidence references and HTTPS sources) and a human-reviewed localized summary for all three locales. `decision: "rejected"` needs no scheme. The endpoint checks the reviewer role, uses the token subject as `verified_by`, and records `last_verified`. Already reviewed versions cannot be changed, and a stale version cannot supersede a newer verified version. It never modifies the repository's static knowledge-base JSON. The approved, persistent snapshot is the active **monitoring/matching** registry; M2/M4 should use the verified endpoints for monitoring UI. Updating the broader static discovery catalog is a separate integration.

On approval, the backend runs M3's matcher against persisted, consented, opted-in profiles and invokes the unchanged JS `evaluateScheme` using a local Node subprocess without an LLM or network. Unknown and ineligible results produce no alert. Match reads re-evaluate using latest verified versions and current consent; changes/revocations clear existing results. This delivers web-readable match events, not live SMS, email or voice notifications. No outbound notification is sent.

## Tests and deployment

```powershell
python -m unittest discover -s tests -p "test_m1_backend.py" -v
```

Tests use isolated temporary SQLite files, synthetic source text and synthetic rule fixtures; the matching assertion calls the real M3 Node engine. With M2 integrated, also run `node --test tests/m2_*.test.mjs` and the complete Python test suite. Do not treat the synthetic scheme fixtures as real government eligibility rules.

For PostgreSQL, install `requirements-m1-postgres.txt`, set a private PostgreSQL `DATABASE_URL`, apply `db/schema_profiles.sql` then `db/schema_monitoring.sql`, and configure the same secrets. `M1_AUTO_MIGRATE=true` explicitly opts into running reviewed migrations on startup; otherwise startup checks for required tables. SQLite is the tested development path; PostgreSQL requires a separate live integration test. TLS, real identity/consent integration, database backups, rate limits, retention policy, scheduler supervision, and a review of official data sources remain deployment tasks.
