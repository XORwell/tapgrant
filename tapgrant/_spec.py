# GENERATED FROM spec/protocol.json — DO NOT EDIT BY HAND
"""Generated tapgrant protocol constants and type aliases."""

from __future__ import annotations

from typing import Any, Literal

PROTOCOL_VERSION: str = "0.1.0"

USER_CODE_ALPHABET: str = "BCDFGHJKLMNPQRSTVWXZ2345679"
USER_CODE_LENGTH: int = 6
USER_CODE_GROUP_SIZE: int = 3
USER_CODE_SEPARATOR: str = "-"

DEFAULT_EXPIRES_IN: int = 600
DEFAULT_INTERVAL: int = 5
DEFAULT_SLOWER_INTERVAL_STEP: int = 5
DEFAULT_MAX_CODE_ATTEMPTS: int = 5
DEFAULT_LINK_SECRET_BYTES: int = 32
DEFAULT_DEVICE_CODE_BYTES: int = 32
DEFAULT_SEAT_BYTES: int = 32
DEFAULT_DEVICE_CODE_PREFIX: str = "tgd_"
DEFAULT_LINK_SECRET_PREFIX: str = "tgv_"
DEFAULT_SEAT_PREFIX: str = "tgs_"
DEFAULT_COOKIE_NAME: str = "tapgrant_seat"
DEFAULT_QUERY_PARAM: str = "c"

ACTION_DESCRIPTOR_VERSION: int = 1
ACTION_DESCRIPTOR_REQUIRED: tuple[str, ...] = ("action_id", "action_type", "operation", "client_id", "resource")
ACTION_DESCRIPTOR_OPTIONAL: tuple[str, ...] = ("agent_id", "identity", "target", "payload_digest", "expires_at")

ASK_LIMITS: dict[str, int] = {
    "question_max": 280,
    "context_max": 500,
    "option_id_max": 64,
    "option_label_max": 100,
    "options_min": 2,
    "options_max": 10,
    "free_text_max": 2000,
}

LINK_MODES: tuple[str, ...] = ("single_use", "multi_use", "none")
CODE_MODES: tuple[str, ...] = ("none", "compare_only", "type_in")
GRANT_PURPOSES: tuple[str, ...] = ("connect", "step_up")
REV_RANKS: tuple[str, ...] = ("R", "C", "I")
SESSION_STATES: tuple[str, ...] = ("waiting", "approved", "denied")

LinkMode = Literal["single_use", "multi_use", "none"]
CodeMode = Literal["none", "compare_only", "type_in"]
GrantPurpose = Literal["connect", "step_up"]
RevRank = Literal["R", "C", "I"]
SessionState = Literal["waiting", "approved", "denied"]
ErrorCode = Literal["authorization_pending", "slow_down", "access_denied", "expired_token", "invalid_grant", "invalid_request", "invalid_client", "invalid_scope", "invalid_target"]

REV_LABELS: dict[str, str] = {
    "R": "Readable — can be undone by looking away",
    "C": "Changeable — can be reversed or compensated",
    "I": "Irreversible — cannot be unread, unsent, or unspent",
}

POLICIES: dict[str, dict[str, Any]] = {
    "default": {
        "link_mode": "single_use",
        "code_mode": "compare_only",
        "bind_browser": True,
        "expires_in": 600,
        "interval": 5,
        "slower_interval_step": 5,
    },
    "link_only": {
        "link_mode": "single_use",
        "code_mode": "none",
        "bind_browser": True,
        "expires_in": 600,
        "interval": 5,
        "slower_interval_step": 5,
    },
    "compare_code": {
        "link_mode": "single_use",
        "code_mode": "compare_only",
        "bind_browser": True,
        "expires_in": 600,
        "interval": 5,
        "slower_interval_step": 5,
    },
    "type_in_code": {
        "link_mode": "none",
        "code_mode": "type_in",
        "bind_browser": False,
        "expires_in": 600,
        "interval": 5,
        "slower_interval_step": 5,
    },
    "step_up": {
        "link_mode": "single_use",
        "code_mode": "none",
        "bind_browser": True,
        "expires_in": 300,
        "interval": 5,
        "slower_interval_step": 5,
    },
}

ENDPOINTS: dict[str, dict[str, Any]] = {
    "device": {
        "path": "/device",
        "methods": ["POST"],
    },
    "connect": {
        "path": "/connect",
        "methods": ["GET", "POST"],
    },
    "token": {
        "path": "/token",
        "methods": ["POST"],
    },
    "health": {
        "path": "/healthz",
        "methods": ["GET"],
    },
}

ERRORS: dict[str, dict[str, Any]] = {
    "authorization_pending": {
        "status": 202,
        "description": "The authorization request is still pending as the end user has not yet completed the interaction.",
    },
    "slow_down": {
        "status": 429,
        "description": "The client is polling too frequently and should increase its polling interval.",
    },
    "access_denied": {
        "status": 400,
        "description": "The end user denied the authorization request.",
    },
    "expired_token": {
        "status": 400,
        "description": "The device_code has expired.",
    },
    "invalid_grant": {
        "status": 400,
        "description": "The device_code is invalid, already consumed, or belongs to another client.",
    },
    "invalid_request": {
        "status": 400,
        "description": "The request is missing a required parameter or is otherwise malformed.",
    },
    "invalid_client": {
        "status": 401,
        "description": "Client authentication failed or client_id is invalid.",
    },
    "invalid_scope": {
        "status": 400,
        "description": "The requested scope is invalid, unknown, or malformed.",
    },
    "invalid_target": {
        "status": 400,
        "description": "The requested resource target is invalid or malformed.",
    },
}

ERROR_STATUS_CODES: dict[str, int] = {
    "authorization_pending": 202,
    "slow_down": 429,
    "access_denied": 400,
    "expired_token": 400,
    "invalid_grant": 400,
    "invalid_request": 400,
    "invalid_client": 401,
    "invalid_scope": 400,
    "invalid_target": 400,
}

SECURITY_HEADERS: dict[str, str] = {
    "Cache-Control": "no-store",
    "Pragma": "no-cache",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'",
}
