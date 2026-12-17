"""SQLite store for tapgrant."""

from __future__ import annotations

import json
import sqlite3
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from tapgrant.core import normalize_user_code
from tapgrant.models import DeviceSession, DeviceState

_SCHEMA = """
CREATE TABLE IF NOT EXISTS tapgrant_sessions (
    device_hash TEXT PRIMARY KEY,
    link_hash TEXT,
    seat_hash TEXT,
    user_code TEXT NOT NULL,
    client_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    resource TEXT NOT NULL,
    state TEXT NOT NULL,
    until INTEGER NOT NULL,
    interval INTEGER NOT NULL,
    slower_interval_step INTEGER NOT NULL,
    polled_at INTEGER,
    answered_at INTEGER,
    approved_payload TEXT,
    meta TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tapgrant_link ON tapgrant_sessions(link_hash) WHERE link_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_tapgrant_seat ON tapgrant_sessions(seat_hash) WHERE seat_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tapgrant_until ON tapgrant_sessions(until);
CREATE INDEX IF NOT EXISTS idx_tapgrant_user_code ON tapgrant_sessions(user_code) WHERE user_code != '';
"""


def _loads_dict(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


class SQLiteStore:
    def __init__(self, db: sqlite3.Connection, busy_timeout_ms: int = 5000) -> None:
        self.db = db
        self._lock = threading.RLock()
        self._tx_depth = 0
        with self._lock:
            self.db.row_factory = sqlite3.Row
            self.db.execute(f"PRAGMA busy_timeout = {int(busy_timeout_ms)}")
            try:
                self.db.execute("PRAGMA journal_mode = WAL")
            except sqlite3.OperationalError:
                pass
            self.db.executescript(_SCHEMA)

    @contextmanager
    def transaction(self) -> Iterator[None]:
        """Run a read-modify-write block inside an atomic BEGIN IMMEDIATE transaction."""
        with self._lock:
            outermost = self._tx_depth == 0
            if outermost and not self.db.in_transaction:
                self.db.execute("BEGIN IMMEDIATE")
                started = True
            else:
                started = False
            self._tx_depth += 1
            try:
                yield
            except BaseException:
                self._tx_depth -= 1
                if started and self.db.in_transaction:
                    self.db.execute("ROLLBACK")
                raise
            else:
                self._tx_depth -= 1
                if started and self.db.in_transaction:
                    self.db.execute("COMMIT")

    def _row_to_session(self, row: sqlite3.Row) -> DeviceSession:
        raw_payload = row["approved_payload"]
        return DeviceSession(
            device_hash=row["device_hash"],
            link_hash=row["link_hash"],
            seat_hash=row["seat_hash"],
            user_code=row["user_code"],
            client_id=row["client_id"],
            scope=row["scope"],
            resource=row["resource"],
            state=DeviceState(row["state"]),
            until=row["until"],
            interval=row["interval"],
            slower_interval_step=row["slower_interval_step"],
            polled_at=row["polled_at"],
            answered_at=row["answered_at"],
            approved_payload=json.loads(raw_payload) if raw_payload is not None else None,
            meta=_loads_dict(row["meta"]),
        )

    def create(self, session: DeviceSession) -> None:
        with self.transaction():
            self.db.execute(
                """
                INSERT INTO tapgrant_sessions(
                    device_hash, link_hash, seat_hash, user_code, client_id, scope, resource,
                    state, until, interval, slower_interval_step, polled_at, answered_at,
                    approved_payload, meta
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    session.device_hash,
                    session.link_hash,
                    session.seat_hash,
                    session.user_code,
                    session.client_id,
                    session.scope,
                    session.resource,
                    session.state.value,
                    session.until,
                    session.interval,
                    session.slower_interval_step,
                    session.polled_at,
                    session.answered_at,
                    json.dumps(session.approved_payload) if session.approved_payload is not None else None,
                    json.dumps(session.meta) if session.meta else None,
                ),
            )

    def get_by_device_hash(self, device_hash: str) -> DeviceSession | None:
        with self._lock:
            row = self.db.execute("SELECT * FROM tapgrant_sessions WHERE device_hash = ?", (device_hash,)).fetchone()
            return self._row_to_session(row) if row else None

    def get_by_link_hash(self, link_hash: str) -> DeviceSession | None:
        with self._lock:
            row = self.db.execute("SELECT * FROM tapgrant_sessions WHERE link_hash = ?", (link_hash,)).fetchone()
            return self._row_to_session(row) if row else None

    def get_by_seat_hash(self, seat_hash: str) -> DeviceSession | None:
        with self._lock:
            row = self.db.execute("SELECT * FROM tapgrant_sessions WHERE seat_hash = ?", (seat_hash,)).fetchone()
            return self._row_to_session(row) if row else None

    def get_by_user_code(self, user_code: str) -> DeviceSession | None:
        norm = normalize_user_code(user_code)
        if not norm:
            return None
        formatted = f"{norm[:3]}-{norm[3:]}" if len(norm) == 6 else norm
        with self._lock:
            row = self.db.execute(
                "SELECT * FROM tapgrant_sessions WHERE user_code = ? OR user_code = ?",
                (formatted, norm),
            ).fetchone()
            return self._row_to_session(row) if row else None

    def consume_link(self, link_hash: str, seat_hash: str, now: int, single_use: bool) -> bool:
        with self.transaction():
            cur = self.db.execute(
                """
                UPDATE tapgrant_sessions
                SET seat_hash = ?, link_hash = CASE WHEN ? THEN NULL ELSE link_hash END
                WHERE link_hash = ? AND state = ? AND until > ?
                """,
                (seat_hash, 1 if single_use else 0, link_hash, DeviceState.WAITING.value, now),
            )
            return cur.rowcount == 1

    def decide(
        self,
        device_hash: str,
        state: DeviceState,
        now: int,
        payload: dict[str, Any] | None = None,
    ) -> bool:
        with self.transaction():
            cur = self.db.execute(
                """
                UPDATE tapgrant_sessions
                SET state = ?, answered_at = ?, seat_hash = NULL, link_hash = NULL, approved_payload = ?
                WHERE device_hash = ? AND state = ? AND until > ?
                """,
                (
                    state.value,
                    now,
                    json.dumps(payload) if payload is not None else None,
                    device_hash,
                    DeviceState.WAITING.value,
                    now,
                ),
            )
            return cur.rowcount == 1

    def update(self, session: DeviceSession) -> bool:
        with self.transaction():
            cur = self.db.execute(
                """
                UPDATE tapgrant_sessions SET
                    link_hash = ?, seat_hash = ?, state = ?, until = ?, interval = ?,
                    slower_interval_step = ?, polled_at = ?, answered_at = ?,
                    approved_payload = ?, meta = ?
                WHERE device_hash = ?
                """,
                (
                    session.link_hash,
                    session.seat_hash,
                    session.state.value,
                    session.until,
                    session.interval,
                    session.slower_interval_step,
                    session.polled_at,
                    session.answered_at,
                    json.dumps(session.approved_payload) if session.approved_payload is not None else None,
                    json.dumps(session.meta) if session.meta else None,
                    session.device_hash,
                ),
            )
            return cur.rowcount == 1

    def delete(self, session: DeviceSession) -> bool:
        with self.transaction():
            cur = self.db.execute("DELETE FROM tapgrant_sessions WHERE device_hash = ?", (session.device_hash,))
            return cur.rowcount == 1

    def expire_old(self, now: int) -> None:
        self.expire_old_with_sessions(now)

    def expire_old_with_sessions(self, now: int) -> list[DeviceSession]:
        with self.transaction():
            rows = self.db.execute(
                "SELECT * FROM tapgrant_sessions WHERE until <= ?",
                (now,),
            ).fetchall()
            expired = [self._row_to_session(row) for row in rows]
            self.db.execute("DELETE FROM tapgrant_sessions WHERE until <= ?", (now,))
            return expired

    def count(self) -> int:
        with self._lock:
            row = self.db.execute("SELECT count(*) FROM tapgrant_sessions").fetchone()
            return int(row[0]) if row else 0
