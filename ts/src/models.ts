/**
 * Data models and policy definitions for TapGrant.
 */

import {
  CODE_MODES,
  DEFAULTS,
  ERRORS,
  LINK_MODES,
  POLICIES,
  REV_LABELS,
  REV_RANKS,
  type CodeMode,
  type ErrorCode,
  type GrantPurpose,
  type LinkMode,
  type PolicyName,
  type RevRank,
  type SessionState,
} from "./spec.ts";
import { askFromDict, type AskSpec } from "./ask.ts";

export { REV_LABELS };
export type { CodeMode, ErrorCode, GrantPurpose, LinkMode, PolicyName, RevRank, SessionState };

export const DeviceState = {
  WAITING: "waiting",
  APPROVED: "approved",
  DENIED: "denied",
} as const satisfies Record<string, SessionState>;

export const ERROR_STATUS_CODES: Record<ErrorCode, number> = {
  authorization_pending: ERRORS.authorization_pending.status,
  slow_down: ERRORS.slow_down.status,
  access_denied: ERRORS.access_denied.status,
  expired_token: ERRORS.expired_token.status,
  invalid_grant: ERRORS.invalid_grant.status,
  invalid_request: ERRORS.invalid_request.status,
  invalid_client: ERRORS.invalid_client.status,
  invalid_scope: ERRORS.invalid_scope.status,
  invalid_target: ERRORS.invalid_target.status,
};

/**
 * A human-readable consequence shown on the approval page.
 *
 * `rev` states how easily the action can be undone:
 * - R: read-only / trivially reversible
 * - C: reversible / compensable write
 * - I: irreversible (disclosures, sends, payments) — prefer a fresh step-up grant
 */
export interface Effect {
  id: string;
  title: string;
  description?: string;
  rev: RevRank;
}

export function normalizeEffect(data: Record<string, unknown>): Effect {
  const rawRev = data["rev"];
  const rev: RevRank =
    typeof rawRev === "string" && (REV_RANKS as readonly string[]).includes(rawRev)
      ? (rawRev as RevRank)
      : "R";
  return {
    id: String(data["id"] ?? ""),
    title: String(data["title"] ?? ""),
    description: data["description"] !== undefined ? String(data["description"]) : "",
    rev,
  };
}

export interface PolicyOptions {
  linkMode?: LinkMode;
  codeMode?: CodeMode;
  bindBrowser?: boolean;
  expiresIn?: number;
  interval?: number;
  slowerIntervalStep?: number;
  deviceCodePrefix?: string;
  linkSecretPrefix?: string;
  seatPrefix?: string;
}

/**
 * Security policy for a device authorization flow.
 */
export class Policy {
  readonly linkMode: LinkMode;
  readonly codeMode: CodeMode;
  readonly bindBrowser: boolean;
  readonly expiresIn: number;
  readonly interval: number;
  readonly slowerIntervalStep: number;
  readonly deviceCodePrefix: string;
  readonly linkSecretPrefix: string;
  readonly seatPrefix: string;

  constructor(options: PolicyOptions = {}) {
    this.linkMode = options.linkMode ?? POLICIES.default.link_mode;
    this.codeMode = options.codeMode ?? POLICIES.default.code_mode;
    this.bindBrowser = options.bindBrowser ?? POLICIES.default.bind_browser;
    this.expiresIn = options.expiresIn ?? DEFAULTS.expires_in;
    this.interval = options.interval ?? DEFAULTS.interval;
    this.slowerIntervalStep = options.slowerIntervalStep ?? DEFAULTS.slower_interval_step;
    this.deviceCodePrefix = options.deviceCodePrefix ?? DEFAULTS.device_code_prefix;
    this.linkSecretPrefix = options.linkSecretPrefix ?? DEFAULTS.link_secret_prefix;
    this.seatPrefix = options.seatPrefix ?? DEFAULTS.seat_prefix;

    if (!(LINK_MODES as readonly string[]).includes(this.linkMode)) {
      throw new RangeError(`invalid linkMode: ${String(this.linkMode)}`);
    }
    if (!(CODE_MODES as readonly string[]).includes(this.codeMode)) {
      throw new RangeError(`invalid codeMode: ${String(this.codeMode)}`);
    }
    if (!Number.isFinite(this.expiresIn) || this.expiresIn <= 0) {
      throw new RangeError("expiresIn must be positive");
    }
    if (!Number.isFinite(this.interval) || this.interval < 0) {
      throw new RangeError("interval must be non-negative");
    }
    if (!Number.isFinite(this.slowerIntervalStep) || this.slowerIntervalStep < 0) {
      throw new RangeError("slowerIntervalStep must be non-negative");
    }
  }

