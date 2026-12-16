"""Data models for tapgrant."""

from __future__ import annotations

import secrets
from dataclasses import dataclass, field
from enum import Enum
from typing import Any


class DeviceState(str, Enum):
    WAITING = "waiting"
    DENIED = "denied"
    APPROVED = "approved"


@dataclass
class Policy:
    """Security policy for a device flow."""

    link_mode: str = "single_use"  # "single_use" | "multi_use" | "none"
    code_mode: str = "compare_only"  # "none" | "compare_only" | "type_in"
    bind_browser: bool = True
    expires_in: int = 600
    interval: int = 5
    slower_interval_step: int = 5
    device_code_prefix: str = "tgd_"
    link_secret_prefix: str = "tgv_"
    seat_prefix: str = "tgs_"

    @classmethod
    def link_only(cls) -> "Policy":
        """TapGrant default: one-time magic link, no user code."""
        return cls(link_mode="single_use", code_mode="none", bind_browser=True)

    @classmethod
    def compare_code(cls) -> "Policy":
        """Show the user code on both device and browser for visual comparison."""
        return cls(link_mode="single_use", code_mode="compare_only", bind_browser=True)

    @classmethod
    def type_in_code(cls) -> "Policy":
        """Classic RFC 8628: the user types the code into the browser."""
        return cls(link_mode="none", code_mode="type_in", bind_browser=False)

    @classmethod
    def single_use_link(cls) -> "Policy":
        return cls.compare_code()

    @classmethod
    def standard_rfc8628(cls) -> "Policy":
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
    approved_payload: dict[str, Any] | None = None
    meta: dict[str, Any] = field(default_factory=dict)



@dataclass
class Approved:
    session: DeviceSession
    payload: dict[str, Any] | None = None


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


PollResult = Approved | Pending | SlowDown | Denied | Expired | InvalidGrant
