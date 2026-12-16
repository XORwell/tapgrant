"""Abstract store protocol for tapgrant."""

from __future__ import annotations

from typing import Protocol

from .models import DeviceSession


class DeviceStore(Protocol):
    """Storage backend for device authorization sessions."""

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

    def update(self, session: DeviceSession) -> None:
        """Update an existing session."""
        ...

    def delete(self, session: DeviceSession) -> None:
        """Remove a session."""
        ...

    def expire_old(self, now: int) -> None:
        """Remove sessions whose until <= now."""
        ...
