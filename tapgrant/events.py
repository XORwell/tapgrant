"""Versioned, secret-safe structured audit events and sinks.

Events deliberately use a small allowlist of attributes. Raw credentials and
application payloads are never accepted as event attributes. Sink failures are
isolated from authorization flows.
"""

from __future__ import annotations

import json
import re
import uuid
from collections.abc import Callable, Mapping
from contextlib import suppress
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from typing import Any, Protocol, TextIO

SCHEMA_VERSION = 1

_EVENT_ATTRIBUTES: dict[str, dict[str, frozenset[str]]] = {
    "session_created": {"purpose": frozenset({"connect", "step_up"})},
    "approval_requested": {"purpose": frozenset({"connect", "step_up"})},
    "approval_viewed": {},
    "approval_granted": {"action_digest": frozenset()},
    "approval_denied": {"action_digest": frozenset()},
    "approval_expired": {"action_digest": frozenset()},
    "approval_cancelled": {"action_digest": frozenset()},
    "authorization_consumed": {
        "result": frozenset({"consumed", "action_mismatch", "rejected"}),
        "action_digest": frozenset(),
    },
    "policy_evaluated": {
        "decision": frozenset({"ALLOW", "REQUIRE_APPROVAL", "REQUIRE_STEP_UP", "DENY"}),
        "rule_id": frozenset(),
        "policy_id": frozenset(),
    },
    "execution_reported": {
        "outcome": frozenset({"succeeded", "failed", "cancelled"}),
        "action_digest": frozenset(),
        "duration_ms": frozenset(),
    },
}
_DIGEST = re.compile(r"^[0-9a-f]{64}$")
_IDENTIFIER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
_UUID = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    re.IGNORECASE,
)


class EventValidationError(ValueError):
    """Raised when an audit event does not match the versioned schema."""


@dataclass(frozen=True)
class AuditEvent:
    schema_version: int
    event_id: str
    correlation_id: str
    timestamp: str
    category: str
    event_type: str
    attributes: Mapping[str, str | int]

    def to_dict(self) -> dict[str, Any]:
        """Return a JSON-compatible copy of this event."""
        return {
            "schema_version": self.schema_version,
            "event_id": self.event_id,
            "correlation_id": self.correlation_id,
            "timestamp": self.timestamp,
            "category": self.category,
            "event_type": self.event_type,
            "attributes": dict(self.attributes),
        }


def _validate_uuid(value: str, field: str) -> str:
    if not isinstance(value, str) or not _UUID.fullmatch(value):
        raise EventValidationError(f"{field} must be a UUID")
    return value.lower()


def _validate_timestamp(value: str) -> str:
    if not isinstance(value, str):
        raise EventValidationError("timestamp must be an ISO 8601 string")
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError as exc:
        raise EventValidationError("timestamp must be an ISO 8601 string") from exc
    if parsed.tzinfo is None:
        raise EventValidationError("timestamp must include a timezone")
    return parsed.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def create_event(
    event_type: str,
    *,
    correlation_id: str | None = None,
    timestamp: str | None = None,
    attributes: Mapping[str, Any] | None = None,
) -> AuditEvent:
    """Create a validated auth or app-reported execution event.

    Correlation IDs are UUIDs; omitting one creates a new UUID. Unknown event
    types, fields, and unsafe values are rejected rather than serialized.
    """
    allowed = _EVENT_ATTRIBUTES.get(event_type)
    if allowed is None:
        raise EventValidationError(f"unsupported event_type: {event_type}")
    raw_attributes = dict(attributes or {})
    unknown = raw_attributes.keys() - allowed.keys()
    if unknown:
        raise EventValidationError(f"unsupported attribute: {min(unknown)}")

    safe_attributes: dict[str, str | int] = {}
    for key, value in raw_attributes.items():
        if key == "action_digest":
            if not isinstance(value, str) or not _DIGEST.fullmatch(value):
                raise EventValidationError("action_digest must be a lowercase SHA-256 digest")
            safe_attributes[key] = value
        elif key == "duration_ms":
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                raise EventValidationError("duration_ms must be a non-negative integer")
            safe_attributes[key] = value
        elif key in {"rule_id", "policy_id"}:
            if not isinstance(value, str) or not _IDENTIFIER.fullmatch(value):
                raise EventValidationError(f"{key} must be a non-empty identifier of at most 128 characters")
            safe_attributes[key] = value
        elif not isinstance(value, str) or value not in allowed[key]:
            raise EventValidationError(f"invalid value for attribute: {key}")
        else:
            safe_attributes[key] = value

    if event_type == "execution_reported" and "outcome" not in safe_attributes:
        raise EventValidationError("execution_reported events require outcome")

    ts = (
        timestamp
        if timestamp is not None
        else datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    )
    return AuditEvent(
        schema_version=SCHEMA_VERSION,
        event_id=str(uuid.uuid4()),
        correlation_id=_validate_uuid(
            correlation_id if correlation_id is not None else str(uuid.uuid4()),
            "correlation_id",
        ),
        timestamp=_validate_timestamp(ts),
        category="application" if event_type == "execution_reported" else "authentication",
        event_type=event_type,
        attributes=safe_attributes,
    )


class EventSink(Protocol):
    def __call__(self, event: AuditEvent) -> None: ...


EventRedactor = Callable[[AuditEvent], Mapping[str, Any]]
EventRetentionHook = Callable[[AuditEvent], bool]


def emit_event(event: AuditEvent, sink: EventSink) -> None:
    """Pass an event to a sink without letting sink failures affect the caller."""
    with suppress(Exception):
        sink(event)


def configured_sink(
    sink: EventSink,
    *,
    redact: EventRedactor | None = None,
    retain: EventRetentionHook | None = None,
) -> EventSink:
    """Apply optional attribute-redaction and retention hooks before a sink."""
    def configured(event: AuditEvent) -> None:
        if retain is not None and not retain(event):
            return
        attributes = redact(event) if redact is not None else event.attributes
        checked = create_event(
            event.event_type,
            correlation_id=event.correlation_id,
            timestamp=event.timestamp,
            attributes=attributes,
        )
        sink(replace(checked, event_id=event.event_id))

    return configured


class CallbackSink:
    """Adapt a callback into an event sink."""

    def __init__(self, callback: Callable[[AuditEvent], None]) -> None:
        self._callback = callback

    def __call__(self, event: AuditEvent) -> None:
        self._callback(event)


class JsonlSink:
    """Write one compact JSON event per line to a text stream."""

    def __init__(self, stream: TextIO) -> None:
        self._stream = stream

    def __call__(self, event: AuditEvent) -> None:
        self._stream.write(json.dumps(event.to_dict(), separators=(",", ":"), ensure_ascii=False))
        self._stream.write("\n")
