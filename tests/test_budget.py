"""Focused tests for optional authorization budgets."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

import pytest

from tapgrant import (
    AuthorizationBudget,
    BudgetError,
    InMemoryBudgetLedger,
)


def budget(
    ledger: InMemoryBudgetLedger | None = None,
    *,
    limit: int = 10,
    period: int = 60,
    **options,
) -> AuthorizationBudget:
    return AuthorizationBudget(
        "account-1",
        limit,
        period,
        ledger or InMemoryBudgetLedger(),
        **options,
    )


def test_period_boundary_reserves_exact_limit_and_resets_next_period():
    gate = budget(limit=5)
    first = gate.reserve("a", 3, 59)
    second = gate.reserve("b", 2, 59)
    assert first.outcome == second.outcome == "reserved"
    assert first.reservation is not None
    assert first.reservation.expires_at == 60
    assert gate.reserve("c", 1, 59).reason == "budget_limit"
    assert gate.reserve("d", 5, 60).outcome == "reserved"


def test_integer_units_currency_and_safe_boundaries():
    ledger = InMemoryBudgetLedger()
    gate = AuthorizationBudget("money", 500, 60, ledger, currency="EUR")
    approved = gate.reserve("payment-1", 500, 0)
    assert approved.outcome == "reserved"
    assert approved.reservation is not None
    assert approved.reservation.currency == "EUR"

    with pytest.raises(BudgetError, match="integer"):
        gate.reserve("float", 1.5, 1)  # type: ignore[arg-type]
    with pytest.raises(BudgetError, match="currency"):
        AuthorizationBudget("bad", 10, 60, ledger, currency="eur")
    with pytest.raises(BudgetError, match="safe integer"):
        AuthorizationBudget("bad-units", 2**53, 60, ledger)


def test_duplicate_reservation_is_idempotent_and_conflicting_reuse_denied():
    gate = budget()
    original = gate.reserve("same", 4, 10)
    duplicate = gate.reserve("same", 4, 11)
    assert original.outcome == duplicate.outcome == "reserved"
    assert duplicate.reservation == original.reservation
    assert gate.reserve("same", 5, 11).outcome == "denied"
    assert gate.reserve("other", 7, 11).reason == "budget_limit"


def test_settlement_and_release_are_idempotent_and_terminal():
    gate = budget()
    reservation = gate.reserve("settle", 6, 10).reservation
    assert reservation is not None
    assert gate.settle(reservation, 3, 11)
    assert gate.settle(reservation, 3, 12)
    assert not gate.settle(reservation, 2, 12)
    assert gate.reserve("after-settle", 7, 12).outcome == "reserved"
    with pytest.raises(BudgetError, match="cannot exceed"):
        gate.settle(reservation, 7, 12)

    release_gate = budget(limit=5)
    released = release_gate.reserve("release", 5, 12).reservation
    assert released is not None
    assert release_gate.release(released, 13)
    assert release_gate.release(released, 14)
    assert not release_gate.settle(released, 1, 14)
    assert release_gate.reserve("after-release", 5, 14).outcome == "reserved"


def test_expiry_disables_execution_but_capacity_stays_held_until_accounted():
    gate = budget(limit=5, reservation_ttl_seconds=10)
    reservation = gate.reserve("expires", 5, 1).reservation
    assert reservation is not None
    assert gate.validate(reservation, 10)
    assert not gate.validate(reservation, 11)
    assert gate.reserve("expires", 5, 11).reason == "ledger_duplicate"
    assert gate.reserve("fresh", 1, 11).reason == "budget_limit"
    assert gate.settle(reservation, 4, 11)
    assert gate.reserve("fresh", 1, 11).outcome == "reserved"
    assert gate.reserve("full", 1, 11).reason == "budget_limit"
    assert gate.reserve("next-period", 5, 60).outcome == "reserved"

    release_gate = budget(limit=5, reservation_ttl_seconds=10)
    unused = release_gate.reserve("unused", 5, 1).reservation
    assert unused is not None
    assert not release_gate.validate(unused, 11)
    assert release_gate.release(unused, 11)
    assert release_gate.reserve("fresh", 5, 11).outcome == "reserved"


def test_revocation_blocks_future_reservations_and_invalidates_live_token():
    gate = budget()
    reservation = gate.reserve("live", 3, 10).reservation
    assert reservation is not None and gate.validate(reservation, 11)
    assert gate.revoke()
    assert not gate.validate(reservation, 11)
    assert gate.reserve("new", 1, 11).reason == "ledger_revoked"


def test_limit_can_escalate_but_ledger_failure_never_can():
    class BrokenLedger(InMemoryBudgetLedger):
        def reserve(self, record, now):
            raise RuntimeError("offline")

    gate = budget(limit=2, escalate_to_approval=True)
    assert gate.reserve("first", 2, 0).outcome == "reserved"
    assert gate.reserve("over", 1, 0).outcome == "approval_required"
    broken = budget(BrokenLedger(), limit=2, escalate_to_approval=True)
    denied = broken.reserve("offline", 1, 0)
    assert denied.outcome == "denied"
    assert denied.reason == "ledger_unavailable"
    assert denied.reservation is None


def test_partial_or_malformed_ledger_results_never_authorize():
    class PartialLedger(InMemoryBudgetLedger):
        def reserve(self, record, now):
            return "reserved", None  # type: ignore[return-value]

    class TruthyLedger(InMemoryBudgetLedger):
        def validate(self, record, now):
            return "true"  # type: ignore[return-value]

    gate = budget(PartialLedger())
    decision = gate.reserve("partial", 1, 0)
    assert decision.outcome == "denied"
    assert decision.reason == "ledger_invalid"

    gate = budget(TruthyLedger())
    reservation = gate.reserve("valid", 1, 0).reservation
    assert reservation is not None
    assert not gate.validate(reservation, 1)


def test_settlement_and_revocation_fail_closed_when_ledger_unavailable():
    class FlakyLedger(InMemoryBudgetLedger):
        fail = False

        def settle(self, record, actual_units, now):
            if self.fail:
                raise RuntimeError("offline")
            return super().settle(record, actual_units, now)

        def revoke(self, budget_id):
            if self.fail:
                raise RuntimeError("offline")
            return super().revoke(budget_id)

    ledger = FlakyLedger()
    gate = budget(ledger)
    reservation = gate.reserve("r", 1, 0).reservation
    assert reservation is not None
    ledger.fail = True
    assert not gate.settle(reservation, 1, 1)
    assert not gate.revoke()


def test_memory_ledger_is_bounded_and_fails_closed_when_full():
    ledger = InMemoryBudgetLedger(max_records=2)
    gate = budget(ledger, limit=10)
    assert gate.reserve("one", 1, 0).outcome == "reserved"
    assert gate.reserve("two", 1, 0).reason == "ledger_full"


def test_concurrent_reservations_never_exceed_period_limit():
    gate = budget(limit=7)
    with ThreadPoolExecutor(max_workers=20) as pool:
        results = list(pool.map(lambda i: gate.reserve(f"r-{i}", 1, 10), range(30)))
    assert sum(result.outcome == "reserved" for result in results) == 7
    assert sum(result.outcome == "denied" for result in results) == 23
