"""Optional, framework-neutral authorization budgets.

Reservations must be made before an application executes the authorized work.
The helper records authorization capacity; it does not execute or roll back
application actions.
"""

from __future__ import annotations

import re
import threading
from dataclasses import dataclass
from typing import Literal, Protocol

MAX_SAFE_UNITS = 9_007_199_254_740_991
_CURRENCY = re.compile(r"^[A-Z]{3}$")
_IDENTIFIER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$")

LedgerStatus = Literal[
    "reserved", "limit", "revoked", "duplicate", "conflict", "full", "unavailable"
]
Outcome = Literal["reserved", "approval_required", "denied"]


class BudgetError(ValueError):
    """Raised when a budget or reservation request is malformed."""


@dataclass(frozen=True)
class BudgetRecord:
    budget_id: str
    reservation_id: str
    amount_units: int
    limit_units: int
    period_seconds: int
    period_index: int
    period_ends_at: int
    expires_at: int
    currency: str | None


def _same_reservation_request(left: BudgetRecord, right: BudgetRecord) -> bool:
    return (
        left.budget_id == right.budget_id
        and left.reservation_id == right.reservation_id
        and left.amount_units == right.amount_units
        and left.limit_units == right.limit_units
        and left.period_seconds == right.period_seconds
        and left.period_index == right.period_index
        and left.period_ends_at == right.period_ends_at
        and left.currency == right.currency
    )


class BudgetLedger(Protocol):
    """Atomic operations required of an application-provided ledger.

    Implementations shared across processes must provide the same atomicity
    guarantees as :class:`InMemoryBudgetLedger`.
    """

    def reserve(
        self, record: BudgetRecord, now: int
    ) -> tuple[LedgerStatus, BudgetRecord | None]: ...

    def settle(self, record: BudgetRecord, actual_units: int, now: int) -> bool: ...

    def release(self, record: BudgetRecord, now: int) -> bool: ...

    def validate(self, record: BudgetRecord, now: int) -> bool: ...

    def revoke(self, budget_id: str) -> bool: ...


@dataclass(frozen=True)
class Reservation:
    budget_id: str
    reservation_id: str
    amount_units: int
    currency: str | None
    period_index: int
    period_ends_at: int
    expires_at: int


@dataclass(frozen=True)
class BudgetDecision:
    outcome: Outcome
    reservation: Reservation | None = None
    reason: str = ""


def _integer(value: object, name: str, *, minimum: int = 0) -> int:
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or not minimum <= value <= MAX_SAFE_UNITS
    ):
        raise BudgetError(f"{name} must be a safe integer >= {minimum}")
    return value


