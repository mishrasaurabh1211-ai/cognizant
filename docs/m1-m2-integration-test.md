# M1–M2–M3 integration test (Phase 2)

The M1 scheduler already imports M2's `services.monitoring_agent.enrich_staged_update`
automatically when present. No mock enricher or production code changes are needed
for the tested contract. This test adds a reproducible cross-component regression
before declaring the web application integrated.

## Branches and execution

Use a **local integration branch** containing the current main branch, M1 PR #8,
M2 PR #5, and (for the corrected M3 unit tests) PR #9. Do not merge an open
teammate PR into main solely to run this test.

Snapshot validated 2026-12-27:
- main: `a6d6ce82f9e0153687a663ba297240ccbf696f95`
- PR #8: `c242fc90dbd1af501ae66d510517787ae50400b3`
- PR #5: `2fe3a406aec566f733f32d1a233ba2f0f9b09606`
- PR #9: `63ec3c38ca2339071ffb6031beb5531fa83c9331`

Install Python 3.11+ and Node.js 22+, activate the repo's Python virtual environment, then run:

```powershell
python -m pip install --only-binary=:all: -r requirements-m1.txt pytest
python -m pytest tests/test_m1_m2_integration.py -v -s
python -m pytest tests/test_m1_backend.py tests/test_m1_m2_integration.py tests/test_monitoring_agent.py tests/test_m3_services.py -q
node --test tests/m2_*.test.mjs
```

The integration test starts Uvicorn on an available loopback-only ephemeral
port, starts the real scheduler with deterministic M2 extraction, creates a fresh
temporary SQLite database and ephemeral test JWTs/encryption key, and launches the
actual M2 runtime via its JS bootstrapper. Only the fetched source text, LLM tool
selection and UI consent decision are scripted fixtures. The backend client uses
real HTTP, the database is real, and matching invokes the real M3 JS evaluator.
The test does not read .env, poll government websites, call an external LLM, contact
Twilio, notify citizens or write to an existing database. It shuts down and
cleans up after completion. The JS harness must only be invoked by its Python test.
No user-specific data or credentials are required.

## Coverage

- Scheduler readiness, CORS, staged enrichment and reviewer-role permissions
- Authenticated ownership and real persistence; denied or malformed consent
- Numeric/locale hydration, independent notification consent and update preservation
- Verified-only updates/history, M3 deterministic eligible/unknown/ineligible results
- Reset/cancellation before mutation, revocation and deletion checks
- Content hash deduplication and end-of-test database cleanup

## Remaining before release

- **M4:** wire actual frontend runtime, auth callbacks and trusted consent dialogs
  displaying the exact action/payload/identity; cancel on identity/session changes.
  The current test scripts the consent callback rather than exercising a browser.
- **M1/M2/M3:** repeat cross-component validation in a dedicated PostgreSQL test
  database; integrate human-reviewed monitoring sources (no production polling
  until permitted/validated). Previous standalone PostgreSQL checks are not a
  substitute for this combined test.
- **M3/M4:** review and connect localized, verified monitoring information and
  alerts to frontend UI. Static knowledge-base discovery and the verified
  monitoring/matching registry remain distinct; reconcile their version policy.
- **M1:** connect real identity provider, deployment configuration, database and
  scheduler supervision. Actual outbound SMS/voice/email delivery is not covered.
  The current matches endpoint returns web-readable events, not deliveries.

Do not publish live alerts from synthetic fixtures. Merge only through normal team review.

## Optional PostgreSQL cross-runtime validation

For a local PostgreSQL instance in WSL, use the existing restricted
`cognizant_m1` database role. Create a **new, dedicated empty test database** on
each run. Never use a production database or a database containing other test
data. Activate the WSL virtual environment with the M1 dependencies and
`psycopg` installed, and load Node.js.

```bash
sudo service postgresql start
export M1_TEST_POSTGRES_DB="cognizant_m1_e2e_$(date +%Y%m%d_%H%M%S)"
sudo -u postgres createdb -O cognizant_m1 "$M1_TEST_POSTGRES_DB"
python -m pytest tests/test_m1_m2_integration.py -k postgresql -v -s
unset M1_TEST_POSTGRES_DB
```

Enter the local PostgreSQL password only at the masked prompt. The test checks
the database name, role and absence of existing tables before auto-migrating.
It repeats the same synthetic HTTP contract suite against PostgreSQL.
The test removes the synthetic profile and matches; synthetic monitoring
history remains in the disposable database. Do not use the database for real
citizens. The normal full pytest run skips this opt-in test when no test database
name is set. No database is dropped automatically.
