# Haq Mera AI — Frontend Architecture

**Project:** Cognizant Open Agentic Web  
**Owner:** M4 — Frontend, UX & QA  
**Version:** 0.1  
**Status:** Draft — Pending Integration Confirmation  
**Target:** Open Agentic Web MVP Profile 0.3

## 1. Scope and objectives

Provide an accessible browser-based interface for discovering welfare schemes, checking preliminary eligibility and obtaining application guidance in English, Hindi and Bengali. The frontend must remain usable without an LLM API key. The deterministic evaluator is the sole authority for eligibility outcomes.

Phase 1 covers architecture and integration planning only. Implementation begins in Phase 2 after review. This document records M4 design choices and proposed interfaces; it does not establish agreements on behalf of other members.

## 2. Technology stack

- Semantic HTML5, CSS and vanilla JavaScript ES modules.
- Static browser-first deployment without a frontend build process.
- No mandatory frontend framework or backend agent server.
- Reuse M3's JavaScript evaluator and M2's browser agent rather than duplicating their logic.
- Serve through HTTP(S), not file URLs, for module and JSON loading.

The precise browser runtime and deployment paths remain subject to M1 confirmation.

## 3. Proposed file structure

```text
web/
├── index.html
├── styles.css
├── app.js
├── i18n.js
├── components/
│   ├── chat.js
│   ├── profile.js
│   ├── schemes.js
│   ├── action-plan.js
│   ├── settings.js
│   └── trace.js
└── services/
    ├── scheme-service.js
    └── agent-service.js
```

| Module | Responsibility |
|---|---|
| index.html | Semantic page structure and component containers |
| styles.css | Layout, responsive styling and accessibility |
| app.js | Initialization, event coordination and rendering lifecycle |
| i18n.js | Static UI translations and locale selection |
| chat.js | Transcript, message input and agent status |
| profile.js | Anonymous eligibility field editing and validation |
| schemes.js | Scheme discovery, filtering and structured results |
| action-plan.js | Document checklist, application guidance, sources, copy and print |
| settings.js | BYOK configuration interface |
| trace.js | Sanitized execution trace display |
| scheme-service.js | Registry loading and adapter to M3 evaluator |
| agent-service.js | Adapter to the agreed M2 invocation interface |

The shared state module location is pending agreement. Avoid implementing a competing state store or agent runtime. The module split may be simplified if the reference runtime requires a different arrangement.

## 4. User interface

### 4.1 Desktop layout

Use a split-screen dashboard with approximately 40% chat and 60% results. The header contains branding, locale selector, settings and reset-session controls. A persistent disclaimer remains visible. The left panel contains the conversation, suggested prompts and message input. The right panel contains search, editable profile, eligibility filters, scheme cards and application guidance. A collapsible execution trace is available without obstructing the main workflow.

### 4.2 Mobile layout

| Viewport | Proposed layout |
|---|---|
| >= 1024 px | Full split-screen |
| 768–1023 px | Compact split-screen |
| < 768 px | Switchable chat and results tabs |

Preserve state when switching tabs. Show result counts where useful. Avoid horizontal scrolling and provide accessible consent dialogs. Breakpoints are provisional and should be validated with real devices.

## 5. Execution modes

**Zero-key mode:** browse schemes, search, edit anonymous eligibility attributes, run deterministic evaluation and view application guidance without any LLM invocation.

**BYOK conversational mode:** configure a supported provider and model to enable intent discovery, profile extraction, follow-up questions and grounded explanations. The LLM must not independently decide eligibility. If no usable key or configured default endpoint exists, prompt the user to configure settings or continue manually. Do not clear existing state on errors.

Settings should support provider preset, custom base URL where permitted, model ID, API key, Save and Clear Key. Provider list, storage policy and runtime integration remain pending M1/M2 approval. M4 proposes sessionStorage for credentials, subject to agreement. No token streaming is proposed for the MVP; lightweight progress indicators are preferred where supported.

## 6. State ownership and data flow

| State | Proposed owner | Lifetime |
|---|---|---|
| Anonymous profile | Shared AppState | Page memory |
| Evaluation results and version | Shared AppState | Page memory |
| Conversation history | M2 runtime | Page memory |
| Execution trace | M2 runtime | Page memory |
| Selected locale and UI filters | M4 frontend | Page memory |
| API credentials | Agreed runtime/settings layer | Pending; sessionStorage proposed |

