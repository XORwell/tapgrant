"""Verifiable approval receipts (P0-03).

A receipt is a machine-readable, portable record of an *authorization
decision* — approval, denial or cancellation — bound to the exact action
digest (P0-01). Receipts deliberately record authorization evidence only:
they do **not** prove execution, and alone they provide no non-repudiation.
Applications correlate their own execution logs with receipts via
``correlation_id``.

Canonicalization reuses the RFC 8785 compatible restricted subset from
:mod:`tapgrant.action`, so receipts are byte-identical across Python and
TypeScript. Optional HMAC-SHA256 signing (RFC 2104; JWS-``HS256``-compatible
signature bytes) uses only the standard library; ES256 or other schemes can
be plugged in via :class:`SigningProvider`.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
import time
from dataclasses import dataclass
from typing import Any, Protocol

from .action import canonicalize, digests_match
from .models import DeviceSession

RECEIPT_VERSION = 1

DECISIONS = ("approved", "denied", "cancelled")

_REQUIRED_FIELDS = (
    "receipt_id",
    "decision",
    "client_reference",
    "resource",
    "approval_timestamp",
)


class ReceiptError(ValueError):
    """Raised when a receipt is malformed or fails verification."""


class SigningProvider(Protocol):
    """Pluggable receipt signing. Implementations never expose key material."""

    @property
    def algorithm(self) -> str:
        """Algorithm identifier stored on the receipt (e.g. ``HS256``)."""
        ...

    def sign(self, message: bytes) -> str:
        """Return a hex-encoded signature over ``message``."""
        ...

    def verify(self, message: bytes, signature: str) -> bool:
        """Constant-time verification of a hex-encoded signature."""
        ...


class HmacSha256Provider:
    """Built-in HMAC-SHA256 signing provider (symmetric; server-side key)."""

    algorithm = "HS256"

    def __init__(self, key: bytes) -> None:
        if len(key) < 16:
            raise ReceiptError("HMAC key must be at least 16 bytes")
        self._key = key

    def sign(self, message: bytes) -> str:
        return hmac.new(self._key, message, hashlib.sha256).hexdigest()

    def verify(self, message: bytes, signature: str) -> bool:
        expected = self.sign(message)
        return hmac.compare_digest(expected, signature)


def approver_reference_for(person_id: str) -> str:
    """Opaque, non-reversible reference for an approver (never the raw id)."""
    return "sha256:" + hashlib.sha256(f"tapgrant-approver:{person_id}".encode()).hexdigest()


@dataclass
class Receipt:
    """A signed-or-unsigned record of one authorization decision."""

    receipt_id: str
    decision: str
    client_reference: str
    resource: str
    approval_timestamp: int
    version: int = RECEIPT_VERSION
    action_id: str | None = None
    action_digest: str | None = None
    approver_reference: str | None = None
    agent_reference: str | None = None
    policy_reference: str | None = None
    expiration_timestamp: int | None = None
    correlation_id: str | None = None
    signature: str | None = None
    signature_algorithm: str | None = None

    def to_dict(self, *, include_signature: bool = True) -> dict[str, Any]:
        data: dict[str, Any] = {
            "version": self.version,
            "receipt_id": self.receipt_id,
            "decision": self.decision,
            "client_reference": self.client_reference,
            "resource": self.resource,
            "approval_timestamp": self.approval_timestamp,
        }
        for key in (
            "action_id",
            "action_digest",
            "approver_reference",
            "agent_reference",
            "policy_reference",
            "expiration_timestamp",
            "correlation_id",
        ):
            value = getattr(self, key)
            if value is not None:
                data[key] = value
        if include_signature and self.signature is not None:
            data["signature"] = self.signature
            data["signature_algorithm"] = self.signature_algorithm
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Receipt:
        if not isinstance(data, dict):
            raise ReceiptError("receipt must be an object")
        version = data.get("version", RECEIPT_VERSION)
        if version != RECEIPT_VERSION:
            raise ReceiptError(f"unsupported receipt version: {version!r}")
        missing = [k for k in _REQUIRED_FIELDS if k not in data or data[k] in (None, "")]
        if missing:
            raise ReceiptError(f"missing required receipt fields: {', '.join(missing)}")
        decision = data["decision"]
        if decision not in DECISIONS:
            raise ReceiptError(f"invalid decision: {decision!r}")
        for ts_field in ("approval_timestamp", "expiration_timestamp"):
            value = data.get(ts_field)
            if value is not None and (not isinstance(value, int) or isinstance(value, bool)):
                raise ReceiptError(f"{ts_field} must be an integer")
        if (data.get("signature") is None) != (data.get("signature_algorithm") is None):
            raise ReceiptError("signature and signature_algorithm must appear together")
        return cls(
            receipt_id=str(data["receipt_id"]),
            decision=str(decision),
            client_reference=str(data["client_reference"]),
            resource=str(data["resource"]),
            approval_timestamp=int(data["approval_timestamp"]),
            version=RECEIPT_VERSION,
            action_id=_opt_str(data.get("action_id")),
            action_digest=_opt_str(data.get("action_digest")),
            approver_reference=_opt_str(data.get("approver_reference")),
            agent_reference=_opt_str(data.get("agent_reference")),
            policy_reference=_opt_str(data.get("policy_reference")),
            expiration_timestamp=data.get("expiration_timestamp"),
            correlation_id=_opt_str(data.get("correlation_id")),
            signature=_opt_str(data.get("signature")),
            signature_algorithm=_opt_str(data.get("signature_algorithm")),
        )

    def canonical(self) -> str:
        """Canonical form WITHOUT the signature (the signed message)."""
        return canonicalize(self.to_dict(include_signature=False))

    def digest(self) -> str:
        return hashlib.sha256(self.canonical().encode("utf-8")).hexdigest()

    def sign(self, provider: SigningProvider) -> Receipt:
        """Return a copy of this receipt with a signature attached."""
        signed = Receipt.from_dict(self.to_dict(include_signature=False))
        signed.signature = provider.sign(signed.canonical().encode("utf-8"))
        signed.signature_algorithm = provider.algorithm
        return signed

    def verify(self, provider: SigningProvider | None = None) -> bool:
        """Verify structural integrity and, if signed, the signature.

        Unsigned receipts verify structurally only; pass a provider matching
        ``signature_algorithm`` to verify signed receipts.
        """
        try:
            Receipt.from_dict(self.to_dict())
        except ReceiptError:
            return False
        if self.signature is None:
            return provider is None
        if provider is None or provider.algorithm != self.signature_algorithm:
            return False
        return provider.verify(self.canonical().encode("utf-8"), self.signature)


def _opt_str(value: Any) -> str | None:
    return str(value) if value is not None else None


def issue_receipt(
    session: DeviceSession,
    decision: str,
    *,
    approver_reference: str | None = None,
    policy_reference: str | None = None,
    correlation_id: str | None = None,
    provider: SigningProvider | None = None,
    now: int | None = None,
) -> Receipt:
    """Create a receipt for a decided session.

    ``decision`` must be one of ``approved``, ``denied``, ``cancelled``.
    The approver reference is opaque by convention — use
    :func:`approver_reference_for` rather than embedding raw person ids.
    """
    if decision not in DECISIONS:
        raise ReceiptError(f"invalid decision: {decision!r}")
    now = int(time.time()) if now is None else now
    action = session.meta.get("action") if isinstance(session.meta, dict) else None
    action_id = action.get("action_id") if isinstance(action, dict) else None
    action_digest = session.meta.get("action_digest") if isinstance(session.meta, dict) else None
    agent_id = action.get("agent_id") if isinstance(action, dict) else None
    receipt = Receipt(
        receipt_id="tgr_" + secrets.token_urlsafe(16),
        version=RECEIPT_VERSION,
        decision=decision,
        client_reference=session.client_id,
        resource=session.resource,
        approval_timestamp=session.answered_at or now,
        action_id=_opt_str(action_id),
        action_digest=_opt_str(action_digest),
        approver_reference=approver_reference,
        agent_reference=_opt_str(agent_id),
        policy_reference=policy_reference,
        expiration_timestamp=session.until or None,
        correlation_id=correlation_id,
    )
    if provider is not None:
        receipt = receipt.sign(provider)
    return receipt


def verify_receipt(data: Receipt | dict[str, Any], provider: SigningProvider | None = None) -> bool:
    """Parse and verify a receipt (structure, digest-binding fields, signature)."""
    try:
        receipt = data if isinstance(data, Receipt) else Receipt.from_dict(data)
    except ReceiptError:
        return False
    return receipt.verify(provider)


__all__ = [
    "DECISIONS",
    "RECEIPT_VERSION",
    "HmacSha256Provider",
    "Receipt",
    "ReceiptError",
    "SigningProvider",
    "approver_reference_for",
    "issue_receipt",
    "verify_receipt",
]
