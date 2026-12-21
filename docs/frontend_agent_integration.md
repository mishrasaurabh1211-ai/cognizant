# Haq Mera AI — Frontend–Agent Integration Contract

**Version:** 0.1 · **Status:** Proposed for review · **Owners:** M2 (Agent), M4 (Frontend/UX/QA)

## 1. Scope

Phase 1 architecture proposal for the Cognizant web application. No implementation is authorized by this draft. The frontend and conversational agent share a canonical citizen profile and deterministic eligibility results. Manual browsing, profile editing and evaluation must work without an LLM API key.

## 2. Shared AppState

```javascript
const AppState = {
    sessionId: null,
    profile: {},
    profileMetadata: {},
    evaluationResults: [],
    evaluationVersion: 0,
    uiLocale: "en",
    isEvaluating: false
};
```

- Initialize an anonymous session ID at startup. Keep session data in page memory.
- Profile keys and value validation follow M3's proposed `data/field_labels.json` catalog, not a separate hardcoded list.
- `profileMetadata[field] = { source: "manual" | "agent" }` records provenance.
- Preserve valid zero and false values; absent fields represent unknown information.
- Increment `evaluationVersion` once per accepted batch that changes profile values. Results must correspond to that version and session.
- Conversation history and trace belong to the agent runtime; search, filters, tabs and dialogs belong to the frontend. Credentials are separate from shared state.
- Only the controller writes shared state. The LLM cannot assign eligibility verdicts.

## 3. Controller interface

| Hook | Responsibility |
|---|---|
| `getState()` | Return an immutable snapshot |
| `subscribe(listener)` | Notify subscribers; return an unsubscribe function |
| `patchProfile(patch, options)` | Validate and apply a batch of updates |
| `updateProfileField(field, value)` | Manual single-field update |
| `clearProfileField(field)` | Remove a field and its metadata |
| `resolveProfileConflict(conflictId, decision)` | Accept or reject a pending proposed value |
| `evaluateEligibility()` | Controller invokes M3's deterministic evaluator |
| `setLocale(locale)` | Set supported UI language |
| `resetConversation()` | Clear conversation and invalidate pending turns |
| `resetSession()` | Clear session data and start a new anonymous session |

Module ownership, exact signatures and synchronous/asynchronous return types remain to be agreed.

### Batch update example

```javascript
patchProfile({ age: 35 }, { source: "agent" });
```

Illustrative response:

```javascript
{
    ok: true,
    updatedFields: ["age"],
    rejectedFields: [],
    conflicts: [],
    evaluationVersion: 1
}
```

Validate each field; apply accepted changes atomically as one batch; evaluate once; notify subscribers. No value change means no reevaluation. Invalid fields must not erase existing valid values. The result must distinguish partial acceptance from complete success; exact rejection and conflict object shapes are pending agreement.

## 4. Profile conflict resolution

| Existing value | Incoming value | Proposed behaviour |
|---|---|---|
| Missing | Valid agent or manual value | Accept |
| Agent | Manual | Accept manual value |
| Manual | Identical agent value | Preserve manual provenance |
| Manual | Conflicting agent value | Preserve current value; request confirmation |
| Agent | Conflicting agent value | Request clarification |
| Any | Invalid value | Reject |

Pending conflicts must be tied to the current session and field revision. Reject stale confirmations if the field has changed since the conflict was created. A confirmed replacement should retain user-confirmed provenance (proposed as manual).

## 5. Reset and cancellation

| Data | Reset conversation | Reset session |
|---|---|---|
| Conversation history | Clear | Clear |
| Profile and metadata | Preserve | Clear |
| Eligibility results | Preserve | Recompute for empty profile |
| Execution trace | Preserve | Clear |
| API key and UI language | Preserve | Preserve |
| Pending requests and conflicts | Cancel/clear | Cancel/clear |

Provide a separate Clear Key control. Use AbortController where supported and a conversation generation counter. Generate a new session ID on full reset. Reject outdated responses before rendering or applying patches, even if transport cancellation fails. Revalidate patches against current profile state if manual edits occur during an agent turn. Discard stale evaluation results.

