"""SQLite store for tapgrant."""

from __future__ import annotations

import json
import sqlite3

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
CREATE INDEX IF NOT EXISTS idx_tapgrant_link ON tapgrant_sessions(link_hash);
CREATE INDEX IF NOT EXISTS idx_tapgrant_seat ON tapgrant_sessions(seat_hash);
CREATE INDEX IF NOT EXISTS idx_tapgrant_until ON tapgrant_sessions(until);
"""


class SQLiteStore:
    def __init__(self, db: sqlite3.Connection) -> None:
        self.db = db
        self.db.executescript(_SCHEMA)
        self.db.row_factory = sqlite3.Row

    def _row_to_session(self, row: sqlite3.Row) -> DeviceSession:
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
            approved_payload=json.loads(row["approved_payload"]) if row["approved_payload"] else None,
            meta=json.loads(row["meta"]) if row["meta"] else {},
        )

    def create(self, session: DeviceSession) -> None:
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
                json.dumps(session.approved_payload) if session.approved_payload else None,
                json.dumps(session.meta) if session.meta else None,
            ),
        )
        self.db.commit()

    def get_by_device_hash(self, device_hash: str) -> DeviceSession | None:
        row = self.db.execute("SELECT * FROM tapgrant_sessions WHERE device_hash = ?", (device_hash,)).fetchone()
        return self._row_to_session(row) if row else None

    def get_by_link_hash(self, link_hash: str) -> DeviceSession | None:
        row = self.db.execute("SELECT * FROM tapgrant_sessions WHERE link_hash = ?", (link_hash,)).fetchone()
        return self._row_to_session(row) if row else None

    def get_by_seat_hash(self, seat_hash: str) -> DeviceSession | None:
        row = self.db.execute("SELECT * FROM tapgrant_sessions WHERE seat_hash = ?", (seat_hash,)).fetchone()
        return self._row_to_session(row) if row else None

    def update(self, session: DeviceSession) -> None:
        self.db.execute(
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
                json.dumps(session.approved_payload) if session.approved_payload else None,
                json.dumps(session.meta) if session.meta else None,
                session.device_hash,
            ),
        )
        self.db.commit()

    def delete(self, session: DeviceSession) -> None:
        self.db.execute("DELETE FROM tapgrant_sessions WHERE device_hash = ?", (session.device_hash,))
        self.db.commit()

    def expire_old(self, now: int) -> None:
        self.db.execute("DELETE FROM tapgrant_sessions WHERE until <= ?", (now,))
        self.db.commit()
