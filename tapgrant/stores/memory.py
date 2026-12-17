"""Thread-safe, bounded in-memory store for tests and demos."""

from __future__ import annotations

import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import replace
from typing import Any

from tapgrant.core import normalize_user_code
from tapgrant.models import DeviceSession, DeviceState
from tapgrant.store import StoreFullError


def _clone(session: DeviceSession) -> DeviceSession:
    return replace(
        session,
        approved_payload=dict(session.approved_payload) if session.approved_payload is not None else None,
        meta=dict(session.meta),
    )


class MemoryStore:
    def __init__(self, max_sessions: int | None = 10_000) -> None:
        if max_sessions is not None and max_sessions <= 0:
            raise ValueError("max_sessions must be positive or None")
        self.max_sessions = max_sessions
        self._lock = threading.RLock()
        self._sessions: dict[str, DeviceSession] = {}
        self._by_link: dict[str, str] = {}
        self._by_seat: dict[str, str] = {}
        self._by_user_code: dict[str, str] = {}

    def _index(self, session: DeviceSession) -> None:
        key = session.device_hash
        if session.link_hash is not None:
            self._by_link[session.link_hash] = key
        if session.seat_hash is not None:
            self._by_seat[session.seat_hash] = key
        if session.user_code:
            self._by_user_code[normalize_user_code(session.user_code)] = key

    def _deindex(self, session: DeviceSession) -> None:
        key = session.device_hash
        if session.link_hash is not None and self._by_link.get(session.link_hash) == key:
            del self._by_link[session.link_hash]
        if session.seat_hash is not None and self._by_seat.get(session.seat_hash) == key:
            del self._by_seat[session.seat_hash]
        if session.user_code:
            norm = normalize_user_code(session.user_code)
            if self._by_user_code.get(norm) == key:
                del self._by_user_code[norm]

    @contextmanager
    def transaction(self) -> Iterator[None]:
        with self._lock:
            yield

    def create(self, session: DeviceSession) -> None:
        with self._lock:
            if (
                self.max_sessions is not None
                and session.device_hash not in self._sessions
                and len(self._sessions) >= self.max_sessions
            ):
                self.expire_old(int(time.time()))
                if len(self._sessions) >= self.max_sessions:
                    raise StoreFullError(f"MemoryStore capacity exceeded ({self.max_sessions})")
            existing = self._sessions.get(session.device_hash)
            if existing is not None:
                self._deindex(existing)
            stored = _clone(session)
            self._sessions[stored.device_hash] = stored
            self._index(stored)

    def get_by_device_hash(self, device_hash: str) -> DeviceSession | None:
        with self._lock:
            session = self._sessions.get(device_hash)
            return _clone(session) if session is not None else None

    def get_by_link_hash(self, link_hash: str) -> DeviceSession | None:
        with self._lock:
            device_hash = self._by_link.get(link_hash)
            if device_hash is None:
                return None
            session = self._sessions.get(device_hash)
            return _clone(session) if session is not None else None

    def get_by_seat_hash(self, seat_hash: str) -> DeviceSession | None:
        with self._lock:
            device_hash = self._by_seat.get(seat_hash)
            if device_hash is None:
                return None
            session = self._sessions.get(device_hash)
            return _clone(session) if session is not None else None

    def get_by_user_code(self, user_code: str) -> DeviceSession | None:
        norm = normalize_user_code(user_code)
        if not norm:
            return None
        with self._lock:
            device_hash = self._by_user_code.get(norm)
            if device_hash is None:
                return None
            session = self._sessions.get(device_hash)
            return _clone(session) if session is not None else None

    def consume_link(self, link_hash: str, seat_hash: str, now: int, single_use: bool) -> bool:
        with self._lock:
            device_hash = self._by_link.get(link_hash)
            if device_hash is None:
                return False
            session = self._sessions.get(device_hash)
            if session is None or session.state != DeviceState.WAITING or session.until <= now:
                return False
            self._deindex(session)
            session.seat_hash = seat_hash
            if single_use:
                session.link_hash = None
            self._index(session)
            return True

    def decide(
        self,
        device_hash: str,
        state: DeviceState,
        now: int,
        payload: dict[str, Any] | None = None,
    ) -> bool:
        with self._lock:
            session = self._sessions.get(device_hash)
            if session is None or session.state != DeviceState.WAITING or session.until <= now:
                return False
            self._deindex(session)
            session.state = state
            session.answered_at = now
            session.seat_hash = None
            session.link_hash = None
            session.approved_payload = dict(payload) if payload is not None else None
            self._index(session)
            return True

    def update(self, session: DeviceSession) -> bool:
        with self._lock:
            existing = self._sessions.get(session.device_hash)
            if existing is None:
                return False
            self._deindex(existing)
            stored = _clone(session)
            self._sessions[stored.device_hash] = stored
            self._index(stored)
            return True

    def delete(self, session: DeviceSession) -> bool:
        with self._lock:
            existing = self._sessions.pop(session.device_hash, None)
            if existing is None:
                return False
            self._deindex(existing)
            return True

    def expire_old(self, now: int) -> None:
        self.expire_old_with_sessions(now)

    def expire_old_with_sessions(self, now: int) -> list[DeviceSession]:
        with self._lock:
            expired = [s for s in self._sessions.values() if s.until <= now]
            for session in expired:
                self._sessions.pop(session.device_hash, None)
                self._deindex(session)
            return [_clone(session) for session in expired]

    def count(self) -> int:
        with self._lock:
            return len(self._sessions)