  static fromName(name: string): Policy {
    if (!(name in POLICIES)) {
      const valid = Object.keys(POLICIES).sort().join(", ");
      throw new RangeError(`unknown policy preset "${name}"; expected one of: ${valid}`);
    }
    const spec = POLICIES[name as PolicyName];
    return new Policy({
      linkMode: spec.link_mode,
      codeMode: spec.code_mode,
      bindBrowser: spec.bind_browser,
      expiresIn: spec.expires_in,
      interval: spec.interval,
      slowerIntervalStep: spec.slower_interval_step,
    });
  }

  /** Default TapGrant policy (compare_code). */
  static default(): Policy {
    return Policy.fromName("default");
  }

  /** Show the user code on both device and browser for visual comparison. */
  static compareCode(): Policy {
    return Policy.fromName("compare_code");
  }

  /** Alias for compareCode (recommended default). */
  static recommended(): Policy {
    return Policy.compareCode();
  }

  /** TapGrant link-only policy: one-time magic link, no user code. */
  static linkOnly(): Policy {
    return Policy.fromName("link_only");
  }

  /** Alias for linkOnly (direct single-use link). */
  static direct(): Policy {
    return Policy.linkOnly();
  }

  /** Classic RFC 8628: the user types the code into the browser. */
  static typeInCode(): Policy {
    return Policy.fromName("type_in_code");
  }

  /** Alias for typeInCode (classic RFC 8628). */
  static classic(): Policy {
    return Policy.typeInCode();
  }

  /** Short-lived single-use link for one irreversible (I-rank) action. */
  static stepUp(): Policy {
    return Policy.fromName("step_up");
  }

  /** Alias for stepUp (strict short-lived single-use step-up). */
  static strict(): Policy {
    return Policy.stepUp();
  }
}

/**
 * A device authorization session. Secrets are never stored here in plain text.
 */
export interface DeviceSession {
  deviceHash: string;
  linkHash: string | null;
  userCode: string;
  clientId: string;
  scope: string;
  resource: string;
  state: SessionState;
  seatHash: string | null;
  until: number;
  interval: number;
  slowerIntervalStep: number;
  polledAt: number | null;
  answeredAt: number | null;
  approvedPayload: Record<string, unknown> | null;
  meta: Record<string, unknown>;
}

export function getSessionPurpose(session: DeviceSession): GrantPurpose {
  return session.meta["purpose"] === "step_up" ? "step_up" : "connect";
}

export function getSessionAsk(session: DeviceSession): AskSpec | null {
  const raw = session.meta["ask"];
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? askFromDict(raw) : null;
}

export function getSessionSummary(session: DeviceSession): string | null {
  const val = session.meta["summary"];
  return typeof val === "string" && val.length > 0 ? val : null;
}

export function getSessionEffects(session: DeviceSession): Effect[] {
  const raw = session.meta["effects"];
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: Effect[] = [];
  for (const item of raw) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      out.push(normalizeEffect(item as Record<string, unknown>));
    }
  }
  return out;
}

export interface DeviceAuthorizationResponse {
  device_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  user_code?: string;
  expires_in: number;
  interval: number;
  purpose: GrantPurpose;
  kind?: "ask";
}

export interface IssuedDevice {
  deviceCode: string;
  linkSecret: string;
  response: DeviceAuthorizationResponse;
  session: DeviceSession;
}

export type GrantToken = Record<string, unknown>;

export type PollResult =
  | { status: "approved"; session: DeviceSession; payload: GrantToken | null }
  | { status: "pending" }
  | { status: "slow_down"; interval: number }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "invalid_grant" }
  | { status: "action_mismatch"; expectedDigest: string; actualDigest: string | null };

export interface ApprovalContext {
  session: DeviceSession;
  personId: string;
  personData: Record<string, unknown>;
}

export type PageAction = "yes" | "no";

export interface PageDetails {
  session: DeviceSession;
  personId: string | null;
  personData: Record<string, unknown>;
  codeMode: CodeMode;
  formAction?: string;
}

export class TapGrantError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly description: string;

  constructor(code: ErrorCode, description?: string, status?: number) {
    const specError = ERRORS[code];
    const resolvedDesc = description ?? specError.description;
    super(resolvedDesc);
    this.name = "TapGrantError";
    this.code = code;
    this.status = status ?? specError.status;
    this.description = resolvedDesc;
  }
}

export class StoreFullError extends Error {
  constructor(message = "DeviceStore capacity exceeded") {
    super(message);
    this.name = "StoreFullError";
  }
}
