/**
 * Core device authorization logic for TapGrant.
 * Zero runtime dependencies; uses Web Crypto (globalThis.crypto) so it works
 * across Node 22+, Bun, Deno, Cloudflare Workers, and browsers.
 */

import {
  DEFAULTS,
  GRANT_PURPOSES,
  USER_CODE,
  type GrantPurpose,
  type SessionState,
} from "./spec.ts";
import {
  DeviceState,
  Policy,
  type DeviceAuthorizationResponse,
  type DeviceSession,
  type Effect,
  type GrantToken,
  type IssuedDevice,
  getSessionAsk,
  type PollResult,
} from "./models.ts";
import type { DeviceStore } from "./store.ts";
import {
  descriptorDigest,
  descriptorIsExpired,
  descriptorToDict,
  descriptorFromDict,
  digestsMatch,
  type ActionDescriptor,
} from "./action.ts";
import { AskError, askToDict, validateAnswer, type AskSpec } from "./ask.ts";
import {
  checkPreviewBinding,
  previewToDict,
  type ApprovalPreview,
} from "./preview.ts";

const textEncoder = new TextEncoder();

function getCrypto(): Crypto {
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== "function" || !c.subtle) {
    throw new Error("Web Crypto API (globalThis.crypto.subtle + getRandomValues) is required");
  }
  return c;
}

export function currentTimestamp(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Pure URL-safe Base64 encoder without padding (matches RFC 4648 §5 / Python token_urlsafe).
 */
export function base64UrlEncode(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      alphabet[(n >>> 18) & 63]! +
      alphabet[(n >>> 12) & 63]! +
      alphabet[(n >>> 6) & 63]! +
      alphabet[n & 63]!;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += alphabet[(n >>> 18) & 63]! + alphabet[(n >>> 12) & 63]!;
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out +=
      alphabet[(n >>> 18) & 63]! +
      alphabet[(n >>> 12) & 63]! +
      alphabet[(n >>> 6) & 63]!;
  }
  return out;
}

/**
 * Compute lowercase hex SHA-256 digest using Web Crypto.
 */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await getCrypto().subtle.digest("SHA-256", textEncoder.encode(value));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Generate a prefixed cryptographically random URL-safe token.
 */
export function randomToken(prefix: string, byteLength: number = 32): string {
  const bytes = new Uint8Array(byteLength);
  getCrypto().getRandomValues(bytes);
  return prefix + base64UrlEncode(bytes);
}

/**
 * Constant-time string equality over UTF-8 bytes (zero Node-only imports).
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const bytesA = textEncoder.encode(a);
  const bytesB = textEncoder.encode(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Normalize a user code by stripping whitespace and hyphens and uppercasing.
 */
export function normalizeUserCode(code: string): string {
  return code.trim().toUpperCase().replace(/[\s-]+/g, "");
}

/**
 * Format a raw/normalized user code with configured group size and separator.
 */
export function formatUserCode(code: string): string {
  const normalized = normalizeUserCode(code);
  const groupSize = USER_CODE.group_size;
  if (groupSize > 0 && groupSize < normalized.length) {
    const groups: string[] = [];
    for (let i = 0; i < normalized.length; i += groupSize) {
      groups.push(normalized.slice(i, i + groupSize));
    }
    return groups.join(USER_CODE.separator);
  }
  return normalized;
}

/**
 * Generate a uniformly random user code from the spec alphabet using rejection sampling.
 */
export function generateUserCode(): string {
  const alphabet = USER_CODE.alphabet;
  const alphabetLen = alphabet.length;
  const maxUnbiased = Math.floor(256 / alphabetLen) * alphabetLen;
  const cryptoApi = getCrypto();
  const buf = new Uint8Array(16);
  let raw = "";
  while (raw.length < USER_CODE.length) {
    cryptoApi.getRandomValues(buf);
    for (let i = 0; i < buf.length && raw.length < USER_CODE.length; i++) {
      const byte = buf[i]!;
      if (byte < maxUnbiased) {
        raw += alphabet[byte % alphabetLen]!;
      }
    }
  }
  return formatUserCode(raw);
}

export interface StartDeviceOptions {
  clientId: string;
  scope: string;
  resource: string;
  verificationUri: string;
  now?: number;
  effects?: Effect[];
  purpose?: GrantPurpose;
  summary?: string;
  action?: ActionDescriptor;
  preview?: ApprovalPreview;
  ask?: AskSpec;
}

