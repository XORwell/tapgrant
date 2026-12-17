"""Optional, application-owned N-of-M authorization quorum state machine.

This helper records quorum decisions only. It does not consume TapGrant
actions or authorize execution by itself.
"""

from __future__ import annotations

from dataclasses import dataclass
from threading import RLock
from typing import Literal, Protocol

QuorumStatus = Literal["pending", "approved", "denied", "expired", "cancelled"]
MAX_APPROVERS = 256
MAX_IDENTIFIER_LENGTH = 256
MAX_SAFE_INTEGER = 9_007_199_254_740_991


class QuorumError(ValueError):
    """Invalid quorum input or an illegal state transition."""


class QuorumNotFoundError(QuorumError):
    """The requested quorum does not exist."""


class QuorumStoreFullError(QuorumError):
    """The bounded reference store has reached its configured capacity."""


@dataclass(frozen=True)
class Quorum:
    quorum_id: str
    initiator: str
    approvers: tuple[str, ...]
    required: int
    deadline: int
    separation_of_duties: bool
    approvals: tuple[str, ...] = ()
    denied_by: str | None = None
    status: QuorumStatus = "pending"


class QuorumStore(Protocol):
    """Persistence contract; vote must atomically validate and record a vote."""

    def create(self, quorum: Quorum) -> Quorum: ...

    def get(self, quorum_id: str, now: int) -> Quorum: ...

    def vote(self, quorum_id: str, approver: str, approve: bool, now: int) -> Quorum:
        """Atomically expire/check state, enforce one vote per approver, and decide."""
        ...

    def cancel(self, quorum_id: str, actor: str, now: int) -> Quorum: ...


def _identifier(value: object, field: str) -> str:
    if (
        not isinstance(value, str)
        or not value.strip()
        or len(value) > MAX_IDENTIFIER_LENGTH
    ):
        raise QuorumError(f"{field} must be a non-empty string of at most {MAX_IDENTIFIER_LENGTH} characters")
    return value


def _timestamp(value: object, field: str) -> int:
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or value < 0
        or value > MAX_SAFE_INTEGER
    ):
        raise QuorumError(f"{field} must be a non-negative safe integer timestamp")
    return value


def create_quorum(
    store: QuorumStore,
    quorum_id: str,
    *,
    initiator: str,
    approvers: tuple[str, ...] | list[str],
    required: int,
    deadline: int,
    now: int,
    separation_of_duties: bool = False,
) -> Quorum:
    """Create an N-of-M quorum, with an absolute Unix-seconds deadline."""
    quorum_id = _identifier(quorum_id, "quorum_id")
    initiator = _identifier(initiator, "initiator")
    now = _timestamp(now, "now")
    deadline = _timestamp(deadline, "deadline")
    if deadline <= now:
        raise QuorumError("deadline must be later than now")
    if not isinstance(approvers, (tuple, list)) or not 1 <= len(approvers) <= MAX_APPROVERS:
        raise QuorumError(f"approvers must contain between 1 and {MAX_APPROVERS} identities")
    members = tuple(_identifier(a, "approver") for a in approvers)
    if len(set(members)) != len(members):
        raise QuorumError("approvers must be distinct")
    if isinstance(required, bool) or not isinstance(required, int) or not 1 <= required <= len(members):
        raise QuorumError("required must be an integer between 1 and the number of approvers")
    if not isinstance(separation_of_duties, bool):
        raise QuorumError("separation_of_duties must be a boolean")
    return store.create(
        Quorum(
            quorum_id=quorum_id,
            initiator=initiator,
            approvers=members,
            required=required,
            deadline=deadline,
            separation_of_duties=separation_of_duties,
        )
    )


def get_quorum(store: QuorumStore, quorum_id: str, *, now: int) -> Quorum:
    return store.get(_identifier(quorum_id, "quorum_id"), _timestamp(now, "now"))


