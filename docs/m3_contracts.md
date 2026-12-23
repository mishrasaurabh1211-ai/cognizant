# Member 3 — Integration & Data Contracts (Haq Mera AI)

**Owner:** Saurabh Mishra (`m3` — Data, Security & Automation)  
**Scope:** Secure User Profile Management (Feature A), Continuous Government Scheme Monitoring (Feature B), and Eligibility Engine Contract.

---

## 1. Core Eligibility Engine Contract (`evaluateScheme`)

- **Allowed `status` values:** strictly `"eligible"` | `"not_eligible"` | `"unknown"`.
- **Null / missing rule:** Missing or `null` profile fields MUST remain `null` / `None` and evaluate to `"unknown"` — never coerced to `false`.
- **Verifier metadata:** Standardized across all scheme JSONs and `data/schemes/source_audit_manifest.json` as `"verified_by": "m3"`.

```json
{
  "scheme_id": "string",
  "status": "eligible",
  "missing_fields": [],
  "matched_conditions": [],
  "failed_conditions": [],
  "last_verified": "2026-12-23",
  "source_url": "https://...",
  "verified_by": "m3"
}