/**
 * Begin a new device authorization session.
 */
export async function startDevice(
  store: DeviceStore,
  policy: Policy,
  options: StartDeviceOptions,
): Promise<IssuedDevice> {
  const now = options.now ?? currentTimestamp();
  if (options.action) {
    if (options.action.client_id !== options.clientId) {
      throw new RangeError("action.client_id must match the session clientId");
    }
    if (options.action.resource !== options.resource) {
      throw new RangeError("action.resource must match the session resource");
    }
    if (descriptorIsExpired(options.action, now)) {
      throw new RangeError("action descriptor is already expired");
    }
  }
  const deviceCode = randomToken(policy.deviceCodePrefix, DEFAULTS.device_code_bytes);

  let linkSecret = "";
  let linkHash: string | null = null;
  if (policy.linkMode !== "none") {
    linkSecret = randomToken(policy.linkSecretPrefix, DEFAULTS.link_secret_bytes);
    linkHash = await sha256Hex(linkSecret);
  }

  const userCode = policy.codeMode !== "none" ? generateUserCode() : "";
  const purpose: GrantPurpose =
    options.purpose && (GRANT_PURPOSES as readonly string[]).includes(options.purpose)
      ? options.purpose
      : "connect";

  const meta: Record<string, unknown> = { purpose };
  if (options.summary) {
    meta["summary"] = options.summary;
  }
  if (options.effects && options.effects.length > 0) {
    meta["effects"] = options.effects.map((e) => ({
      id: e.id,
      title: e.title,
      description: e.description ?? "",
      rev: e.rev,
    }));
  }
  if (options.action) {
    meta["action"] = descriptorToDict(options.action);
    meta["action_digest"] = await descriptorDigest(options.action);
  }
  if (options.preview) {
    checkPreviewBinding(
      options.preview,
      typeof meta["action_digest"] === "string" ? meta["action_digest"] : null,
    );
    meta["preview"] = previewToDict(options.preview);
  }

  if (options.ask) {
    meta["ask"] = askToDict(options.ask);
  }

  const session: DeviceSession = {
    deviceHash: await sha256Hex(deviceCode),
    linkHash,
    userCode,
    clientId: options.clientId,
    scope: options.scope,
    resource: options.resource,
    state: DeviceState.WAITING,
    seatHash: null,
    until: now + policy.expiresIn,
    interval: policy.interval,
    slowerIntervalStep: policy.slowerIntervalStep,
    polledAt: null,
    answeredAt: null,
    approvedPayload: null,
    meta,
  };

  await store.create(session);

  const response: DeviceAuthorizationResponse = {
    device_code: deviceCode,
    verification_uri: options.verificationUri,
    expires_in: policy.expiresIn,
    interval: policy.interval,
    purpose,
  };

  if (policy.linkMode !== "none") {
    const sep = options.verificationUri.includes("?") ? "&" : "?";
    const qs = new URLSearchParams({ [DEFAULTS.query_param]: linkSecret }).toString();
    response.verification_uri_complete = `${options.verificationUri}${sep}${qs}`;
  }
  if (policy.codeMode !== "none") {
    response.user_code = userCode;
  }
  if (options.action) {
    (response as { action_digest?: string }).action_digest = meta["action_digest"] as string;
  }

  if (options.ask) {
    response.kind = "ask";
  }

  return { deviceCode, linkSecret, response, session };
}

/**
 * A browser opened the verification link. Returns a seat secret or null.
 */
export async function openLink(
  store: DeviceStore,
  policy: Policy,
  linkSecret: string,
  now?: number,
): Promise<string | null> {
  if (policy.linkMode === "none" || !linkSecret) {
    return null;
  }
  const ts = now ?? currentTimestamp();
  const linkHash = await sha256Hex(linkSecret);
  const seat = randomToken(policy.seatPrefix, DEFAULTS.seat_bytes);
  const seatHash = await sha256Hex(seat);
  const singleUse = policy.linkMode === "single_use";

  if (typeof store.consumeLink === "function") {
    const ok = await store.consumeLink(linkHash, seatHash, ts, singleUse);
    return ok ? seat : null;
  }

  const session = await store.getByLinkHash(linkHash);
  if (!session || session.state !== DeviceState.WAITING || session.until <= ts) {
    return null;
  }
  session.seatHash = seatHash;
  if (singleUse) {
    session.linkHash = null;
  }
  const updated = await store.update(session);
  if (updated === false) {
    return null;
  }
  return seat;
}

