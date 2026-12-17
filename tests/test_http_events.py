"""HTTP adapter audit-event lifecycle tests."""

import json
import sqlite3

import pytest

from tapgrant import MemoryStore, Policy, SQLiteStore, TapGrant, core
from tapgrant.models import DeviceState


def _client(store, event_sink=None):
    return TapGrant(
        store=store,
        policy=Policy.compare_code(),
        verification_uri="https://example.test/oauth/connect",
        on_approved=lambda _session: {"access_token": "access-secret"},
        get_person=lambda _headers: ("person-1", {"name": "Alice"}),
        event_sink=event_sink,
    )


def _start(tapgrant):
    response = tapgrant.serve(
        "POST",
        "/oauth/device",
        {},
        {},
        {"client_id": ["client-1"], "scope": ["read"], "resource": ["https://api.test"]},
    )
    assert response.status == 200
    return response.body


def _seat(tapgrant, started):
    link = started["verification_uri_complete"].split("?c=", 1)[1]
    opened = tapgrant.serve("GET", "/oauth/connect", {"c": [link]}, {})
    assert opened.status == 303
    return opened.headers["Set-Cookie"].split(";", 1)[0]


def _choose(tapgrant, started, choice):
    seat_cookie = _seat(tapgrant, started)
    page = tapgrant.serve(
        "GET", "/oauth/connect", {}, {"Cookie": seat_cookie, "X-Person": "person-1"}
    )
    assert page.status == 200
    decision = tapgrant.serve(
        "POST",
        "/oauth/connect",
        {},
        {"Cookie": seat_cookie, "X-Person": "person-1"},
        {"choice": [choice]},
    )
    assert decision.status == 200
    return seat_cookie


def _poll(tapgrant, started):
    return tapgrant.serve(
        "POST",
        "/oauth/token",
        {},
        {},
        {"device_code": [started["device_code"]], "client_id": ["client-1"]},
    )


def test_http_lifecycle_events_are_ordered_correlated_and_secret_free():
    store = MemoryStore()
    events = []
    tapgrant = _client(store, events.append)

    started = _start(tapgrant)
    session = store.get_by_device_hash(core._hash(started["device_code"]))
    assert session is not None
    correlation_id = session.meta["correlation_id"]
    assert len(correlation_id) == 36

    seat_cookie = _choose(tapgrant, started, "yes")
    consumed = _poll(tapgrant, started)
    assert consumed.status == 200
    assert [event.event_type for event in events] == [
        "session_created",
        "approval_requested",
        "approval_viewed",
        "approval_granted",
        "authorization_consumed",
    ]
    assert all(event.correlation_id == correlation_id for event in events)
    assert events[-1].attributes == {"result": "consumed"}
    encoded_events = json.dumps([event.to_dict() for event in events])
    link_secret = started["verification_uri_complete"].split("?c=", 1)[1]
    for secret in (
        started["device_code"],
        started["user_code"],
        link_secret,
        seat_cookie,
        "access-secret",
        "Alice",
    ):
        assert secret not in encoded_events
    assert all(set(event.attributes) <= {"purpose", "action_digest", "result"} for event in events)


def test_denial_and_expiry_report_rejected_consumption():
    store = MemoryStore()
    events = []
    tapgrant = _client(store, events.append)
    started = _start(tapgrant)
    _choose(tapgrant, started, "no")
    denied = _poll(tapgrant, started)
    assert denied.status == 400
    assert events[-2].event_type == "approval_denied"
    assert events[-1].event_type == "authorization_consumed"
    assert events[-1].attributes == {"result": "rejected"}

    expired_store = MemoryStore()
    expired_events = []
    expired_tapgrant = _client(expired_store, expired_events.append)
    expired = _start(expired_tapgrant)
    session = expired_store.get_by_device_hash(core._hash(expired["device_code"]))
    assert session is not None
    session.until = 0
    expired_store.update(session)
    result = _poll(expired_tapgrant, expired)
    assert result.status == 400
    assert [event.event_type for event in expired_events[-2:]] == [
        "approval_expired",
        "authorization_consumed",
    ]
    assert expired_events[-1].attributes == {"result": "rejected"}


def test_events_are_opt_in_and_sink_failure_propagates_after_state_change():
    store = MemoryStore()
    tapgrant = _client(store)
    started = _start(tapgrant)
    session = store.get_by_device_hash(core._hash(started["device_code"]))
    assert session is not None
    assert "correlation_id" not in session.meta

    failure_store = MemoryStore()

    def failing_sink(event):
        if event.event_type == "approval_granted":
            raise OSError("audit sink unavailable")

    failing = _client(failure_store, failing_sink)
    failure_started = _start(failing)
    seat_cookie = _seat(failing, failure_started)
    failing.serve(
        "GET", "/oauth/connect", {}, {"Cookie": seat_cookie, "X-Person": "person-1"}
    )
    with pytest.raises(OSError, match="audit sink unavailable"):
        failing.serve(
            "POST",
            "/oauth/connect",
            {},
            {"Cookie": seat_cookie, "X-Person": "person-1"},
            {"choice": ["yes"]},
        )
    persisted = failure_store.get_by_device_hash(core._hash(failure_started["device_code"]))
    assert persisted is not None
    assert persisted.state == DeviceState.APPROVED


@pytest.mark.parametrize(
    "store_factory",
    [MemoryStore, lambda: SQLiteStore(sqlite3.connect(":memory:"))],
)
def test_expiration_sweep_emits_event_before_removing_a_session(store_factory):
    store = store_factory()
    events = []
    tapgrant = _client(store, events.append)
    started = _start(tapgrant)
    session = store.get_by_device_hash(core._hash(started["device_code"]))
    assert session is not None
    correlation_id = session.meta["correlation_id"]
    session.until = 0
    store.update(session)

    _start(tapgrant)

    assert store.get_by_device_hash(core._hash(started["device_code"])) is None
    expired = [event for event in events if event.event_type == "approval_expired"]
    assert len(expired) == 1
    assert expired[0].correlation_id == correlation_id
