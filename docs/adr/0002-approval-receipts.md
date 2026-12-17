# ADR-0002: Verifiable approval receipts

## Status

Accepted (2026-12-17). Implements issue #13 (P0-03).

## Context

After a human decision, applications had no machine-readable evidence of what
was decided, by whom, when, and for which action. Issue #9 envisioned signed
decision receipts as Execution Context Tokens; this ADR delivers the portable
receipt core that such tokens can build on.

## Decision

A **receipt** (`tapgrant/receipt.py`, `ts/src/receipt.ts`) records exactly one
authorization decision with: `receipt_id`, `version`, `decision`
(`approved`/`denied`/`cancelled`), `client_reference`, `resource`,
`approval_timestamp`, and optional `action_id`, `action_digest`,
`approver_reference`, `agent_reference`, `policy_reference`,
`expiration_timestamp`, `correlation_id`, `signature`/`signature_algorithm`.

- **Serialization:** the RFC 8785 compatible restricted subset from ADR-0001;
  byte-identical across Python/TypeScript (pinned by `receipt_vectors` in
  `spec/conformance.json`).
- **Signature coverage:** the canonical form *excludes* the signature fields,
  so signing is deterministic and round-trippable.
- **Signing:** optional, via a `SigningProvider` protocol; built-in
  HMAC-SHA256 provider (`HS256`, stdlib `hmac` / Web Crypto). The algorithm
  identifier is JWS-aligned (RFC 7515 §3) so a future ES256/EdDSA provider can
  emit standard JWS compact serializations without schema changes.
- **Privacy:** `approver_reference` is opaque by convention
  (`approver_reference_for(person_id)` → `sha256:` digest); receipts never
  contain tokens, secrets or raw payloads.
- **Correlation:** `correlation_id` lets applications join their execution
  logs to authorization receipts; `action_digest` links the receipt to the
  exact approved action (ADR-0001).

## Alternatives considered

- **JWT/JWS as the container format now:** rejected for the core; adds
  base64url envelope complexity without changing the security properties.
  The schema and `HS256` algorithm label keep a JWS mapping open.
- **Mandatory signatures:** rejected; many deployments verify receipts
  against their own store and do not need cryptographic portability.
- **Embedding the person id directly:** rejected; opaque references preserve
  privacy while remaining correlatable by the issuing application.
- **W3C PROV-DM documents:** inspired-by only; full PROV adds modeling
  weight disproportionate to a single-decision record.

## Consequences

### Trust assumptions and limitations (normative for documentation)

- A receipt proves that *the tapgrant instance* recorded a decision bound to
  `action_digest` — nothing more.
- A receipt does **not** prove the action was executed, nor how execution
  went. Execution evidence is a separate, application-owned concern.
- An unsigned receipt is only as trustworthy as the channel it arrived over.
- A signed receipt proves integrity and origin *to holders of the
  verification key*; HMAC is symmetric, so it provides no third-party
  non-repudiation. **No non-repudiation claims are made.**
- Receipts are bearer evidence and must be protected at rest; they contain
  no credentials but reveal decision metadata.

## Compatibility impact

Fully additive module pair; no wire or storage changes. `issue_receipt` is
called by applications (typically inside `on_approved`/`onApprove` or denial
handlers); nothing changes for applications that do not use receipts.