class AuthorizationBudget:
    """A fixed integer-unit limit for each time period.

    ``currency=None`` denotes non-monetary units. Monetary amounts must use
    integer minor units and an explicit three-letter uppercase currency code.
    """

    def __init__(
        self,
        budget_id: str,
        limit_units: int,
        period_seconds: int,
        ledger: BudgetLedger,
        *,
        currency: str | None = None,
        reservation_ttl_seconds: int = 300,
        escalate_to_approval: bool = False,
    ) -> None:
        if (
            not isinstance(budget_id, str)
            or _IDENTIFIER.fullmatch(budget_id) is None
        ):
            raise BudgetError("budget_id must be a 1-256 character ASCII identifier")
        self.budget_id = budget_id
        self.limit_units = _integer(limit_units, "limit_units")
        self.period_seconds = _integer(period_seconds, "period_seconds", minimum=1)
        self.reservation_ttl_seconds = _integer(
            reservation_ttl_seconds, "reservation_ttl_seconds", minimum=1
        )
        if currency is not None and (
            not isinstance(currency, str) or _CURRENCY.fullmatch(currency) is None
        ):
            raise BudgetError("currency must be a three-letter uppercase code")
        if not isinstance(escalate_to_approval, bool):
            raise BudgetError("escalate_to_approval must be a boolean")
        self.currency = currency
        self.ledger = ledger
        self.escalate_to_approval = escalate_to_approval

    def _record(
        self, reservation_id: str, amount_units: int, now: int
    ) -> BudgetRecord:
        if (
            not isinstance(reservation_id, str)
            or _IDENTIFIER.fullmatch(reservation_id) is None
        ):
            raise BudgetError("reservation_id must be a 1-256 character ASCII identifier")
        amount = _integer(amount_units, "amount_units")
        timestamp = _integer(now, "now")
        period_index = timestamp // self.period_seconds
        period_ends_at = (period_index + 1) * self.period_seconds
        expires_at = min(timestamp + self.reservation_ttl_seconds, period_ends_at)
        if period_ends_at > MAX_SAFE_UNITS or expires_at > MAX_SAFE_UNITS:
            raise BudgetError("period timestamp exceeds the safe integer range")
        return BudgetRecord(
            budget_id=self.budget_id,
            reservation_id=reservation_id,
            amount_units=amount,
            limit_units=self.limit_units,
            period_seconds=self.period_seconds,
            period_index=period_index,
            period_ends_at=period_ends_at,
            expires_at=expires_at,
            currency=self.currency,
        )

    def reserve(
        self, reservation_id: str, amount_units: int, now: int
    ) -> BudgetDecision:
        """Atomically reserve capacity before execution; never approves on error."""
        record = self._record(reservation_id, amount_units, now)
        if record.amount_units > self.limit_units:
            return self._limit_decision()
        try:
            status, canonical = self.ledger.reserve(record, now)
        except Exception:  # noqa: BLE001 - custom ledger failures deny authorization.
            status, canonical = "unavailable", None
        if status == "reserved":
            if (
                canonical is None
                or not isinstance(canonical, BudgetRecord)
                or not _same_reservation_request(record, canonical)
                or not isinstance(canonical.expires_at, int)
                or isinstance(canonical.expires_at, bool)
                or not now < canonical.expires_at <= record.period_ends_at
                or canonical.expires_at > record.expires_at
                or canonical.expires_at > MAX_SAFE_UNITS
            ):
                return BudgetDecision("denied", reason="ledger_invalid")
            return BudgetDecision(
                "reserved",
                Reservation(
                    self.budget_id,
                    reservation_id,
                    canonical.amount_units,
                    canonical.currency,
                    canonical.period_index,
                    canonical.period_ends_at,
                    canonical.expires_at,
                ),
                "capacity_reserved",
            )
        if status == "limit":
            return self._limit_decision()
        return BudgetDecision("denied", reason=f"ledger_{status}")

    def _limit_decision(self) -> BudgetDecision:
        if self.escalate_to_approval:
            return BudgetDecision("approval_required", reason="budget_limit")
        return BudgetDecision("denied", reason="budget_limit")

    def _reservation_record(
        self, reservation: Reservation, now: int
    ) -> BudgetRecord:
        if (
            not isinstance(reservation, Reservation)
            or reservation.budget_id != self.budget_id
            or not isinstance(reservation.reservation_id, str)
            or _IDENTIFIER.fullmatch(reservation.reservation_id) is None
            or reservation.currency != self.currency
        ):
            raise BudgetError("reservation does not belong to this budget")
        _integer(now, "now")
        period_index = _integer(reservation.period_index, "period_index")
        period_ends_at = _integer(reservation.period_ends_at, "period_ends_at")
        expires_at = _integer(reservation.expires_at, "expires_at")
        if (
            period_ends_at != (period_index + 1) * self.period_seconds
            or period_ends_at > MAX_SAFE_UNITS
            or not 0 < expires_at <= period_ends_at
        ):
            raise BudgetError("reservation period or expiry is invalid")
        return BudgetRecord(
            budget_id=self.budget_id,
            reservation_id=reservation.reservation_id,
            amount_units=_integer(reservation.amount_units, "amount_units"),
            limit_units=self.limit_units,
            period_seconds=self.period_seconds,
            period_index=period_index,
            period_ends_at=period_ends_at,
            expires_at=expires_at,
            currency=reservation.currency,
        )

    def settle(self, reservation: Reservation, actual_units: int, now: int) -> bool:
        """Settle once; exact duplicate settlements are idempotent."""
        actual = _integer(actual_units, "actual_units")
        record = self._reservation_record(reservation, now)
        if actual > record.amount_units:
            raise BudgetError("actual_units cannot exceed the reserved amount")
        try:
            return self.ledger.settle(record, actual, now) is True
        except Exception:  # noqa: BLE001 - post-execution accounting failure is explicit.
            return False

    def release(self, reservation: Reservation, now: int) -> bool:
        """Release an unused reservation; exact duplicates are idempotent."""
        record = self._reservation_record(reservation, now)
        try:
            return self.ledger.release(record, now) is True
        except Exception:  # noqa: BLE001 - release failures must not authorize work.
            return False

    def validate(self, reservation: Reservation, now: int) -> bool:
        """Check that the reservation remains live immediately before execution."""
        record = self._reservation_record(reservation, now)
        try:
            return self.ledger.validate(record, now) is True
        except Exception:  # noqa: BLE001 - validation errors fail closed.
            return False

    def revoke(self) -> bool:
        """Prevent future reservations; false means revocation was not confirmed."""
        try:
            return self.ledger.revoke(self.budget_id) is True
        except Exception:  # noqa: BLE001 - revocation must be confirmed.
            return False


