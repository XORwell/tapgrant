"""Security, concurrency, storage, and HTTP/FastAPI tests for tapgrant."""

from __future__ import annotations

import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from tapgrant import (
    Approved,
    Denied,
    DeviceSession,
    DeviceState,
    Expired,
    InvalidGrant,
    MemoryStore,
    Pending,
    Policy,
    SlowDown,
    SQLiteStore,
    StoreFullError,
    TapGrant,
    core,
    page,
)


class LegacyDeviceStore:
    """Minimal 7-method DeviceStore (like ToepfchenDeviceStore) returning None from update/delete."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._rows: dict[str, DeviceSession] = {}

    def create(self, session: DeviceSession) -> None:
        with self._lock:
            self._rows[session.device_hash] = session

    def get_by_device_hash(self, device_hash: str) -> DeviceSession | None:
        with self._lock:
            s = self._rows.get(device_hash)
            return DeviceSession(**{**s.__dict__, "meta": dict(s.meta)}) if s else None

    def get_by_link_hash(self, link_hash: str) -> DeviceSession | None:
        with self._lock:
            for s in self._rows.values():
                if s.link_hash == link_hash:
                    return DeviceSession(**{**s.__dict__, "meta": dict(s.meta)})
            return None

    def get_by_seat_hash(self, seat_hash: str) -> DeviceSession | None:
        with self._lock:
            for s in self._rows.values():
                if s.seat_hash == seat_hash:
                    return DeviceSession(**{**s.__dict__, "meta": dict(s.meta)})
            return None

    def update(self, session: DeviceSession) -> None:
        with self._lock:
            self._rows[session.device_hash] = DeviceSession(**{**session.__dict__, "meta": dict(session.meta)})

    def delete(self, session: DeviceSession) -> None:
        with self._lock:
            self._rows.pop(session.device_hash, None)

    def expire_old(self, now: int) -> None:
        with self._lock:
            for k in [k for k, s in self._rows.items() if s.until <= now]:
                del self._rows[k]


def _make_store(kind: str, tmp_path):
    if kind == "memory":
        return MemoryStore()
    if kind == "sqlite":
        conn = sqlite3.connect(tmp_path / "tapgrant.db", check_same_thread=False)
        return SQLiteStore(conn)
    if kind == "sqlite_autocommit":
        conn = sqlite3.connect(tmp_path / "tapgrant_ac.db", check_same_thread=False, isolation_level=None)
        return SQLiteStore(conn)
    if kind == "legacy":
        return LegacyDeviceStore()
    raise AssertionError(kind)


@pytest.mark.parametrize("kind", ["memory", "sqlite", "sqlite_autocommit", "legacy"])
def test_concurrent_open_link_single_use_only_one_wins(kind, tmp_path):
    store = _make_store(kind, tmp_path)
    policy = Policy.compare_code()
    _, link_secret, _ = core.start(
        store,
        policy,
        client_id="cli_1",
        scope="read",
        resource="https://example.com/api",
        verification_uri="https://example.com/oauth/connect",
        now=100,
    )

    workers = 16
    barrier = threading.Barrier(workers)

    def attempt():
        barrier.wait()
        return core.open_link(store, policy, link_secret, now=110)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = [f.result() for f in [pool.submit(attempt) for _ in range(workers)]]

    winners = [r for r in results if r is not None]
    assert len(winners) == 1
    assert core.get_seated(store, winners[0], now=110) is not None


@pytest.mark.parametrize("kind", ["memory", "sqlite", "sqlite_autocommit", "legacy"])
def test_concurrent_poll_approved_only_one_wins(kind, tmp_path):
    store = _make_store(kind, tmp_path)
    policy = Policy.compare_code()
    device_code, _, _ = core.start(
        store,
        policy,
        client_id="cli_1",
        scope="read",
        resource="https://example.com/api",
        verification_uri="https://example.com/oauth/connect",
        now=100,
    )
    session = store.get_by_device_hash(core._hash(device_code))
    assert session is not None
    assert core.approve(store, session, payload={"access_token": "tok_secret"}, now=105) is True

    workers = 16
    barrier = threading.Barrier(workers)

    def attempt():
        barrier.wait()
        return core.poll(store, device_code, "cli_1", now=110)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = [f.result() for f in [pool.submit(attempt) for _ in range(workers)]]

    approved = [r for r in results if isinstance(r, Approved)]
    invalid = [r for r in results if isinstance(r, InvalidGrant)]
    assert len(approved) == 1
    assert len(invalid) == workers - 1
    assert approved[0].payload == {"access_token": "tok_secret"}


def test_sqlite_multi_connection_concurrent_open_and_poll(tmp_path):
    """Simulate separate worker connections racing against the same SQLite database file."""
    db_path = tmp_path / "shared.db"
    policy = Policy.compare_code()
    setup_store = SQLiteStore(sqlite3.connect(db_path, check_same_thread=False))
    device_code, link_secret, _ = core.start(
        setup_store,
        policy,
        client_id="cli_1",
        scope="read",
        resource="https://example.com/api",
        verification_uri="https://example.com/oauth/connect",
        now=100,
    )

    workers = 8
    barrier = threading.Barrier(workers)

    def race_open():
        conn = sqlite3.connect(db_path, check_same_thread=False)
        try:
            s = SQLiteStore(conn)
            barrier.wait()
            return core.open_link(s, policy, link_secret, now=110)
        finally:
            conn.close()

    with ThreadPoolExecutor(max_workers=workers) as pool:
        seats = [f.result() for f in [pool.submit(race_open) for _ in range(workers)]]
    assert len([s for s in seats if s is not None]) == 1

    session = setup_store.get_by_device_hash(core._hash(device_code))
    assert session is not None
    assert core.approve(setup_store, session, payload={"tok": "ok"}, now=115) is True

    barrier2 = threading.Barrier(workers)

    def race_poll():
        conn = sqlite3.connect(db_path, check_same_thread=False)
        try:
            s = SQLiteStore(conn)
            barrier2.wait()
            return core.poll(s, device_code, "cli_1", now=120)
        finally:
            conn.close()

    with ThreadPoolExecutor(max_workers=workers) as pool:
        polls = [f.result() for f in [pool.submit(race_poll) for _ in range(workers)]]

    assert len([p for p in polls if isinstance(p, Approved)]) == 1
    assert len([p for p in polls if isinstance(p, InvalidGrant)]) == workers - 1


@pytest.mark.parametrize("kind", ["memory", "sqlite", "legacy"])
def test_concurrent_approve_vs_deny_only_one_wins(kind, tmp_path):
    store = _make_store(kind, tmp_path)
    policy = Policy.compare_code()
    device_code, _, _ = core.start(
        store,
        policy,
        client_id="cli_1",
        scope="read",
        resource="https://example.com/api",
        verification_uri="https://example.com/oauth/connect",
        now=100,
    )
    session = store.get_by_device_hash(core._hash(device_code))
    assert session is not None

    barrier = threading.Barrier(2)

    def do_approve():
        barrier.wait()
        s = store.get_by_device_hash(core._hash(device_code))
        return ("approve", core.approve(store, s, payload={"k": "v"}, now=110))

    def do_deny():
        barrier.wait()
        s = store.get_by_device_hash(core._hash(device_code))
        return ("deny", core.deny(store, s, now=110))

    with ThreadPoolExecutor(max_workers=2) as pool:
        outcomes = [f.result() for f in (pool.submit(do_approve), pool.submit(do_deny))]

    winners = [name for name, ok in outcomes if ok]
    assert len(winners) == 1
    polled = core.poll(store, device_code, "cli_1", now=120)
    if winners[0] == "approve":
        assert isinstance(polled, Approved)
    else:
        assert isinstance(polled, Denied)


@pytest.mark.parametrize("kind", ["memory", "sqlite"])
def test_approve_rejects_expired_and_already_decided(kind, tmp_path):
    store = _make_store(kind, tmp_path)
    policy = Policy.compare_code()
    device_code, link_secret, _ = core.start(
        store,
        policy,
        client_id="cli_1",
        scope="read",
        resource="https://example.com/api",
        verification_uri="https://example.com/oauth/connect",
        now=100,
    )
    session = store.get_by_device_hash(core._hash(device_code))
    assert session is not None

    # Expired session cannot be approved
    assert core.approve(store, session, now=700) is False
    # Still waiting at now=110 -> can be approved once
    assert core.approve(store, session, payload={}, now=110) is True
    # Cannot flip to denied or approve again
    assert core.deny(store, session, now=115) is False
    assert core.approve(store, session, payload={"x": 1}, now=115) is False
    # Unused link secret was burned on approval
    assert core.open_link(store, policy, link_secret, now=115) is None
    # Empty dict payload preserved even in SQLite
    polled = core.poll(store, device_code, "cli_1", now=120)
    assert isinstance(polled, Approved)
    assert polled.payload == {}


def test_poll_concurrent_waiting_enforces_slow_down(tmp_path):
    store = SQLiteStore(sqlite3.connect(tmp_path / "poll.db", check_same_thread=False))
    policy = Policy.compare_code()
    device_code, _, _ = core.start(
        store,
        policy,
        client_id="cli_1",
        scope="read",
        resource="https://example.com/api",
        verification_uri="https://example.com/oauth/connect",
        now=100,
    )

    workers = 6
    barrier = threading.Barrier(workers)

    def attempt():
        barrier.wait()
        return core.poll(store, device_code, "cli_1", now=105)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = [f.result() for f in [pool.submit(attempt) for _ in range(workers)]]

    pending = [r for r in results if isinstance(r, Pending)]
    slow = [r for r in results if isinstance(r, SlowDown)]
    assert len(pending) == 1
    assert len(slow) == workers - 1


def test_memory_store_bounds_and_isolation():
    store = MemoryStore(max_sessions=2)
    policy = Policy.compare_code()
    dc1, _, _ = core.start(store, policy, "c1", "read", "https://ex/api", "https://ex/connect", now=10)
    core.start(store, policy, "c2", "read", "https://ex/api", "https://ex/connect", now=int(time.time()))

    # Detached copy: mutating returned session must not mutate store state
    s1 = store.get_by_device_hash(core._hash(dc1))
    assert s1 is not None
    s1.state = DeviceState.APPROVED
    assert store.get_by_device_hash(core._hash(dc1)).state == DeviceState.WAITING

    # dc1 is already expired relative to wall clock, so creating a 3rd sweeps dc1 and succeeds
    core.start(store, policy, "c3", "read", "https://ex/api", "https://ex/connect", now=int(time.time()))
    assert store.count() == 2

    # Now both sessions are live -> 3rd raises StoreFullError
    with pytest.raises(StoreFullError):
        core.start(store, policy, "c4", "read", "https://ex/api", "https://ex/connect", now=int(time.time()))


def test_policy_validation_and_link_mode_none():
    with pytest.raises(ValueError):
        Policy(link_mode="bogus")
    with pytest.raises(ValueError):
        Policy(code_mode="bogus")
    with pytest.raises(ValueError):
        Policy(expires_in=0)
    with pytest.raises(ValueError):
        Policy(interval=-1)

    store = MemoryStore()
    policy = Policy.type_in_code()
    _dc, link_secret, response = core.start(
        store, policy, "c1", "read", "https://ex/api", "https://ex/connect", now=10
    )
    assert link_secret == ""
    assert "verification_uri_complete" not in response
    assert core.open_link(store, policy, "tgv_anything", now=20) is None


def test_repr_redacts_approved_payload():
    session = DeviceSession(
        device_hash="h",
        link_hash=None,
        user_code="BCD-FGH",
        client_id="c1",
        scope="read",
        resource="https://ex/api",
        approved_payload={"access_token": "super_secret_token_123"},
    )
    approved = Approved(session=session, payload={"access_token": "super_secret_token_123"})
    assert "super_secret_token_123" not in repr(session)
    assert "super_secret_token_123" not in repr(approved)


def test_fastapi_router_full_flow_and_security_headers(tmp_path):
    store = SQLiteStore(sqlite3.connect(tmp_path / "app.db", check_same_thread=False))
    approved_calls = 0

    def on_approved(session: DeviceSession):
        nonlocal approved_calls
        approved_calls += 1
        return {"access_token": f"tok_{approved_calls}"}

    tg = TapGrant(
        store=store,
        policy=Policy.compare_code(),
        verification_uri="https://testserver/oauth/connect",
        on_approved=on_approved,
        get_person=lambda _headers: ("person_1", {"name": "Sam"}),
    )
    app = FastAPI()
    app.include_router(tg.router, prefix="/oauth")

    client = TestClient(app, base_url="https://testserver")

    # 1. Device starts session
    r = client.post(
        "/oauth/device",
        data={"client_id": "cli_1", "scope": "read", "resource": "https://testserver/api"},
    )
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"
    data = r.json()
    device_code = data["device_code"]
    link_url = data["verification_uri_complete"]

    # 2. Browser opens link -> 303 + HttpOnly Secure SameSite=Lax seat cookie
    r = client.get(link_url, follow_redirects=False)
    assert r.status_code == 303
    assert r.headers["referrer-policy"] == "no-referrer"
    assert r.headers["cache-control"] == "no-store"

    # Re-opening single-use link fails with 410
    r_again = client.get(link_url, follow_redirects=False)
    assert r_again.status_code == 410

    # 3. Browser loads approval page (FastAPI sends lowercase "cookie" header!)
    r = client.get("/oauth/connect")
    assert r.status_code == 200
    assert data["user_code"] in r.text
    assert r.headers["x-frame-options"] == "DENY"
    assert "frame-ancestors 'none'" in r.headers["content-security-policy"]
    assert r.headers["cache-control"] == "no-store"

    # 4. Browser approves
    r = client.post("/oauth/connect", data={"choice": "yes"})
    assert r.status_code == 200
    assert approved_calls == 1

    # 5. Device polls and receives token once; replay returns invalid_grant
    r = client.post("/oauth/token", data={"device_code": device_code, "client_id": "cli_1"})
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"
    assert r.json()["access_token"] == "tok_1"
    assert r.json()["person_id"] == "person_1"

    r_replay = client.post("/oauth/token", data={"device_code": device_code, "client_id": "cli_1"})
    assert r_replay.status_code == 400
    assert r_replay.json()["error"] == "invalid_grant"


def test_http_type_in_dash_normalization_and_brute_force_lockout():
    store = MemoryStore()
    policy = Policy(link_mode="single_use", code_mode="type_in", bind_browser=True)
    tg = TapGrant(
        store=store,
        policy=policy,
        verification_uri="https://example.com/oauth/connect",
        on_approved=lambda _s: {"ok": True},
        get_person=lambda _h: ("p1", {"name": "Sam"}),
        max_code_attempts=3,
    )

    # Verify page renders <input name="user_code"> inside <form>
    dc1, link1, resp1 = core.start(store, policy, "cli_1", "read", "https://ex/api", "https://example.com/oauth/connect")
    seat1 = core.open_link(store, policy, link1)
    assert seat1 is not None
    session1 = core.get_seated(store, seat1)
    assert session1 is not None
    rendered = page.default_page(session1, "p1", {"name": "Sam"}, code_mode="type_in")
    form_start = rendered.index("<form")
    form_end = rendered.index("</form>")
    assert 'name="user_code"' in rendered[form_start:form_end]

    # Submitting with dash (matching placeholder XXX-XXX) succeeds!
    r_ok = tg.serve(
        "POST",
        "/oauth/connect",
        {},
        {"cookie": f"tapgrant_seat={seat1}"},
        {"choice": ["yes"], "user_code": [resp1["user_code"].lower()]},
    )
    assert r_ok.status == 200
    assert isinstance(core.poll(store, dc1, "cli_1"), Approved)

    # 3 wrong attempts lock out and deny the session
    dc2, link2, _ = core.start(store, policy, "cli_1", "read", "https://ex/api", "https://example.com/oauth/connect")
    seat2 = core.open_link(store, policy, link2)
    assert seat2 is not None
    for expected_status in (400, 400, 429):
        r_bad = tg.serve(
            "POST",
            "/oauth/connect",
            {},
            {"Cookie": f"tapgrant_seat={seat2}"},
            {"choice": ["yes"], "user_code": ["ZZZ-ZZZ"]},
        )
        assert r_bad.status == expected_status

    assert isinstance(core.poll(store, dc2, "cli_1"), Denied)


def test_http_type_in_unlinked_end_to_end():
    store = MemoryStore()
    policy = Policy.type_in_code()
    tg = TapGrant(
        store=store,
        policy=policy,
        verification_uri="https://example.com/oauth/connect",
        on_approved=lambda _s: {"token": "ok"},
        get_person=lambda _h: ("p1", {"name": "Sam"}),
        max_code_attempts=2,
    )
    dc, _, resp = core.start(store, policy, "cli_1", "read", "https://ex/api", "https://example.com/oauth/connect")
    r_get = tg.serve("GET", "/oauth/connect", {}, {})
    assert r_get.status == 200
    assert 'name="user_code"' in str(r_get.body)

    r_post = tg.serve("POST", "/oauth/connect", {}, {}, {"choice": ["yes"], "user_code": [resp["user_code"]]})
    assert r_post.status == 200
    polled = core.poll(store, dc, "cli_1")
    assert isinstance(polled, Approved)
    assert polled.payload == {"person_id": "p1", "token": "ok"}


def test_http_concurrent_connect_post_calls_on_approved_once():
    store = MemoryStore()
    policy = Policy.compare_code()
    calls = 0
    calls_lock = threading.Lock()

    def slow_on_approved(_session: DeviceSession):
        nonlocal calls
        time.sleep(0.02)
        with calls_lock:
            calls += 1
        return {"n": calls}

    tg = TapGrant(
        store=store,
        policy=policy,
        verification_uri="https://example.com/oauth/connect",
        on_approved=slow_on_approved,
        get_person=lambda _h: ("p1", {"name": "Sam"}),
    )
    _, link, _ = core.start(store, policy, "cli_1", "read", "https://ex/api", "https://example.com/oauth/connect")
    seat = core.open_link(store, policy, link)
    assert seat is not None

    workers = 6
    barrier = threading.Barrier(workers)

    def submit():
        barrier.wait()
        return tg.serve("POST", "/oauth/connect", {}, {"Cookie": f"tapgrant_seat={seat}"}, {"choice": ["yes"]})

    with ThreadPoolExecutor(max_workers=workers) as pool:
        responses = [f.result() for f in [pool.submit(submit) for _ in range(workers)]]

    assert calls == 1
    assert [r.status for r in responses].count(200) == 1
    assert [r.status for r in responses].count(409) == workers - 1


def test_http_store_full_and_malformed_utf8():
    store = MemoryStore(max_sessions=1)
    tg = TapGrant(
        store=store,
        policy=Policy.link_only(),
        verification_uri="https://example.com/oauth/connect",
        on_approved=lambda _s: {},
        get_person=lambda _h: ("p1", {}),
    )
    r_bad = tg.serve("POST", "/oauth/device", {}, {}, b"\xff\xfe")
    assert r_bad.status == 400

    r1 = tg.serve("POST", "/oauth/device", {}, {}, {"client_id": ["c1"], "resource": ["https://ex/api"]})
    assert r1.status == 200
    r2 = tg.serve("POST", "/oauth/device", {}, {}, {"client_id": ["c2"], "resource": ["https://ex/api"]})
    assert r2.status == 429
    assert r2.body["error"] == "slow_down"


def test_poll_expired_once_only():
    store = MemoryStore()
    policy = Policy.link_only()
    dc, _, _ = core.start(store, policy, "c1", "read", "https://ex/api", "https://ex/connect", now=10)
    workers = 8
    barrier = threading.Barrier(workers)

    def attempt():
        barrier.wait()
        return core.poll(store, dc, "c1", now=1000)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = [f.result() for f in [pool.submit(attempt) for _ in range(workers)]]

    assert len([r for r in results if isinstance(r, Expired)]) == 1
    assert len([r for r in results if isinstance(r, InvalidGrant)]) == workers - 1
