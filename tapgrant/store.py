"""Abstract store protocol for tapgrant."""

from __future__ import annotations

from contextlib import AbstractContextManager
from typing import Any, Protocol

from .models import DeviceSession, DeviceState


class StoreFullError(RuntimeError):
    """Raised by a bounded store when it cannot accept more active sessions."""


class DeviceStore(Protocol):
    """Storage backend for device authorization sessions.

    Implementations may return ``bool`` from ``update`` and ``delete`` to
    indicate whether a row was actually modified/deleted, or ``None`` for
    legacy compatibility. Stores that also implement optional atomic methods
    (see ``AtomicDeviceStore``) get full multi-process race protection.
    """

    def create(self, session: DeviceSession) -> None:
        """Persist a new session."""
        ...

    def get_by_device_hash(self, device_hash: str) -> DeviceSession | None:
        """Fetch a session by the hash of its device_code."""
        ...

    def get_by_link_hash(self, link_hash: str) -> DeviceSession | None:
        """Fetch a session by the hash of its link secret."""
        ...

    def get_by_seat_hash(self, seat_hash: str) -> DeviceSession | None:
        """Fetch a session by the hash of its browser seat."""
        ...

    def update(self, session: DeviceSession) -> bool | None:
        """Update an existing session. May return whether a row was updated."""
        ...

    def delete(self, session: DeviceSession) -> bool | None:
        """Remove a session. May return whether a row was deleted."""
        ...

    def expire_old(self, now: int) -> None:
        """Remove sessions whose until <= now."""
        ...


class AtomicDeviceStore(DeviceStore, Protocol):
    """Optional atomic extensions supported by ``MemoryStore`` and ``SQLiteStore``."""

    def transaction(self) -> AbstractContextManager[None]:
        """Serialize a read-modify-write sequence atomically."""
        ...

    def consume_link(self, link_hash: str, seat_hash: str, now: int, single_use: bool) -> bool:
        """Atomically bind a waiting, unexpired link to ``seat_hash``."""
        ...

    def decide(
        self,
        device_hash: str,
        state: DeviceState,
        now: int,
        payload: dict[str, Any] | None = None,
    ) -> bool:
        """Atomically transition a waiting, unexpired session to APPROVED or DENIED."""
        ...
