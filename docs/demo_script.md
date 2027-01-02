# Haq Mera AI — Demo Script

Concise walkthrough for demonstrating the browser-based Open Agentic Web interface, deterministic eligibility engine, authenticated profile consent lifecycle, and reviewer-gated scheme monitoring.

> **Disclaimer:** Haq Mera AI is an independent accessibility layer and not an official government decision-maker. All eligibility assessments are preliminary and use synthetic credentials/data in local demos.

---

## 1. Local Setup

### Static Frontend (Zero-Key Mode — No Backend Required)
Serve the repository root over HTTP (for example, `python -m http.server 5500`) and open `http://127.0.0.1:5500/web/`.

### Optional M1 FastAPI Backend (Profile & Monitoring Demos)
Follow `docs/m1-phase2-backend.md` to configure `.env` (`M1_JWT_SECRET`, `PROFILE_ENCRYPTION_KEY`, `M1_CORS_ORIGINS`) and start:

```bash
python -m uvicorn backend.main:create_app --factory --host 127.0.0.1 --port 8000
```

Issue short-lived local demo tokens in a second terminal:

```bash
python -m backend.issue_token --role user --minutes 60
python -m backend.issue_token --role reviewer --minutes 60
```

---

## 2. Demo Walkthrough (5–7 Minutes)

### Act 1 — Zero-Key Discovery & Multilingual Eligibility (`en` / `hi` / `bn`)
1. Open the web app without entering any LLM API key.
2. Switch the language selector across **English**, **Hindi**, and **Bengali** and search schemes in native script (e.g., `কন্যাশ্রী`, `PM-KISAN`).
3. Select a scheme, fill in eligibility fields, and click **Check eligibility**:
   - Deterministic verdicts (`eligible`, `not_eligible`, `needs_more_info`) compute locally from `data/schemes/*.json` and `data/field_labels.json`.
   - Missing fields stay `unknown` rather than coercing to `false`; unverified schemes remain clearly labeled.

### Act 2 — Conversational Agent & Conflict Confirmation
1. Open **AI settings**, choose a provider (Gemini, OpenAI, Groq, or OpenRouter), and enter a test API key (kept in page memory only until tab close or **Clear key**).
2. Send a natural-language query in English, Hindi, or Bengali describing eligibility details (e.g., age, state, student status).
3. Point out the shared runtime state:
   - Agent tool calls (`website_update_profile`, `website_get_eligibility_summary`) update the same controller state as the manual form.
   - **Manual precedence / conflict UX:** Manually enter an age (e.g., `34`), then tell chat a conflicting age (e.g., `35`). The manual value is preserved until the user clicks **Use suggested answer** or **Keep current answer**.
4. Open **Execution trace** to show sanitized turn metadata (tools called, router, duration, consent decisions) with zero API keys or personal identifiers.
5. Demonstrate **Clear chat** (preserves profile and results) vs. **Reset session** (clears profile, trace, and starts a fresh anonymous session).

### Act 3 — PII Guardrail & Fail-Closed Profile Consent
1. Attempt to send a message containing a sensitive personal identifier — M2/M4's PII guard blocks transmission before the LLM is invoked and displays a localized warning.
2. Explain the fail-closed persistent-profile contract (`runtime/index.js` + `backend/profiles.py`):
   - Profile persistence requires both an authenticated Bearer token and an explicit UI consent confirmation (`profileConsentHandler` returning strict `true`).
   - Declining consent keeps the user in stateless mode; revoking storage consent clears stored eligibility attributes, preferences, and cached matches.

### Act 4 — Reviewer-Gated Continuous Scheme Monitoring
1. Show the verification boundary in `backend/monitoring.py` and `runtime/backend_client.js`:
   - Automated polling stages candidate updates as `pending_review` without altering active citizen guidance.
   - Only a `reviewer` token can approve a canonical scheme payload and localized summaries (`en`/`hi`/`bn`) via `POST /api/monitoring/updates/{scheme_id}/{version}/verify`.
   - Citizen queries (`GET /api/monitoring/updates?verified_only=true`) and `website_get_monitoring_updates` only surface verified updates with official source attribution.

---

## 3. Automated Verification Commands

```bash
# M2 runtime, orchestrator, validator, and backend client tests (Node 22+)
node --test tests/m2_*.test.mjs

# M1 backend, M1-M2-M3 HTTP integration, and M3 service tests (activated venv)
python -m pytest -v
```
