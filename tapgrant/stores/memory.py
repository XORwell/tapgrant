"""In-memory store for tests and demos."""

from __future__ import annotations

from tapgrant.models import DeviceSession


class MemoryStore:
    def __init__(self) -> None:
        self._sessions: dict[str, DeviceSession] = {}

    def _key(self, session: DeviceSession) -> str:
        return session.device_hash

    def create(self, session: DeviceSession) -> None:
        self._sessions[self._key(session)] = session

    def get_by_device_hash(self, device_hash: str) -> DeviceSession | None:
        return self._sessions.get(device_hash)

    def get_by_link_hash(self, link_hash: str) -> DeviceSession | None:
        for s in self._sessions.values():
            if s.link_hash == link_hash:
                return s
        return None

    def get_by_seat_hash(self, seat_hash: str) -> DeviceSession | None:
        for s in self._sessions.values():
            if s.seat_hash == seat_hash:
                return s
        return None

    def update(self, session: DeviceSession) -> None:
        self._sessions[self._key(session)] = session

    def delete(self, session: DeviceSession) -> None:
        self._sessions.pop(self._key(session), None)

    def expire_old(self, now: int) -> None:
        for key in [k for k, s in self._sessions.items() if s.until <= now]:
            del self._sessions[key]
