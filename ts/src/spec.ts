// GENERATED FROM spec/protocol.json — DO NOT EDIT BY HAND

export const PROTOCOL_VERSION = "0.1.0" as const;

export const USER_CODE = {
  "alphabet": "BCDFGHJKLMNPQRSTVWXZ2345679",
  "length": 6,
  "group_size": 3,
  "separator": "-"
} as const;

export const DEFAULTS = {
  "expires_in": 600,
  "interval": 5,
  "slower_interval_step": 5,
  "max_code_attempts": 5,
  "link_secret_bytes": 32,
  "device_code_bytes": 32,
  "seat_bytes": 32,
  "device_code_prefix": "tgd_",
  "link_secret_prefix": "tgv_",
  "seat_prefix": "tgs_",
  "cookie_name": "tapgrant_seat",
  "query_param": "c"
} as const;

export const ACTION_DESCRIPTOR = {
  "version": 1,
  "required_fields": [
    "action_id",
    "action_type",
    "operation",
    "client_id",
    "resource"
  ],
  "optional_fields": [
    "agent_id",
    "identity",
    "target",
    "payload_digest",
    "expires_at"
  ],
  "canonicalization": "RFC 8785 (JCS) restricted subset: no floats; object keys sorted by Unicode code point; monetary values as integer minor units plus currency string"
} as const;

export const ASK_LIMITS = {
  "question_max": 280,
  "context_max": 500,
  "option_id_max": 64,
  "option_label_max": 100,
  "options_min": 2,
  "options_max": 10,
  "free_text_max": 2000
} as const;

export const LINK_MODES = ["single_use", "multi_use", "none"] as const;
export const CODE_MODES = ["none", "compare_only", "type_in"] as const;
export const GRANT_PURPOSES = ["connect", "step_up"] as const;
export const REV_RANKS = ["R", "C", "I"] as const;
export const SESSION_STATES = ["waiting", "approved", "denied"] as const;

export type LinkMode = (typeof LINK_MODES)[number];
export type CodeMode = (typeof CODE_MODES)[number];
export type GrantPurpose = (typeof GRANT_PURPOSES)[number];
export type RevRank = (typeof REV_RANKS)[number];
export type SessionState = (typeof SESSION_STATES)[number];

export const REV_LABELS = {
  "R": "Readable — can be undone by looking away",
  "C": "Changeable — can be reversed or compensated",
  "I": "Irreversible — cannot be unread, unsent, or unspent"
} as const;

export const POLICIES = {
  "default": {
    "link_mode": "single_use",
    "code_mode": "compare_only",
    "bind_browser": true,
    "expires_in": 600,
    "interval": 5,
    "slower_interval_step": 5
  },
  "link_only": {
    "link_mode": "single_use",
    "code_mode": "none",
    "bind_browser": true,
    "expires_in": 600,
    "interval": 5,
    "slower_interval_step": 5
  },
  "compare_code": {
    "link_mode": "single_use",
    "code_mode": "compare_only",
    "bind_browser": true,
    "expires_in": 600,
    "interval": 5,
    "slower_interval_step": 5
  },
  "type_in_code": {
    "link_mode": "none",
    "code_mode": "type_in",
    "bind_browser": false,
    "expires_in": 600,
    "interval": 5,
    "slower_interval_step": 5
  },
  "step_up": {
    "link_mode": "single_use",
    "code_mode": "none",
    "bind_browser": true,
    "expires_in": 300,
    "interval": 5,
    "slower_interval_step": 5
  }
} as const;

export type PolicyName = keyof typeof POLICIES;

export const ENDPOINTS = {
  "device": {
    "path": "/device",
    "methods": [
      "POST"
    ]
  },
  "connect": {
    "path": "/connect",
    "methods": [
      "GET",
      "POST"
    ]
  },
  "token": {
    "path": "/token",
    "methods": [
      "POST"
    ]
  },
  "health": {
    "path": "/healthz",
    "methods": [
      "GET"
    ]
  }
} as const;

export const ERRORS = {
  "authorization_pending": {
    "status": 202,
    "description": "The authorization request is still pending as the end user has not yet completed the interaction."
  },
  "slow_down": {
    "status": 429,
    "description": "The client is polling too frequently and should increase its polling interval."
  },
  "access_denied": {
    "status": 400,
    "description": "The end user denied the authorization request."
  },
  "expired_token": {
    "status": 400,
    "description": "The device_code has expired."
  },
  "invalid_grant": {
    "status": 400,
    "description": "The device_code is invalid, already consumed, or belongs to another client."
  },
  "invalid_request": {
    "status": 400,
    "description": "The request is missing a required parameter or is otherwise malformed."
  },
  "invalid_client": {
    "status": 401,
    "description": "Client authentication failed or client_id is invalid."
  },
  "invalid_scope": {
    "status": 400,
    "description": "The requested scope is invalid, unknown, or malformed."
  },
  "invalid_target": {
    "status": 400,
    "description": "The requested resource target is invalid or malformed."
  }
} as const;

export type ErrorCode = keyof typeof ERRORS;

export const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Pragma": "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'"
} as const;
