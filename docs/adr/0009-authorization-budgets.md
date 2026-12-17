# ADR-0009: Optional authorization budgets

## Status

Accepted (2026-12-17).

## Context

Applications sometimes need authorization ceilings for spend, quotas, or other
integer-counted work. The core authorization flow must remain framework-neutral
and must not imply that approval or a budget reservation executes an action.
Concurrent requests must not each observe and consume the same remaining
capacity.

## Decision

Add opt-in Python and TypeScript budget helpers that use a small application-
replaceable atomic ledger. A budget has a stable identifier, integer-unit
limit, fixed period length in seconds, and optional three-letter uppercase
currency. Periods are Unix-epoch-aligned windows. Monetary amounts use integer
minor units and must provide their currency; floating-point amounts are
rejected. The helpers use JavaScript-safe integers in both languages.

`reserve` must succeed before the caller executes work. A successful result
contains a time-limited reservation; callers can validate it immediately
before execution, then settle it with an actual amount no greater than the
reserved amount, or release unused capacity. Settlement and release are
idempotent for matching repeated requests. Reservation identifiers are
idempotency keys: reusing one with different parameters, or after its terminal
state, never creates a new authorization. `approval_required` is an escalation
signal only; it is not authorization and creates no reservation.

The ledger atomically reserves capacity against all unsettled reservations and
settled usage in the same period, pins each budget's limit/period/currency
configuration, and records terminal reservation states. Expiration prevents
the reservation from authorizing new execution, but does not release its held
capacity: expiry alone cannot establish that previously started work was
abandoned. Settlement remains valid after expiry so callers can account for
work that began while the reservation was live. Release remains valid after
expiry only when the caller knows the work was not executed. Unsettled capacity
continues to count until it is settled or explicitly released; it no longer
affects later periods. Revocation prevents new reservations and makes
outstanding unstarted reservations fail validation. Ledger errors, unknown
results, conflicts, and capacity exhaustion deny authorization; they are never
converted into approval-required outcomes.

The included bounded in-memory ledger is a reference for one Python process
(thread-safe) and one JavaScript isolate (synchronous operations do not
interleave). It does not evict idempotency or revocation records: once full, it
fails closed. Multi-process or multi-worker guarantees require an application-
provided ledger with atomic shared operations implementing the same protocol.
No storage backend or execution framework is selected by this helper.

## Consequences and limitations

- Applications own budget identifiers, time sources, idempotency keys, ledger
  durability, and ledger retention.
- The caller must reserve a safe upper bound before execution. Settlement
  rejects an amount above that reservation; it cannot prevent or reverse an
  external side effect that has already occurred.
- Callers must settle completed work or release capacity only when they know
  the work did not execute. Abandoned reservations can conservatively consume
  the remainder of their period; applications need reconciliation for crashes
  or uncertain external outcomes.
- A failed settlement/release reports failure and is not authorization.
  Applications must handle accounting failures after execution according to
  their own reconciliation process.
- Expiration or revocation can invalidate a reservation before execution.
  Validation should be performed immediately before execution, but no
  framework-neutral helper can make that check atomic with an external side
  effect or interrupt an action already in progress. Expiry is an execution
  deadline, not automatic capacity reclamation.
- A failed revocation is unconfirmed; callers must not treat it as successful
  and should retry when their ledger is available.
- The helper does not persist data itself, emit audit events, or participate in
  TapGrant's core, storage, approval, or token lifecycle.

## Alternatives considered

- **Float amounts:** rejected because rounding and currency precision make
  accounting ambiguous.
- **Read-then-write counters:** rejected because concurrent requests could
  exceed a limit.
- **Mandatory database/backend:** rejected to keep the helper optional and
  framework-neutral.
- **Treat escalation as authorization:** rejected; an approval workflow must
  independently produce an authorization decision.
