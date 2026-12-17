# Optional authorization extensions

TapGrant includes small, framework-neutral Python and TypeScript helpers for
delegation, multi-party approval, and authorization budgets. These are
application-side building blocks: they do not replace the device flow, bind
themselves to an action, or execute it. Keep the action descriptor and its
single-use consumption check at the execution boundary.

## Delegated approval

The application authenticates both people, supplies the delegator's existing
authority, and stores grants and revocations durably. A child grant can only
narrow its parent's scope and expiration.

```python
from tapgrant import create_delegation, validate_delegation

grant = create_delegation(
    delegation_id="grant-42",
    delegator_id="manager-7",
    delegate_id="approver-3",
    authority={"operation": ["review", "submit"], "resource": "application-9"},
    scope={"operation": "review", "resource": "application-9"},
    now=1_800_000_000,
    expires_at=1_800_003_600,
)
result = validate_delegation(
    grant,
    approver_id="approver-3",
    action={"operation": "review", "resource": "application-9"},
    now=1_800_000_100,
)
if result.authorized:
    # Record result.actual_approver_id and result.delegation_chain in app audit.
    ...
```

The TypeScript API is `createDelegation` and `validateDelegation`. Validation
does not authenticate either person; never accept an identity or grant from an
untrusted caller without checking it against application-controlled identity
and storage.

## Multi-party approval

The quorum helper records N-of-M votes. Any eligible denial is terminal, and a
partial quorum is never authorization. The included stores are process-local;
distributed applications must implement the atomic `QuorumStore` contract.

```python
from tapgrant import MemoryQuorumStore, cast_vote, create_quorum

store = MemoryQuorumStore()
quorum = create_quorum(
    store,
    "payment-104",
    initiator="agent-2",
    approvers=["finance-1", "finance-2", "finance-3"],
    required=2,
    now=1_800_000_000,
    deadline=1_800_003_600,
)
cast_vote(store, quorum.quorum_id, "finance-1", approve=True, now=1_800_000_010)
result = cast_vote(store, quorum.quorum_id, "finance-2", approve=True, now=1_800_000_020)
if result.status == "approved":
    # Separately consume the action's TapGrant authorization before execution.
    ...
```

The TypeScript equivalents are `MemoryQuorumStore`, `createQuorum`, and
`castVote`. For cross-process consistency, provide a durable atomic store.
Authenticate voters in the application and audit the returned approver IDs.

## Authorization budgets

Amounts are safe integers; monetary amounts use minor units and an explicit
three-letter uppercase currency. Reserve an upper bound before starting work,
validate immediately before execution, and settle the actual amount afterward.

```python
from tapgrant import AuthorizationBudget, InMemoryBudgetLedger

budget = AuthorizationBudget(
    "team-4-day",
    limit_units=20_000,
    period_seconds=86_400,
    ledger=InMemoryBudgetLedger(),
    currency="EUR",
)
decision = budget.reserve("payment-104", amount_units=2_500, now=1_800_000_000)
if decision.outcome == "reserved" and decision.reservation is not None:
    reservation = decision.reservation
    if budget.validate(reservation, now=1_800_000_001):
        # Execute the application action, then settle its actual amount.
        ...
        budget.settle(reservation, actual_units=2_300, now=1_800_000_005)
```

The TypeScript equivalents are `AuthorizationBudget` and
`InMemoryBudgetLedger`. The in-memory ledger is only a single-process
reference; production deployments that share a budget need an atomic,
durable `BudgetLedger`.

Reservation expiry prevents new execution but does not release held capacity:
an action may already have started. Settle work even if its reservation has
expired. Release only when the application knows the action did not execute.
Unsettled capacity conservatively remains held until accounted for or until
its period ends. A budget reservation cannot make an external side effect
atomic with validation, settlement, or revocation; applications need
idempotency and reconciliation for uncertain execution outcomes.

## MCP Apps and approval surfaces

An MCP App can present a rich preview, but its UI is not the authorization
boundary. The server must derive or verify the action descriptor, bind approval
to that descriptor, and consume authorization before execution. Treat
agent-supplied descriptions as untrusted display data, and do not assume that
rendering an approval screen proves what the server later executed.
