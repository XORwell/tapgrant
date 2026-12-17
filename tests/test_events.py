"""Tests for structured audit events and sinks."""

import json
from io import StringIO

import pytest

from tapgrant.events import (
    CallbackSink,
    EventValidationError,
    JsonlSink,
    create_event,
    emit_event,
)

CORRELATION_ID = "b1c2a3d4-e5f6-4789-8abc-0123456789ab"


def test_auth_events_have_versioned_schema_and_correlation_id():
    event = create_event(
        "approval_granted",
        correlation_id=CORRELATION_ID,
        timestamp="2025-01-02T03:04:05Z",
    )
    encoded = event.to_dict()
    assert encoded["schema_version"] == 1
    assert encoded["category"] == "authentication"
    assert encoded["event_type"] == "approval_granted"
    assert encoded["correlation_id"] == CORRELATION_ID
    assert encoded["timestamp"] == "2025-01-02T03:04:05.000Z"
    assert encoded["attributes"] == {}


def test_execution_reports_are_separate_and_allow_only_safe_attributes():
    event = create_event(
        "execution_reported",
        correlation_id=CORRELATION_ID,
        attributes={
            "outcome": "succeeded",
            "action_digest": "a" * 64,
            "duration_ms": 42,
        },
    )
    assert event.category == "application"
    assert event.event_type == "execution_reported"
    assert event.to_dict()["attributes"]["duration_ms"] == 42


@pytest.mark.parametrize(
    "event_type,attributes",
    [
        ("session_created", {"device_code": "tgd_secret"}),
        ("authorization_consumed", {"access_token": "secret"}),
        ("approval_viewed", {"payload": {"token": "secret"}}),
    ],
)
def test_raw_secrets_and_unapproved_attributes_are_rejected(event_type, attributes):
    with pytest.raises(EventValidationError):
        create_event(event_type, attributes=attributes)


def test_invalid_schema_values_and_correlation_ids_are_rejected():
    with pytest.raises(EventValidationError, match="correlation_id"):
        create_event("approval_viewed", correlation_id="device-code-secret")
    with pytest.raises(EventValidationError, match="outcome"):
        create_event("execution_reported")
    with pytest.raises(EventValidationError, match="action_digest"):
        create_event(
            "execution_reported",
            attributes={"outcome": "failed", "action_digest": "not-a-digest"},
        )


def test_jsonl_sink_writes_one_secret_free_line_and_sink_errors_propagate():
    event = create_event(
        "session_created",
        correlation_id=CORRELATION_ID,
        attributes={"purpose": "connect"},
    )
    stream = StringIO()
    emit_event(event, JsonlSink(stream))
    line = stream.getvalue()
    assert line.endswith("\n")
    assert json.loads(line)["schema_version"] == 1
    assert "tgd_secret" not in line

    received = []
    emit_event(event, CallbackSink(received.append))
    assert received == [event]

    def failing_sink(_event):
        raise OSError("sink unavailable")

    with pytest.raises(OSError, match="sink unavailable"):
        emit_event(event, failing_sink)


def test_event_taxonomy_covers_authorization_lifecycle_and_policy():
    event_types = (
        "session_created",
        "approval_requested",
        "approval_viewed",
        "approval_granted",
        "approval_denied",
        "approval_expired",
        "approval_cancelled",
        "authorization_consumed",
        "policy_evaluated",
    )
    for event_type in event_types:
        assert create_event(event_type).category == "authentication"
    assert create_event("execution_reported", attributes={"outcome": "failed"}).category == "application"
    assert create_event("policy_evaluated", attributes={"decision": "DENY"}).attributes == {
        "decision": "DENY"
    }