/**
 * Return the session bound to this browser seat, if still waiting and unexpired.
 */
export async function getSeated(
  store: DeviceStore,
  seat: string,
  now?: number,
): Promise<DeviceSession | null> {
  if (!seat) {
    return null;
  }
  const ts = now ?? currentTimestamp();
  const session = await store.getBySeatHash(await sha256Hex(seat));
  if (!session || session.state !== DeviceState.WAITING || session.until <= ts) {
    return null;
  }
  return session;
}

/**
 * Look up a waiting, unexpired session by user code (case/whitespace/hyphen-insensitive).
 */
export async function findByCode(
  store: DeviceStore,
  userCode: string,
  now?: number,
): Promise<DeviceSession | null> {
  const normalized = normalizeUserCode(userCode);
  if (!normalized || typeof store.getByUserCode !== "function") {
    return null;
  }
  const ts = now ?? currentTimestamp();
  const session = await store.getByUserCode(normalized);
  if (
    !session ||
    session.state !== DeviceState.WAITING ||
    session.until <= ts ||
    !constantTimeEqual(normalized, normalizeUserCode(session.userCode))
  ) {
    return null;
  }
  return session;
}

/**
 * Atomically transition a waiting, unexpired session to approved or denied.
 * Burns both seatHash and linkHash on decision.
 */
export async function decide(
  store: DeviceStore,
  session: DeviceSession,
  state: Extract<SessionState, "approved" | "denied">,
  payload: GrantToken | null = null,
  now?: number,
): Promise<boolean> {
  const ts = now ?? currentTimestamp();
  const resolvedPayload = state === DeviceState.APPROVED ? payload : null;

  if (typeof store.decide === "function") {
    const ok = Boolean(await store.decide(session.deviceHash, state, ts, resolvedPayload));
    if (ok) {
      session.state = state;
      session.answeredAt = ts;
      session.seatHash = null;
      session.linkHash = null;
      session.approvedPayload = resolvedPayload;
    }
    return ok;
  }

  const current = await store.getByDeviceHash(session.deviceHash);
  if (!current || current.state !== DeviceState.WAITING || current.until <= ts) {
    return false;
  }
  current.state = state;
  current.answeredAt = ts;
  current.seatHash = null;
  current.linkHash = null;
  current.approvedPayload = resolvedPayload;
  const updated = await store.update(current);
  if (updated === false) {
    return false;
  }
  session.state = state;
  session.answeredAt = ts;
  session.seatHash = null;
  session.linkHash = null;
  session.approvedPayload = resolvedPayload;
  return true;
}

/**
 * Atomically approve a waiting, unexpired session.
 */
export async function approve(
  store: DeviceStore,
  session: DeviceSession,
  payload: GrantToken | null = null,
  now?: number,
): Promise<boolean> {
  return decide(store, session, DeviceState.APPROVED, payload, now);
}

/**
 * Validate and record the human's answer to an `ask` session.
 * Throws AskError for a malformed or oversized answer (session stays waiting).
 */
export async function answer(
  store: DeviceStore,
  session: DeviceSession,
  rawAnswer: unknown,
  now?: number,
): Promise<boolean> {
  const spec = getSessionAsk(session);
  if (!spec) {
    throw new AskError("session is not an ask session");
  }
  return approve(store, session, { answer: validateAnswer(spec, rawAnswer) }, now);
}

/**
 * Atomically deny a waiting, unexpired session (also burns seat and link).
 */
export async function deny(
  store: DeviceStore,
  session: DeviceSession,
  now?: number,
): Promise<boolean> {
  return decide(store, session, DeviceState.DENIED, null, now);
}

/**
 * Record a failed user_code attempt on a seated session.
 * Returns true if the session is now locked out (and denied/burned).
 */