class InMemoryBudgetLedger:
    """Bounded, thread-safe reference ledger for one process only.

    Full capacity and storage errors fail closed. Use a shared application
    ledger with atomic transactions/operations for multi-process deployments.
    """

    def __init__(self, max_records: int = 10_000) -> None:
        self.max_records = _integer(max_records, "max_records", minimum=1)
        self._lock = threading.RLock()
        self._configs: dict[str, tuple[int, int, str | None]] = {}
        self._revoked: set[str] = set()
        self._records: dict[tuple[str, str], tuple[BudgetRecord, str, int | None]] = {}

    @staticmethod
    def _same_request(left: BudgetRecord, right: BudgetRecord) -> bool:
        return _same_reservation_request(left, right)

    def _config_ok(self, record: BudgetRecord) -> bool:
        config = (record.limit_units, record.period_seconds, record.currency)
        existing = self._configs.get(record.budget_id)
        return existing is None or existing == config

    def reserve(
        self, record: BudgetRecord, now: int
    ) -> tuple[LedgerStatus, BudgetRecord | None]:
        key = (record.budget_id, record.reservation_id)
        with self._lock:
            existing = self._records.get(key)
            if existing is not None:
                old_record, state, _ = existing
                if not self._same_request(old_record, record):
                    return "conflict", None
                if state == "reserved":
                    if now >= old_record.expires_at:
                        return "duplicate", None
                    return "reserved", old_record
                return "duplicate", None
            if record.budget_id in self._revoked:
                return "revoked", None
            if not self._config_ok(record):
                return "conflict", None
            used_slots = (
                len(self._configs)
                + len(self._revoked - self._configs.keys())
                + len(self._records)
            )
            needed_slots = 1 + (record.budget_id not in self._configs)
            if used_slots + needed_slots > self.max_records:
                return "full", None
            used = 0
            for (budget_id, _), (other, state, settled) in self._records.items():
                if (
                    budget_id != record.budget_id
                    or other.period_index != record.period_index
                ):
                    continue
                if state == "reserved":
                    # Expiry blocks new execution, but does not prove that
                    # already-started work was abandoned.
                    used += other.amount_units
                elif state == "settled":
                    used += settled or 0
            if used + record.amount_units > record.limit_units:
                return "limit", None
            self._configs.setdefault(
                record.budget_id,
                (record.limit_units, record.period_seconds, record.currency),
            )
            self._records[key] = (record, "reserved", None)
            return "reserved", record

    def _entry(
        self, record: BudgetRecord
    ) -> tuple[tuple[str, str], BudgetRecord, str, int | None] | None:
        key = (record.budget_id, record.reservation_id)
        entry = self._records.get(key)
        if (
            entry is None
            or not self._same_request(entry[0], record)
            or entry[0].expires_at != record.expires_at
        ):
            return None
        return key, *entry

    def settle(self, record: BudgetRecord, actual_units: int, now: int) -> bool:
        with self._lock:
            entry = self._entry(record)
            if entry is None:
                return False
            key, stored, state, settled = entry
            if state == "settled":
                return settled == actual_units
            if state != "reserved":
                return False
            self._records[key] = (stored, "settled", actual_units)
            return True

    def release(self, record: BudgetRecord, now: int) -> bool:
        with self._lock:
            entry = self._entry(record)
            if entry is None:
                return False
            key, stored, state, _ = entry
            if state == "released":
                return True
            if state != "reserved":
                return False
            self._records[key] = (stored, "released", None)
            return True

    def validate(self, record: BudgetRecord, now: int) -> bool:
        with self._lock:
            entry = self._entry(record)
            if entry is None:
                return False
            _, stored, state, _ = entry
            return (
                state == "reserved"
                and record.budget_id not in self._revoked
                and now < stored.expires_at
            )

    def revoke(self, budget_id: str) -> bool:
        with self._lock:
            if (
                budget_id not in self._configs
                and budget_id not in self._revoked
                and len(self._configs)
                + len(self._revoked - self._configs.keys())
                + len(self._records)
                + 1
                > self.max_records
            ):
                return False
            self._revoked.add(budget_id)
            return True