## 6. Execution trace

M2 produces sanitized trace data; M4 renders a collapsible drawer. Illustrative normalized frontend payload:

```javascript
{
    turnId: "turn-001",
    status: "completed",
    router: "example-provider",
    model: "example-model",
    toolsCalled: ["website_update_profile"],
    contactedOrigins: [],
    consentDecisions: [],
    actionReceipts: [],
    evaluationVersion: 2,
    durationMs: 1250,
    error: null
}
```

Statuses: running, completed, failed, cancelled. Tool names and provider/model values are examples, not runtime commitments. Record only actual execution events; do not fabricate successful tool calls. Exclude API keys, authorization headers, raw prompts, private messages, sensitive profile values and unsanitized errors. Display external origins without sensitive URL parameters. Nested receipt and consent schemas remain pending.

## 7. Privacy and consent

- M4 detects likely Aadhaar, PAN, phone, email, bank account and other unnecessary identifiers before submission, blocks detected identifiers and provides localized guidance.
- M2 independently validates and sanitizes outbound messages and tool payloads. Pattern matching cannot guarantee detection of all names, addresses or identifiers.
- Allow only necessary eligibility attributes; do not automatically transmit the full profile to external peers. Sensitive eligibility attributes require particular care and data minimization.
- Never place credentials in prompts, URLs, logs, traces or peer requests.
- Cross-origin actions must respect the agreed allowlist and consent policy. Irreversible actions require explicit consent and prechecks; no government application submission is assumed in MVP.
- Errors must preserve valid local state and expose only safe, localized messages.

## 8. Locale contract

Supported UI locales: `en`, `hi`, `bn`. Each agent invocation includes `uiLocale`; ambiguous or language-neutral messages fall back to that locale. Structured cards follow UI locale and use English fallback when translations are missing. M4 owns static UI translations; M3 owns scheme data and field labels; M2 owns conversational replies. The LLM must not rewrite canonical rule values or verdicts.

## 9. Eligibility integration dependency (M3)

Use a thin scheme-service adapter around the deterministic engine. Load only production schemes from the source audit manifest. Structured clause results must preserve nested all/any semantics; a failed branch inside a passing OR is not a scheme failure. Proposed status naming: `needs_more_info` instead of `unknown`, pending agreement. Preserve mandatory/optional documents, application guidance and source verification metadata. Do not label unverified schemes as verified. The preliminary disclaimer must not claim verification that the audit does not establish.

## 10. QA acceptance criteria

- Manual profile editing and eligibility evaluation work without a key.
- A valid multi-field patch triggers exactly one reevaluation.
- Invalid fields do not overwrite valid values; zero and false are preserved.
- Manual values survive conflicting agent patches until confirmation.
- Reset during an in-flight request prevents stale messages and patches.
- Concurrent manual edits cannot be silently overwritten by stale agent responses.
- Trace and errors contain no credentials or unnecessary personal data.
- Locale switching and ambiguous-input fallback work across EN/HI/BN.
- Unverified schemes and nested OR results are represented accurately.
- Consent denial prevents the corresponding external action.

## 11. Decisions required before implementation

| Owner | Confirmation required |
|---|---|
| M2 + M4 | State ownership, hook signatures, patch/conflict/error schemas, reset semantics and trace contract |
| M2 + M3 | Evaluator status names and structured clause results |
| M3 | Final field catalog and evaluator result shape |
| M1 | Reference runtime versus custom wrapper, BYOK providers and credential storage, external-action consent mechanism |
| Team | Accurate disclaimer wording and final architecture approval |

The camelCase trace example is a proposed frontend-normalized shape; it does not supersede an existing snake_case runtime transport contract. Adapter mapping may be needed. Session storage for credentials remains a proposal, not a finalized decision. Review this contract before updating `docs/frontend_architecture.md` to v0.2 and beginning Phase 2.