def cast_vote(
    store: QuorumStore,
    quorum_id: str,
    approver: str,
    *,
    approve: bool,
    now: int,
) -> Quorum:
    if not isinstance(approve, bool):
        raise QuorumError("approve must be a boolean")
    return store.vote(
        _identifier(quorum_id, "quorum_id"),
        _identifier(approver, "approver"),
        approve,
        _timestamp(now, "now"),
    )


def cancel_quorum(store: QuorumStore, quorum_id: str, actor: str, *, now: int) -> Quorum:
    return store.cancel(
        _identifier(quorum_id, "quorum_id"),
        _identifier(actor, "actor"),
        _timestamp(now, "now"),
    )


class MemoryQuorumStore:
    """Bounded, process-local reference store with serialized transitions.

    Its lock protects threads in this process only. Distributed deployments
    must provide a store with the same atomic vote contract.
    """

    def __init__(self, *, max_quorums: int = 10_000) -> None:
        if (
            isinstance(max_quorums, bool)
            or not isinstance(max_quorums, int)
            or not 1 <= max_quorums <= MAX_SAFE_INTEGER
        ):
            raise QuorumError("max_quorums must be a positive safe integer")
        self._max_quorums = max_quorums
        self._quorums: dict[str, Quorum] = {}
        self._lock = RLock()

    def _existing(self, quorum_id: str) -> Quorum:
        try:
            return self._quorums[quorum_id]
        except KeyError as exc:
            raise QuorumNotFoundError("quorum not found") from exc

    @staticmethod
    def _expire(quorum: Quorum, now: int) -> Quorum:
        if quorum.status == "pending" and now >= quorum.deadline:
            return Quorum(**{**quorum.__dict__, "status": "expired"})
        return quorum

    def create(self, quorum: Quorum) -> Quorum:
        with self._lock:
            if quorum.quorum_id in self._quorums:
                raise QuorumError("quorum_id already exists")
            if len(self._quorums) >= self._max_quorums:
                raise QuorumStoreFullError("quorum store is full")
            self._quorums[quorum.quorum_id] = quorum
            return quorum

    def get(self, quorum_id: str, now: int) -> Quorum:
        with self._lock:
            quorum = self._expire(self._existing(quorum_id), now)
            self._quorums[quorum_id] = quorum
            return quorum

    def vote(self, quorum_id: str, approver: str, approve: bool, now: int) -> Quorum:
        with self._lock:
            quorum = self._expire(self._existing(quorum_id), now)
            self._quorums[quorum_id] = quorum
            if quorum.status != "pending":
                raise QuorumError(f"cannot vote on a {quorum.status} quorum")
            if approver not in quorum.approvers:
                raise QuorumError("approver is not eligible")
            if quorum.separation_of_duties and approver == quorum.initiator:
                raise QuorumError("initiator cannot approve under separation of duties")
            if approver in quorum.approvals:
                raise QuorumError("approver has already voted")
            if not approve:
                quorum = Quorum(**{**quorum.__dict__, "denied_by": approver, "status": "denied"})
            else:
                approvals = (*quorum.approvals, approver)
                quorum = Quorum(
                    **{
                        **quorum.__dict__,
                        "approvals": approvals,
                        "status": "approved" if len(approvals) >= quorum.required else "pending",
                    }
                )
            self._quorums[quorum_id] = quorum
            return quorum

    def cancel(self, quorum_id: str, actor: str, now: int) -> Quorum:
        with self._lock:
            quorum = self._expire(self._existing(quorum_id), now)
            self._quorums[quorum_id] = quorum
            if quorum.status != "pending":
                raise QuorumError(f"cannot cancel a {quorum.status} quorum")
            if actor != quorum.initiator:
                raise QuorumError("only the initiator may cancel")
            quorum = Quorum(**{**quorum.__dict__, "status": "cancelled"})
            self._quorums[quorum_id] = quorum
            return quorum