```mermaid
flowchart TD
    A[Manual profile controls] --> C[Shared AppState]
    B[M2 conversational agent] --> C
    C --> D[M3 deterministic evaluator]
    E[Scheme registry] --> D
    D --> F[Evaluation results]
    F --> G[Scheme cards]
    F --> H[Action checklist]
```

Both manual and agent-driven updates must use the same validated profile update boundary. Manual updates trigger deterministic reevaluation without LLM calls. Preserve boolean false and numeric zero as valid values; missing attributes remain unknown. Use evaluation versions to prevent stale responses from overwriting newer results.

Proposed hooks from M2: `updateProfileField(field, value)`, `clearProfileField(field)`, `resetConversation()` and `resetSession()`. Reset conversation preserves profile and results. Reset session clears conversation, profile, results and trace; credential deletion is a separate explicit settings action unless the team agrees otherwise.

The exact AppState schema, subscriptions, ownership of evaluation triggers and hook signatures are pending confirmation.

## 7. Scheme registry and evaluator integration

Load the ten production scheme JSONs. Exclude `schema_template.json` and `source_audit_manifest.json`. Use an explicit registry or agreed generated manifest; do not assume a static web server exposes directory listings.

Production schemes: APY, AB PM-JAY, PM-KISAN, PMJJBY, PMSBY, SSY, Kanyashree, Lakshmir Bhandar, Rupashree and Yuvasree.

The inspected M3 branch exports `evaluateScheme(scheme, profile)` and `rankAndFilterSchemes(schemes, profile, query)`. Search covers localized names, aliases, categories and benefit summaries. The current implementation returns `eligible`, `not_eligible` or `unknown` and flat rule traces. M2 proposes `needs_more_info` for incomplete assessments, nested clause results and structured missing information.

Do not freeze frontend rendering against either incompatible response contract until M2/M3 agree. Use a service adapter to isolate schema changes. Preserve canonical field types and all 41 distinct eligibility keys; obtain labels, input types and allowed values from the agreed field catalog. Never implement a separate eligibility engine in the frontend.

Known issue for M3 review: short-circuit evaluation can omit later clauses from traces, and a failed branch within a successful OR group must not be presented as an overall failure.

### 7.1 Results and application guidance

Show localized scheme name, category, jurisdiction, preliminary status, relevant rule explanations, missing information, benefit summary, mandatory/optional documents, application link, offline steps and sources where available. Preserve the existing mandatory/optional document structure; defer conditional document schema extensions pending M3 approval. Keep official links and thresholds unchanged. Provide a copyable and printable checklist rather than SMS delivery.

Display actual verification metadata. The inspected scheme sample is marked `unverified`; M2's audit reports the same for all ten production schemes. M3 must reconcile verification metadata before release. Do not present unverified data as verified merely because a last-verified date exists.

## 8. Agent integration boundary

