"""Data models for tapgrant."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from enum import Enum
from typing import Any

from ._spec import (
    CODE_MODES,
    DEFAULT_DEVICE_CODE_PREFIX,
    DEFAULT_EXPIRES_IN,
    DEFAULT_INTERVAL,
    DEFAULT_LINK_SECRET_PREFIX,
    DEFAULT_SEAT_PREFIX,
    DEFAULT_SLOWER_INTERVAL_STEP,
    LINK_MODES,
    POLICIES,
    REV_LABELS,
    REV_RANKS,
    GrantPurpose,
    RevRank,
)
from .ask import AskSpec


class DeviceState(str, Enum):
    WAITING = "waiting"
    DENIED = "denied"
    APPROVED = "approved"


@dataclass
class Effect:
    """A human-readable consequence shown on the approval page.

    `rev` states how easily the action can be undone:
    - R: read-only / trivially reversible
    - C: reversible / compensable write
    - I: irreversible (disclosures, sends, payments) — prefer a fresh step-up grant
    """

    id: str
    title: str
    description: str = ""
    rev: RevRank = "R"

    def to_dict(self) -> dict[str, str]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Effect:
        rev = data.get("rev", "R")
        if rev not in REV_RANKS:
            rev = "R"
        return cls(
            id=str(data.get("id", "")),
            title=str(data.get("title", "")),
            description=str(data.get("description", "")),
            rev=rev,  # type: ignore[arg-type]
        )


@dataclass
class Policy:
    """Security policy for a device flow."""

    link_mode: str = "single_use"  # "single_use" | "multi_use" | "none"
    code_mode: str = "compare_only"  # "none" | "compare_only" | "type_in"
    bind_browser: bool = True
    expires_in: int = DEFAULT_EXPIRES_IN
    interval: int = DEFAULT_INTERVAL
    slower_interval_step: int = DEFAULT_SLOWER_INTERVAL_STEP
    device_code_prefix: str = DEFAULT_DEVICE_CODE_PREFIX
    link_secret_prefix: str = DEFAULT_LINK_SECRET_PREFIX
    seat_prefix: str = DEFAULT_SEAT_PREFIX

    def __post_init__(self) -> None:
        if self.link_mode not in LINK_MODES:
            raise ValueError(f"invalid link_mode: {self.link_mode!r}")
        if self.code_mode not in CODE_MODES:
            raise ValueError(f"invalid code_mode: {self.code_mode!r}")
        if self.expires_in <= 0:
            raise ValueError("expires_in must be positive")
        if self.interval < 0:
            raise ValueError("interval must be non-negative")
        if self.slower_interval_step < 0:
            raise ValueError("slower_interval_step must be non-negative")

    @classmethod
    def from_name(cls, name: str) -> Policy:
        """Build a Policy from a named preset in spec/protocol.json."""
        if name not in POLICIES:
            valid = ", ".join(sorted(POLICIES))
            raise ValueError(f"unknown policy preset {name!r}; expected one of: {valid}")
        return cls(**POLICIES[name])

    @classmethod
    def default(cls) -> Policy:
        """Default TapGrant policy (compare_code)."""
        return cls(**POLICIES["default"])

    @classmethod
    def link_only(cls) -> Policy:
        """TapGrant link-only policy: one-time magic link, no user code."""
        return cls(**POLICIES["link_only"])

    @classmethod
    def compare_code(cls) -> Policy:
        """Show the user code on both device and browser for visual comparison."""
        return cls(**POLICIES["compare_code"])

    @classmethod
    def type_in_code(cls) -> Policy:
        """Classic RFC 8628: the user types the code into the browser."""
        return cls(**POLICIES["type_in_code"])

    @classmethod
    def step_up(cls) -> Policy:
        """Short-lived single-use link for one irreversible (I-rank) action."""
        return cls(**POLICIES["step_up"])

    @classmethod
    def single_use_link(cls) -> Policy:
        return cls.compare_code()

    @classmethod
    def standard_rfc8628(cls) -> Policy:
        return cls.type_in_code()


@dataclass
class DeviceSession:
    """A device authorization session. Secrets are never stored here in plain text."""

    device_hash: str
    link_hash: str | None
    user_code: str
    client_id: str
    scope: str
    resource: str
    state: DeviceState = DeviceState.WAITING
    seat_hash: str | None = None
    until: int = 0
    interval: int = 5
    slower_interval_step: int = 5
    polled_at: int | None = None
    answered_at: int | None = None
    approved_payload: dict[str, Any] | None = field(default=None, repr=False)
    meta: dict[str, Any] = field(default_factory=dict)

    @property
    def purpose(self) -> GrantPurpose:
        value = self.meta.get("purpose", "connect")
        return "step_up" if value == "step_up" else "connect"

    @property
    def summary(self) -> str | None:
        said = self.meta.get("summary")
        return str(said) if said else None

    @property
    def ask(self) -> AskSpec | None:
        raw = self.meta.get("ask")
        return AskSpec.from_dict(raw) if isinstance(raw, dict) else None

    @property
    def effects(self) -> list[Effect]:
        raw = self.meta.get("effects") or []
        if not isinstance(raw, list):
            return []
        return [Effect.from_dict(item) for item in raw if isinstance(item, dict)]


@dataclass
class Approved:
    session: DeviceSession
    payload: dict[str, Any] | None = field(default=None, repr=False)


@dataclass
class Pending:
    pass


@dataclass
class SlowDown:
    interval: int


@dataclass
class Denied:
    pass


@dataclass
class Expired:
    pass


@dataclass
class InvalidGrant:
    pass


@dataclass
class ActionMismatch:
    """The approval was bound to a different action than the one presented.

    The approval IS consumed (fail closed): a materially changed action always
    requires a fresh human approval. Never execute when this is returned.
    """

    expected_digest: str
    actual_digest: str | None


PollResult = Approved | Pending | SlowDown | Denied | Expired | InvalidGrant | ActionMismatch

__all__ = [
    "REV_LABELS",
    "ActionMismatch",
    "Approved",
    "Denied",
    "DeviceSession",
    "DeviceState",
    "Effect",
    "Expired",
    "GrantPurpose",
    "InvalidGrant",
    "Pending",
    "Policy",
    "PollResult",
    "RevRank",
    "SlowDown",
]
