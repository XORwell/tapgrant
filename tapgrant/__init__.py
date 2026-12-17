"""tapgrant - OAuth 2.0 Device Authorization Grant with bound links."""

from . import guide, proxy, qr
from .action import ActionBindingError, ActionDescriptor, action_digest, canonicalize, payload_sha256
from .core import approve, consume, deny, get_seated, make_user_code, open_link, poll, start, verify_action
from .http import TapGrant
from .identity import IdentityError, IdentityMetadata
from .models import (
    REV_LABELS,
    ActionMismatch,
    Approved,
    Denied,
    DeviceSession,
    DeviceState,
    Effect,
    Expired,
    InvalidGrant,
    Pending,
    Policy,
    SlowDown,
)
from .preview import ApprovalPreview, Attachment, FieldChange, PreviewError, format_amount
from .policy_engine import Decision, PolicyDecision, evaluate_policy
from .events import (
    AuditEvent,
    CallbackSink,
    EventValidationError,
    JsonlSink,
    create_event,
    emit_event,
)
from .receipt import (
    HmacSha256Provider,
    Receipt,
    ReceiptError,
    approver_reference_for,
    issue_receipt,
    verify_receipt,
)
from .store import AtomicDeviceStore, DeviceStore, StoreFullError
from .stores import MemoryStore, SQLiteStore

__all__ = [
    "REV_LABELS",
    "ActionBindingError",
    "ActionDescriptor",
    "ActionMismatch",
    "Approved",
    "AtomicDeviceStore",
    "AuditEvent",
    "Attachment",
    "Denied",
    "DeviceSession",
    "DeviceState",
    "DeviceStore",
    "Decision",
    "Effect",
    "EventValidationError",
    "Expired",
    "FieldChange",
    "HmacSha256Provider",
    "IdentityError",
    "IdentityMetadata",
    "InvalidGrant",
    "MemoryStore",
    "Pending",
    "Policy",
    "PolicyDecision",
    "ApprovalPreview",
    "PreviewError",
    "Receipt",
    "ReceiptError",
    "SQLiteStore",
    "SlowDown",
    "StoreFullError",
    "TapGrant",
    "CallbackSink",
    "JsonlSink",
    "action_digest",
    "approve",
    "approver_reference_for",
    "canonicalize",
    "consume",
    "create_event",
    "deny",
    "emit_event",
    "evaluate_policy",
    "format_amount",
    "get_seated",
    "guide",
    "issue_receipt",
    "make_user_code",
    "open_link",
    "payload_sha256",
    "poll",
    "proxy",
    "qr",
    "start",
    "verify_action",
    "verify_receipt",
]