M1 must select the reference browser runtime (M2's recommended Path A) or a custom wrapper (Path B). Under Path A, use agreed site actions and structured tool results to update shared state. Under Path B, agree on request/response fields, profile patches, locale, evaluation version, trace and error handling. Do not parse free-text LLM responses as authoritative structured state.

Errors such as missing key, provider/CORS failure, rate limits, validation failure and step limits must be non-destructive. Display progress and recoverable error messages. Cross-origin calls require explicit consent and an allow-list of permitted context. Never expose API keys to peers, prompts, URLs, manifests or trace output. Irreversible actions require the agreed pre-check and confirmation policy.

## 9. Multilingual strategy

English is the default locale. M4 maintains static UI labels, headings, controls, status text, errors and disclaimer translations in `i18n.js`. M3 owns static scheme content and field-label catalog; M2 owns grounded conversational responses. Use English fallback with an indicator when scheme translations are missing. Locale changes must preserve the profile and conversation. Structured cards follow the UI locale; conversational language may follow the user's message language under M2's proposed policy. Never use unverified LLM translations to replace structured eligibility thresholds, document requirements or government URLs.

## 10. Accessibility, privacy and safety

- Use semantic HTML, accessible control names, visible keyboard focus, logical tab order and sufficient contrast.
- Use readable fonts supporting Devanagari and Bengali; declare language attributes appropriately.
- Communicate statuses with text as well as colour; announce meaningful dynamic updates accessibly.
- Provide understandable validation messages, responsive controls and accessible dialogs.
- Never request or store names, phone numbers, Aadhaar/PAN identifiers, addresses or bank account numbers. Listing documents needed for government applications does not imply collecting them.
- Keep profile and conversation data in page memory, cleared on reload. Anonymous household attributes may still be sensitive; minimize sharing and redact traces.
- Render untrusted text safely, validate external links and avoid injecting raw agent or dataset HTML.
- Preserve the repository's three guardrails: `no_pii_collection`, `deterministic_rules_only`, `preliminary_disclaimer`.

Repository disclaimer (retain persistently, with approved translations):

> Haq Mera AI is an independent accessibility layer and not an official government decision-maker. All eligibility assessments are preliminary and backed by verified JSON rule sets.

The wording's verification claim is a release dependency: M3 must confirm verification or the team must approve accurate revised wording before public release.

## 11. QA strategy

All cases below are planned acceptance tests, not completed test results.

| ID | Test | Expected result |
|---|---|---|
| F01 | Registry load | Ten production schemes; supporting JSONs excluded |
| F02 | Search | Localized names, aliases, categories; case and whitespace handled |
| F03 | Empty/no-match search | All schemes or appropriate empty state |
| F04 | Locale change | Correct labels/fallback; session preserved |
| F05 | Profile editing | Valid types; false and zero preserved; invalid values rejected |
| F06 | Missing attributes | Unknown, not automatically ineligible |
| F07 | Nested AND/OR rules | Group outcomes accurately represented |
| F08 | Result cards | Correct statuses, evidence and verification metadata |
| F09 | Action plan | Correct documents, links, offline steps, copy/print |
| F10 | Conversation reset | Profile and results preserved |
| F11 | Session reset/reload | Citizen session state cleared as specified |
| A01 | No API key | Manual workflow remains functional |
| A02 | Valid key | Conversational mode and tool calls work |
| A03 | Invalid key/CORS/rate limit | Recoverable error; existing state preserved |
| A04 | Agent profile update | Manual controls and results synchronize |
| A05 | Manual profile update | Agent sees current profile; no LLM call for evaluation |
| A06 | Stale response | Older evaluation cannot overwrite newer state |
| A07 | Peer-origin consent | No unauthorized contact or context sharing |
| A08 | Execution trace | Accurate metadata without secrets |
| N01 | Responsive layout | Desktop, tablet and mobile usable |
| N02 | Browser compatibility | Chrome, Edge and Firefox smoke tests |
| N03 | Script rendering | English, Hindi and Bengali display correctly |
| N04 | Accessibility | Keyboard navigation, labels, focus and contrast |
| N05 | Privacy | No PII collection; no credentials in trace/logs/URLs |
| N06 | Network/data failure | Clear error and recovery path |
| N07 | Disclaimer | Persistent and accurate in all locales |

Use browser DevTools, Node.js functional tests, M3's `tests/eval_profiles.json` and a manual QA checklist. Playwright is optional if time permits. Validate evaluator fixtures against the final schema and coordinate rule correctness with M3.

## 12. Cross-role decisions pending

| Owner | Required decision |
|---|---|
| M1 | Reference browser runtime versus custom wrapper; manifest migration and public deployment paths |
| M1/M2 | Supported BYOK providers/models, credential lifetime, default endpoint and invocation interface |
| M2/M4 | Shared AppState schema, location, update/reset hooks and trace interface |
| M2/M3 | Final eligibility result contract, status vocabulary and clause-level explanations |
| M3 | Canonical field catalog, registry loading contract, document schema, verification audit and static translations |
| M4 | Validate layout and accessibility against chosen runtime; maintain UI translations and QA |

## 13. Implementation roadmap

1. Phase 1: review this architecture, resolve outstanding contracts and record agreed changes.
2. Phase 2: build responsive UI, locale controls and scheme browsing using the agreed registry interface.
3. Phase 3: integrate profile state, evaluator, action checklist and structured results.
4. Phase 4: integrate conversational agent, settings, trace and consent flows.
5. Phase 5: run functional, integration, accessibility and end-to-end QA; fix issues and submit PR.

Later phase numbering is a proposed implementation sequence, subject to team workflow alignment.

## 14. References and review basis

- M2 Integration Proposals — Open Agentic Web, sections 1–8.
- Repository README and agent-spec.json inspected locally.
- M3 branch `origin/feat/kb-retrieval`, inspected evaluator and KB specification (commit shown as `766afcf` during review).
- Local `data/schemes/lakshmir_bhandar.json` sample and scheme directory listing.

No implementation or automated testing is claimed by this document. Update the draft after team confirmation before treating integration interfaces as frozen.
