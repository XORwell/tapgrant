# ADR-0001: Exact action binding via canonical action descriptors

## Status

Accepted (2026-12-17). Implements issue #11 (P0-01).

## Context

A tapgrant approval historically bound a human decision to `client_id`,
`scope`, `resource` and free-text `summary`/`effects`. Nothing prevented an
application (or a compromised agent) from executing a *materially different*
action than the one the human approved: recipients, amounts, targets or
payloads could drift between approval and execution, and an approval could be
replayed for a different action.

## Decision

Introduce a versioned **action descriptor** (`tapgrant/action.py`,
`ts/src/action.ts`) with these fields: `action_id`, `action_type`,
`operation`, `client_id`, `resource`, optional `agent_id`, `target`,
`payload_digest`, `expires_at`, plus `parameters`, `effects`, `created_at`,
`version`.

- **Canonicalization:** RFC 8785 (JCS) compatible restricted subset:
  UTF-8, no insignificant whitespace, object keys sorted (by Unicode code
  point; identical to JCS code-unit ordering for BMP keys), minimal string
  escaping. Deviations from full JCS are deliberate and documented:
  floats are rejected (Python/ECMAScript number formatting differs in edge
  cases), lone surrogates are rejected, integers beyond the ECMAScript safe
  range are rejected.
- **Digest:** SHA-256 hex over the canonical form. Compared constant-time.
- **Binding:** `core.start(..., action=...)` validates that descriptor
  `client_id`/`resource` match the session, rejects expired descriptors,
  stores the descriptor dict and digest in session meta, and echoes
  `action_digest` in the device response.
- **Consumption:** `core.consume()` behaves like `poll()` for unbound
  sessions. For bound sessions the caller must present the same action; a
  digest mismatch (or a missing/expired descriptor) returns `ActionMismatch`
  and the approval is **consumed (fail closed)** so a mutated action can
  never be executed under a consumed-then-retried approval.
- **No raw payloads:** applications bind `payload_digest`
  (e.g. `payload_sha256(body)`) instead of storing payloads.

## Alternatives considered

- **Full RFC 8785 including float serialization:** rejected; the float
  formatting algorithm is complex and error-prone to duplicate in stdlib-only
  Python. The restricted subset covers all realistic authorization payloads;
  monetary values use integer minor units + ISO 4217 currency strings.
- **Canonical CBOR / protobuf:** rejected; adds non-stdlib dependencies and
  hurts debuggability of the approval page and receipts.
- **Binding only a parameter hash without the full descriptor:** rejected;
  the descriptor's structured fields are needed by previews (#12), policy
  (#14) and receipts (#13).
- **Non-consuming mismatch (retry allowed):** rejected; fail-closed
  consumption removes any oracle that replays an approval against mutated
  actions. A materially changed action must obtain a fresh human approval.

## Consequences

- Approvals are single-use (already true) *and* single-action (new).
- `ActionMismatch` is a new `PollResult` variant — additive API change.
- Sessions without a descriptor behave exactly as before (backward
  compatible); conformance scenario `action_binding_unbound_legacy` pins this.
- Cross-language byte-identical canonicalization is enforced by
  `action_vectors` in `spec/conformance.json`, executed by both suites.

### Boundary between authorization and execution

TapGrant authorizes; the application executes. `consume()` returning
`Approved` proves only: *a human approved this exact action descriptor, and
this is the first and only consumption of that approval.* It does not prove
the action was executed, nor executed exactly once in a distributed system.

### Distributed execution and idempotency limitations

Atomic single-consumption holds within one store: `MemoryStore`
(single process), `SQLiteStore` (single database file, incl. multi-process
via WAL transactions). Custom stores must implement atomic `poll`-time
deletion (see `AtomicDeviceStore`) for the same guarantee. Across independent
stores there is no global exactly-once semantics; applications performing
non-idempotent distributed execution need their own idempotency keys
(`action_id` is suitable) in addition to tapgrant's consumption guarantee.

## Compatibility impact

Fully additive: new optional `action` parameter on `start`/`startDevice`, new
`consume`/`verify_action` functions, new `action_digest` response field, new
`ActionMismatch` result type. Existing sessions, stores, HTTP flows and
policies are unchanged.
