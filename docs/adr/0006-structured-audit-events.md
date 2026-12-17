# ADR-0006: Structured audit events

## Status

Accepted (2026-12-17). Implements the versioned event schema and HTTP lifecycle
integration slice of issue #15.

## Context

Applications need safe, correlatable evidence of authorization decisions
without requiring a logging service, retaining credentials, or confusing
approval with execution.

## Decision

Provide a versioned event factory with strict per-event attribute allowlists,
UUID correlation IDs, JSONL and callback sinks, and an optional sink on the
Python and TypeScript HTTP adapters. When enabled, adapters persist one
correlation UUID in session metadata and emit session-created, approval
requested/viewed/granted/denied/expired, and authorization-consumed events.
The built-in stores expose expired sessions during HTTP cleanup sweeps so
those expiration events are not lost when a session is deleted before its next
token poll. Custom stores must implement the optional event-aware expiry
operation for the same guarantee. Only purpose, action digest, and bounded result fields are emitted; tokens,
codes, cookies, personal data, and raw payloads are excluded.

Sink exceptions propagate to the caller. A sink failure after an authorization
state transition does not roll back that state. TapGrant does not persist event
records, retry delivery, or provide an outbox.

## Alternatives considered

- **Mandatory logging backend:** rejected to preserve the zero-dependency,
  embeddable core.
- **Log raw session or request objects:** rejected because they contain
  credentials and personal data.
- **Claim execution from an approval event:** rejected; execution reporting is
  application-owned and must remain distinct from authorization evidence.

## Consequences

- Lifecycle events are opt-in. The application owns sink durability,
  retention, and any additional redaction.
- Cancellation and policy-evaluation events are available through the event
  factory but are not emitted automatically by the HTTP adapters.
- `execution_reported` must be emitted by the application after it observes
  its own execution result.

## Compatibility impact

Additive. Existing adapter behavior is unchanged when no event sink is
configured. Session metadata gains a correlation UUID only for audited flows.
