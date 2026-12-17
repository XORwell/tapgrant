"""Exact action binding: versioned action descriptors with deterministic digests.

An :class:`ActionDescriptor` captures the complete security-relevant shape of
the action a human is asked to approve. The descriptor is serialized with an
RFC 8785 (JCS) compatible canonical form and digested with SHA-256, so both
Python and TypeScript produce byte-identical canonical output and any
post-approval change to a bound field is detected.

Only JSON values with exact cross-language semantics are allowed in
``parameters``: strings (no lone surrogates), booleans, null, arrays, objects
with string keys, and integers. Floats are rejected because ECMAScript and
Python number formatting differ in edge cases; monetary values must be integer
minor units plus an explicit currency code string. Object keys are sorted by
Unicode code point in both runtimes (identical to JCS code-unit ordering for
BMP keys, which covers all ASCII field names).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from dataclasses import dataclass, field
from typing import Any

from ._spec import (
    ACTION_DESCRIPTOR_OPTIONAL,
    ACTION_DESCRIPTOR_REQUIRED,
    ACTION_DESCRIPTOR_VERSION,
)
from .identity import IdentityMetadata


class ActionBindingError(ValueError):
    """Raised when an action descriptor is malformed or cannot be canonicalized."""


def _check_string(value: str, path: str) -> None:
    for ch in value:
        code = ord(ch)
        if 0xD800 <= code <= 0xDFFF:
            raise ActionBindingError(f"lone surrogate in string at {path}")


def _check_jsonable(value: Any, path: str) -> None:
    if value is None or isinstance(value, bool):
        return
    if isinstance(value, str):
        _check_string(value, path)
        return
    if isinstance(value, int):
        return
    if isinstance(value, float):
        raise ActionBindingError(
            f"floats are not allowed in action descriptors ({path}); "
            "use integer minor units plus a currency string for money"
        )
    if isinstance(value, list):
        for i, item in enumerate(value):
            _check_jsonable(item, f"{path}[{i}]")
        return
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str):
                raise ActionBindingError(f"object keys must be strings ({path})")
            _check_string(key, f"{path}.<key>")
            _check_jsonable(item, f"{path}.{key}")
        return
    raise ActionBindingError(f"unsupported value type {type(value).__name__} at {path}")


def canonicalize(value: Any) -> str:
    """Serialize a JSON value to the deterministic canonical form.

    Restricted to the JSON subset accepted by :func:`_check_jsonable`, which
    guarantees byte-identical output in Python and ECMAScript.
    """
    _check_jsonable(value, "$")
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def action_digest(canonical: str) -> str:
    """SHA-256 hex digest of a canonical action serialization."""
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@dataclass
class ActionDescriptor:
    """The specific immutable action a human approval is bound to."""

    action_id: str
    action_type: str
    operation: str
    client_id: str
    resource: str
    agent_id: str | None = None
    target: str | None = None
    parameters: dict[str, Any] = field(default_factory=dict)
    payload_digest: str | None = None
    effects: list[str] = field(default_factory=list)
    created_at: int = 0
    expires_at: int | None = None
    version: int = ACTION_DESCRIPTOR_VERSION
    identity: IdentityMetadata | None = None

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "version": self.version,
            "action_id": self.action_id,
            "action_type": self.action_type,
            "operation": self.operation,
            "client_id": self.client_id,
            "resource": self.resource,
            "parameters": self.parameters,
            "effects": list(self.effects),
            "created_at": self.created_at,
        }
        if self.agent_id is not None:
            data["agent_id"] = self.agent_id
        if self.identity is not None:
            data["identity"] = self.identity.to_dict()
        if self.target is not None:
            data["target"] = self.target
        if self.payload_digest is not None:
            data["payload_digest"] = self.payload_digest
        if self.expires_at is not None:
            data["expires_at"] = self.expires_at
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ActionDescriptor:
        if not isinstance(data, dict):
            raise ActionBindingError("action descriptor must be an object")
        version = data.get("version", ACTION_DESCRIPTOR_VERSION)
        if version != ACTION_DESCRIPTOR_VERSION:
            raise ActionBindingError(f"unsupported action descriptor version: {version!r}")
        missing = [k for k in ACTION_DESCRIPTOR_REQUIRED if not data.get(k)]
        if missing:
            raise ActionBindingError(f"missing required descriptor fields: {', '.join(missing)}")
        unknown = [
            k
            for k in data
            if k
            not in (
                "version",
                "identity",
                "parameters",
                "effects",
                "created_at",
                *ACTION_DESCRIPTOR_REQUIRED,
                *ACTION_DESCRIPTOR_OPTIONAL,
            )
        ]
        if unknown:
            raise ActionBindingError(f"unknown descriptor fields: {', '.join(sorted(unknown))}")
        parameters = data.get("parameters") or {}
        effects = data.get("effects") or []
        if not isinstance(parameters, dict):
            raise ActionBindingError("parameters must be an object")
        if not isinstance(effects, list) or not all(isinstance(e, str) for e in effects):
            raise ActionBindingError("effects must be a list of strings")
        created_at = data.get("created_at", 0)
        expires_at = data.get("expires_at")
        if not isinstance(created_at, int) or isinstance(created_at, bool):
            raise ActionBindingError("created_at must be an integer")
        if expires_at is not None and (not isinstance(expires_at, int) or isinstance(expires_at, bool)):
            raise ActionBindingError("expires_at must be an integer or null")
        descriptor = cls(
            action_id=str(data["action_id"]),
            action_type=str(data["action_type"]),
            operation=str(data["operation"]),
            client_id=str(data["client_id"]),
            resource=str(data["resource"]),
            agent_id=str(data["agent_id"]) if data.get("agent_id") is not None else None,
            identity=(
                IdentityMetadata.from_dict(data["identity"])
                if data.get("identity") is not None
                else None
            ),
            target=str(data["target"]) if data.get("target") is not None else None,
            parameters=parameters,
            payload_digest=(str(data["payload_digest"]) if data.get("payload_digest") is not None else None),
            effects=[str(e) for e in effects],
            created_at=created_at,
            expires_at=expires_at,
        )
        descriptor.canonical()  # validate parameters eagerly
        return descriptor

    def canonical(self) -> str:
        return canonicalize(self.to_dict())

    def digest(self) -> str:
        return action_digest(self.canonical())

    def is_expired(self, now: int | None = None) -> bool:
        if self.expires_at is None:
            return False
        now = int(time.time()) if now is None else now
        return self.expires_at <= now


def payload_sha256(payload: bytes) -> str:
    """Digest an application payload so the raw payload never needs storing."""
    return hashlib.sha256(payload).hexdigest()


def digests_match(expected: str, actual: str) -> bool:
    """Constant-time digest comparison."""
    return hmac.compare_digest(expected, actual)


__all__ = [
    "ACTION_DESCRIPTOR_VERSION",
    "ActionBindingError",
    "ActionDescriptor",
    "action_digest",
    "canonicalize",
    "digests_match",
    "payload_sha256",
]