export async function recordSessionCodeFailure(
  store: DeviceStore,
  session: DeviceSession,
  maxAttempts: number = DEFAULTS.max_code_attempts,
  now?: number,
): Promise<boolean> {
  const ts = now ?? currentTimestamp();
  if (typeof store.incrementAttempts === "function") {
    return Boolean(await store.incrementAttempts(session.deviceHash, maxAttempts, ts));
  }

  const current = await store.getByDeviceHash(session.deviceHash);
  if (!current || current.state !== DeviceState.WAITING || current.until <= ts) {
    return true;
  }
  const prev = typeof current.meta["code_attempts"] === "number" ? current.meta["code_attempts"] : 0;
  const next = prev + 1;
  if (next >= maxAttempts) {
    await deny(store, current, ts);
    return true;
  }
  current.meta["code_attempts"] = next;
  await store.update(current);
  return false;
}

/**
 * Poll for the result of a device authorization session.
 */
export async function poll(
  store: DeviceStore,
  deviceCode: string,
  clientId: string,
  now?: number,
): Promise<PollResult> {
  if (!deviceCode || !clientId) {
    return { status: "invalid_grant" };
  }
  const ts = now ?? currentTimestamp();
  const deviceHash = await sha256Hex(deviceCode);
  const session = await store.getByDeviceHash(deviceHash);

  if (!session || !constantTimeEqual(session.clientId, clientId)) {
    // Never reveal existence of or mutate another client's session.
    return { status: "invalid_grant" };
  }

  if (session.until <= ts) {
    const deleted = await store.delete(session);
    return deleted === false ? { status: "invalid_grant" } : { status: "expired" };
  }

  if (session.state === DeviceState.DENIED) {
    const deleted = await store.delete(session);
    return deleted === false ? { status: "invalid_grant" } : { status: "denied" };
  }

  if (session.state === DeviceState.APPROVED) {
    const deleted = await store.delete(session);
    return deleted === false
      ? { status: "invalid_grant" }
      : { status: "approved", session, payload: session.approvedPayload };
  }

  // WAITING
  if (session.polledAt !== null && ts - session.polledAt < session.interval) {
    session.interval += session.slowerIntervalStep;
    session.polledAt = Math.max(session.polledAt, ts);
    const updated = await store.update(session);
    return updated === false
      ? { status: "invalid_grant" }
      : { status: "slow_down", interval: session.interval };
  }

  session.polledAt = ts;
  const updated = await store.update(session);
  return updated === false ? { status: "invalid_grant" } : { status: "pending" };
}

function sessionActionDigest(session: DeviceSession): string | null {
  const digest = session.meta["action_digest"];
  return typeof digest === "string" && digest.length > 0 ? digest : null;
}

/**
 * Check that an approved session is bound to exactly this action.
 * Returns false when the session has no binding, the descriptor is expired,
 * or any bound field differs (constant-time digest comparison).
 */
export async function verifyAction(
  session: DeviceSession,
  action: ActionDescriptor,
  now?: number,
): Promise<boolean> {
  const expected = sessionActionDigest(session);
  if (expected === null) {
    return false;
  }
  if (descriptorIsExpired(action, now)) {
    return false;
  }
  return digestsMatch(expected, await descriptorDigest(action));
}

/**
 * Poll and consume an approved grant, verifying exact action binding.
 *
 * Behaves like `poll` for unbound sessions. When the session was started with
 * an action descriptor, the caller MUST present the same action: a digest
 * mismatch yields `action_mismatch` and the approval is consumed (fail
 * closed) so it cannot be replayed against a mutated action.
 */
export async function consume(
  store: DeviceStore,
  deviceCode: string,
  clientId: string,
  action?: ActionDescriptor | Record<string, unknown>,
  now?: number,
): Promise<PollResult> {
  const ts = now ?? currentTimestamp();
  const descriptor = action !== undefined ? descriptorFromDict(action) : undefined;
  const result = await poll(store, deviceCode, clientId, ts);
  if (result.status !== "approved") {
    return result;
  }
  const expected = sessionActionDigest(result.session);
  if (expected === null) {
    // Unbound session: legacy behavior, consumption already atomic via poll().
    return result;
  }
  if (descriptor === undefined || descriptorIsExpired(descriptor, ts)) {
    return { status: "action_mismatch", expectedDigest: expected, actualDigest: null };
  }
  const actual = await descriptorDigest(descriptor);
  if (!digestsMatch(expected, actual)) {
    return { status: "action_mismatch", expectedDigest: expected, actualDigest: actual };
  }
  return result;
}
