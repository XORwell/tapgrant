# ADR-0008: Optional multi-party approval quorum helper

## Status

Accepted (2026-12-17). P2-09 adds an optional authorization-state helper; it
does not change TapGrant's core flow.

## Context

Applications may need one authorization decision to require multiple distinct
approvers. This state is separate from TapGrant's single-approval device flow
and must not imply that an application action has been executed.

## Decision

Provide dependency-free Python and TypeScript quorum helpers for configurable
N-of-M approval. A quorum has a caller-supplied unique ID, initiator, distinct
eligible approver IDs, threshold, and absolute Unix-seconds deadline. It starts
`pending`; one eligible approver can cast one vote. Partial approvals remain
`pending`. Reaching N approvals changes the state to `approved`.

Any eligible denial immediately and terminally changes the quorum to `denied`,
even when approvals have already been recorded. Expiration occurs when an
operation observes `now >= deadline`; expiration takes precedence over a vote
or cancellation at that time. Only the initiator can cancel a pending quorum.
Approved, denied, expired, and cancelled states are terminal. Optional
separation of duties prevents the initiator from voting; distinct approvers
are always required.

The small store protocol requires `vote` to atomically expire/check state,
enforce eligibility and one-vote-per-person, and record the vote and resulting
state. The included bounded in-memory stores are reference implementations:
Python serializes transitions with a lock within the process; TypeScript's
synchronous operations serialize within one JavaScript isolate. They retain
records until capacity is reached and do not evict terminal records. They do
not coordinate across processes, workers, machines, or separate store
instances. Applications needing cross-process consistency must provide a
durable store implementing the same atomic contract.

Applications must check for `approved` and then call TapGrant's action
consumption operation before executing the action. This helper neither consumes
action authorization nor authenticates identities, binds votes to a particular
action, provides durable audit, or executes/cancels application work. Caller
IDs, clocks, identity authentication, persistence, and cleanup remain
application responsibilities.

## Consequences

- The helper is opt-in and does not alter TapGrant core, storage, or existing
  approval behavior; it is available through package-level helper exports.
- `pending` is never an authorization result; callers must require the exact
  `approved` state.
- The atomic store contract is the consistency boundary. A non-atomic custom
  adapter can over-count votes and does not satisfy the protocol.
- Deadlines use integer Unix seconds and are enforced when the store is
  accessed; no background timer changes an idle quorum's state.
