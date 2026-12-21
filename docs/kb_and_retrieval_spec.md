@'
# Knowledge Base, Retrieval & Evaluation Spec
**Owner:** Saurabh Mishra (Member 3 — Data Science & Knowledge Management)
**Project:** Haq Mera AI — Open Agentic Web (`haq-mera-ai-web-agent`)

## 1. Scheme JSON Schema (`data/schemes/*.json`)
Each verified welfare scheme follows a uniform structure:
- `id`, `version`, `jurisdiction` (`central` | `west_bengal`), `category`
- `localized_names`: `{ "en": "...", "hi": "...", "bn": "..." }`
- `aliases`: list of multilingual/colloquial search terms
- `benefits_summary`, `application_status`, `deadline`
- `eligibility`: rule tree (`all` / `any` / `not`) with `{ id, field, op, value, evidence_ref }`
- `documents`, `application_link`, `offline_steps`, `sources`, `verification_status`, `last_verified`

## 2. Deterministic Evaluation Contract
### Input: Citizen Profile
```json
{
  "state": "west_bengal",
  "gender": "female",
  "age": 30,
  "swasthya_sathi_enrolled": true,
  "annual_income": null
}
