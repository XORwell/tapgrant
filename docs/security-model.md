# TapGrant security model

TapGrant is an authorization and human-consent component. It does not
authenticate users, issue identities, execute application actions, or prove
that an approved action was performed.

## Security goals

- Bind each human decision to an authenticated application user and the
  requested client/resource context.
- Protect device codes, link secrets, browser seats, and approval results from
  disclosure and replay.
- For action-bound approvals, detect changes to the immutable action
  descriptor before the application executes it.
- Render approval data as inert, escaped HTML and avoid retaining raw payloads
  where a digest is sufficient.
- Fail closed when an action-bound grant is expired, denied, consumed, or
  presented with a different action.

## Trust boundaries and ownership

| Component | Trust / responsibility |
|-----------|------------------------|
| Application authentication | The application authenticates the person and supplies the trusted person identity to TapGrant. TapGrant is not an identity provider. |
| Agent/client | The agent and its descriptions are untrusted. Client IDs and agent metadata are labels unless the application verifies them. |
| TapGrant core | Maintains device-flow state, one-time link/browser binding, approval decision, and optional action digest. |
| Store | Must protect session data and provide the atomic operations required by the chosen flow. Built-in `MemoryStore` is process-local; `SQLiteStore` uses SQLite transactions. |
| Approval page | Displays consequences for human review; it is not an execution environment. Dynamic values must remain escaped text. |
| Application executor | Revalidates/consumes the approved action and performs it. It owns authorization enforcement at execution time, idempotency, and execution evidence. |
| Reverse proxy / sidecar | If identity is conveyed in headers, the proxy must authenticate it, overwrite client-supplied identity headers, and prevent direct public access to the sidecar. |

## Action binding and execution boundary

An action descriptor is canonicalized and hashed when an approval is started.
The application must present the action again through `consume()` immediately
before execution. A digest mismatch returns `ActionMismatch` and consumes the
approval; the application must not execute it and must request a new human
decision.

This proves only that the TapGrant store returned an approved, single-use grant
for the same descriptor digest. It does **not** make the application executor
atomic with TapGrant. A process may crash after consuming the grant but before
execution, or after execution but before recording a result. Distributed
exactly-once execution therefore requires an application-owned idempotency key
(normally `action_id`) and suitable transactional/outbox design.

## Tokens and secrets

- Do not place device codes, link secrets, browser seats, access tokens, or
  signing keys in logs, audit events, URLs beyond the single-use link exchange,
  or approval receipts.
- Built-in stores hash protocol secrets where appropriate; applications remain
  responsible for protecting issued application tokens.
- Use TLS outside local development.
- Do not put raw credentials or sensitive content in `parameters`,
  `summary`, `effects`, previews, or event metadata. Bind a payload digest and
  show only the minimum redacted preview necessary for informed consent.
- Use synthetic data in demos and tests.

## Approval pages and untrusted data

Approval text and agent metadata are untrusted input. The built-in renderers
HTML-escape dynamic values and render preview text as inert content. Do not
extend a custom renderer to accept arbitrary executable HTML from an agent.
Apply preview redaction before storing or rendering it, and disclose any
omitted/truncated fields to the approver.

Structured agent identity is stored with and included in the digest of the
action descriptor, then displayed on the approval page. Fields such as
`initiating_user` and `delegation_chain` may expose personal or internal
identifiers; applications should use the minimum necessary, preferably
pseudonymous references. TapGrant does not independently verify identity
claims or provide identity-field redaction.

## Receipts

Receipts are records of authorization decisions, not execution evidence.
Unsigned receipts rely on the trustworthiness of their delivery and storage
channel. HMAC-signed receipts provide integrity to holders of the shared key;
they do not provide third-party non-repudiation. Protect receipts as bearer
evidence and keep signing keys outside the repository and application logs.

## Audit events

HTTP lifecycle events are opt-in and contain allowlisted metadata only. Sink
failures propagate even when an approval or consumption transition has already
persisted; the transition is not rolled back. Applications must account for
that ambiguity and provide their own durable delivery, retention, and any
additional redaction. Emit `execution_reported` only from application code
that observed the execution outcome; TapGrant cannot infer or prove it.

## Known limitations

- `MemoryStore` is not shared across processes and loses state on restart.
- The atomicity guarantees of custom stores depend on their implementation;
  they must implement the optional atomic store operations when cross-thread or
  cross-process races matter.
- TapGrant cannot prove the identity assurance of an agent unless the
  application verifies that identity.
- TapGrant does not enforce the action after the application consumes a grant.
- A receipt does not prove execution, successful completion, or exactly-once
  behavior.

See [ADR-0001](adr/0001-action-binding.md), [ADR-0002](adr/0002-approval-receipts.md),
[ADR-0003](adr/0003-approval-previews.md), [ADR-0004](adr/0004-lightweight-policy-evaluation.md),
[ADR-0005](adr/0005-agent-identity-attribution.md), and
[ADR-0006](adr/0006-structured-audit-events.md) for the decisions behind these
boundaries.
