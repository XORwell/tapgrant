# ADR-0006: Structured audit events

## Status

Accepted (2026-12-17).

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
The policy evaluator optionally emits `policy_evaluated` with its decision,
rule ID, and caller-supplied policy ID. Applications emit
`approval_cancelled` and `execution_reported` when those application-owned
transitions occur; execution reports use the `application` category while
authorization events use `authentication`.
The built-in stores expose expired sessions during HTTP cleanup sweeps so
those expiration events are not lost when a session is deleted before its next
token poll. Custom stores must implement the optional event-aware expiry
operation for the same guarantee. Only purpose, action digest, policy/rule IDs,
decisions, outcomes, and bounded result fields are emitted; tokens, codes,
cookies, personal data, and raw payloads are excluded.

Sink failures are isolated and never change authorization or policy outcomes.
`configured_sink` / `createConfiguredSink` provide optional redaction and
retention hooks; redacted attributes are validated against the same schema.
JSONL writes one compact JSON object per line. TapGrant does not persist event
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
  retention policy; configured hooks can redact attributes or filter events.
- `approval_cancelled` must be emitted by the application when it cancels an
  authorization. `execution_reported` must be emitted only after the
  application observes its own execution result.

## Schema reference

Each event contains `schema_version` (currently `1`), UUID `event_id` and
`correlation_id`, UTC ISO-8601 `timestamp`, `category`, `event_type`, and
allowlisted `attributes`. Correlation IDs may be supplied by the caller to
connect policy and application events to the HTTP authorization session.

| Event | Category | Allowed attributes |
| --- | --- | --- |
| `session_created` | authentication | `purpose` |
| `approval_requested` | authentication | `purpose` |
| `approval_viewed` | authentication | none |
| `approval_granted` | authentication | `action_digest` |
| `approval_denied` | authentication | `action_digest` |
| `approval_expired` | authentication | `action_digest` |
| `approval_cancelled` | authentication | `action_digest` |
| `authorization_consumed` | authentication | `result`, `action_digest` |
| `policy_evaluated` | authentication | `decision`, `policy_id`, `rule_id` |
| `execution_reported` | application | `outcome`, `action_digest`, `duration_ms` |

Field names use OpenTelemetry-friendly snake_case; `event_type` can be mapped
to an event name and the two categories kept as separate event domains without
requiring an OpenTelemetry dependency.

## Compatibility impact

Additive. Existing adapter behavior is unchanged when no event sink is
configured. Session metadata gains a correlation UUID only for audited flows.
