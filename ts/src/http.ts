/**
 * Web-Standard Fetch API (Request / Response) HTTP handler for TapGrant.
 * Zero runtime dependencies; works in Node 22+, Bun, Deno, Cloudflare Workers,
 * Next.js App Router, Hono, and Express/Fastify fetch adapters.
 */

import {
  DEFAULTS,
  ENDPOINTS,
  GRANT_PURPOSES,
  PROTOCOL_VERSION,
  SECURITY_HEADERS,
  type ErrorCode,
  type GrantPurpose,
} from "./spec.ts";
import {
  DeviceState,
  ERROR_STATUS_CODES,
  Policy,
  getSessionAsk,
  StoreFullError,
  normalizeEffect,
  type ApprovalContext,
  type DeviceSession,
  type Effect,
  type GrantToken,
  type PageDetails,
} from "./models.ts";
import {
  answer,
  approve,
  constantTimeEqual,
  currentTimestamp,
  deny,
  getSeated,
  normalizeUserCode,
  openLink,
  poll,
  recordSessionCodeFailure,
  sha256Hex,
  startDevice,
} from "./core.ts";
import {
  createAuditEvent,
  emitAuditEvent,
  type AuditEventType,
  type EventSink,
} from "./events.ts";
import { AskError, askFromDict, validateAnswer, type AskSpec } from "./ask.ts";
import {
  renderApprovalPage,
  renderApprovedPage,
  renderDeniedPage,
  renderNeedsLoginPage,
  renderOpenLinkPage,
} from "./page.ts";
import type { DeviceStore, MaybePromise } from "./store.ts";

export const MAX_CLIENT_ID_LEN = 256;
export const MAX_SCOPE_LEN = 1024;
export const MAX_RESOURCE_LEN = 2048;
export const CODE_FAILURE_WINDOW_S = 300;
export const MAX_TRACKED_CODE_FAILURES = 10_000;
export const EXPIRE_SWEEP_INTERVAL_S = 60;

const JSON_SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": SECURITY_HEADERS["Cache-Control"],
  Pragma: SECURITY_HEADERS["Pragma"],
  "Referrer-Policy": SECURITY_HEADERS["Referrer-Policy"],
  "X-Frame-Options": SECURITY_HEADERS["X-Frame-Options"],
  "X-Content-Type-Options": SECURITY_HEADERS["X-Content-Type-Options"],
};

const HTML_SECURITY_HEADERS: Record<string, string> = {
  ...SECURITY_HEADERS,
};

const PLAIN_SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": SECURITY_HEADERS["Cache-Control"],
  Pragma: SECURITY_HEADERS["Pragma"],
  "Referrer-Policy": SECURITY_HEADERS["Referrer-Policy"],
  "X-Frame-Options": SECURITY_HEADERS["X-Frame-Options"],
  "X-Content-Type-Options": SECURITY_HEADERS["X-Content-Type-Options"],
};

export interface PersonIdentity {
  id: string;
  data?: Record<string, unknown>;
}

export type GetPersonFn = (request: Request) => MaybePromise<PersonIdentity | null>;
export type OnApproveFn = (
  session: DeviceSession,
  context: ApprovalContext,
) => MaybePromise<GrantToken | null | void>;
export type RenderPageFn = (details: PageDetails) => string;

export interface TapGrantOptions {
  store: DeviceStore;
  policy?: Policy;
  verificationUri: string;
  onApprove: OnApproveFn;
  getPerson: GetPersonFn;
  renderPage?: RenderPageFn;
  prefix?: string;
  cookieName?: string;
  cookieMaxAge?: number;
  cookiePath?: string;
  cookieSecure?: boolean;
  maxCodeAttempts?: number;
  loginUrl?: string;
  now?: () => number;
  /** Sink errors propagate; already-persisted authorization state is not rolled back. */
  eventSink?: EventSink;
}

interface ParsedBody {
  fields: Record<string, string>;
  multi: Record<string, string[]>;
  rawJson: Record<string, unknown> | null;
}

function isPrintable(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim();
  if (!trimmed || trimmed === "/") {
    return "";
  }
  const withLead = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLead.replace(/\/+$/, "");
}

function inferPrefixFromUri(verificationUri: string): string {
  try {
    const pathname = new URL(verificationUri).pathname.replace(/\/+$/, "");
    const suffix = ENDPOINTS.connect.path;
    if (pathname.endsWith(suffix)) {
      return normalizePrefix(pathname.slice(0, pathname.length - suffix.length));
    }
    return "";
  } catch {
    return "";
  }
}

function extractPathFromUri(verificationUri: string, fallback: string): string {
  try {
    const pathname = new URL(verificationUri).pathname.replace(/\/+$/, "");
    return pathname || fallback;
  } catch {
    return fallback;
  }
}

async function parseRequestBody(request: Request): Promise<ParsedBody | null> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  let text: string;
  try {
    text = await request.text();
  } catch {
    return null;
  }

  if (contentType.includes("application/json")) {
    if (!text.trim()) {
      return { fields: {}, multi: {}, rawJson: {} };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string") {
        fields[k] = v;
      }
    }
    return { fields, multi: {}, rawJson: obj };
  }

  // Default to application/x-www-form-urlencoded (RFC 8628 standard).
  const params = new URLSearchParams(text);
  const counts = new Map<string, number>();
  const fields: Record<string, string> = {};
  const multi: Record<string, string[]> = {};
  for (const [k, v] of params.entries()) {
    (multi[k] ??= []).push(v);
    const c = (counts.get(k) ?? 0) + 1;
    counts.set(k, c);
    if (c === 1) {
      fields[k] = v;
    } else {
      // Reject duplicate parameters by clearing ambiguous values.
      delete fields[k];
    }
  }
  return { fields, multi, rawJson: null };
}

/**
 * Plug-and-play device authorization HTTP component using Web Standard Request/Response.
 */
export class TapGrant {
  readonly store: DeviceStore;
  readonly policy: Policy;
  readonly verificationUri: string;
  readonly onApprove: OnApproveFn;
  readonly getPerson: GetPersonFn;
  readonly renderPage: RenderPageFn;
  readonly prefix: string;
  readonly connectPath: string;
  readonly cookieName: string;
  readonly cookieMaxAge: number;
  readonly cookiePath: string;
  readonly cookieSecure: boolean;
  readonly maxCodeAttempts: number;
  readonly loginUrl: string | undefined;
  readonly eventSink: EventSink | undefined;
  private readonly nowFn: () => number;

  private readonly inFlight = new Set<string>();
  private readonly codeFailures = new Map<string, number[]>();
  private lastExpireAt = 0;

  constructor(options: TapGrantOptions) {
    this.store = options.store;
    this.policy = options.policy ?? Policy.default();
    this.verificationUri = options.verificationUri.replace(/\/+$/, "");
    this.onApprove = options.onApprove;
    this.getPerson = options.getPerson;
    this.renderPage = options.renderPage ?? renderApprovalPage;
    this.prefix =
      options.prefix !== undefined
        ? normalizePrefix(options.prefix)
        : inferPrefixFromUri(this.verificationUri);
    this.connectPath = extractPathFromUri(
      this.verificationUri,
      `${this.prefix}${ENDPOINTS.connect.path}`,
    );
    this.cookieName = options.cookieName ?? DEFAULTS.cookie_name;
    this.cookieMaxAge = options.cookieMaxAge ?? this.policy.expiresIn;
    this.cookiePath = options.cookiePath ?? "/";
    this.cookieSecure = options.cookieSecure ?? true;
    this.maxCodeAttempts = Math.max(1, options.maxCodeAttempts ?? DEFAULTS.max_code_attempts);
    this.loginUrl = options.loginUrl || undefined;
    this.eventSink = options.eventSink;
    this.nowFn = options.now ?? currentTimestamp;
  }

  private async correlationId(session: DeviceSession, persist = true): Promise<string> {
    const saved = session.meta["correlation_id"];
    if (typeof saved === "string") {
      return saved;
    }
    const correlationId = crypto.randomUUID();
    session.meta["correlation_id"] = correlationId;
    if (persist) {
      const updated = await this.store.update(session);
      if (updated === false) {
        throw new Error("could not persist audit correlation id");
      }
    }
    return correlationId;
  }

  private eventAttributes(session: DeviceSession): Record<string, string> {
    const digest = session.meta["action_digest"];
    return typeof digest === "string" ? { action_digest: digest } : {};
  }

  private async emit(
    eventType: AuditEventType,
    session: DeviceSession,
    attributes: Record<string, string | number> = {},
    persistCorrelation = true,
  ): Promise<void> {
    if (!this.eventSink) {
      return;
    }
    await emitAuditEvent(
      createAuditEvent(eventType, {
        correlationId: await this.correlationId(session, persistCorrelation),
        attributes,
      }),
      this.eventSink,
    );
  }

  private now(): number {
    return this.nowFn();
  }

  private formatCookie(value: string = "", maxAge?: number): string {
    const secureAttr = this.cookieSecure ? "; Secure" : "";
    if (!value) {
      return `${this.cookieName}=; Path=${this.cookiePath}; Max-Age=0; HttpOnly${secureAttr}; SameSite=Lax`;
    }
    const age = maxAge ?? this.cookieMaxAge;
    return `${this.cookieName}=${value}; Path=${this.cookiePath}; Max-Age=${age}; HttpOnly${secureAttr}; SameSite=Lax`;
  }

  private extractSeatCookie(request: Request): string {
    const raw = request.headers.get("cookie") ?? "";
    if (!raw) {
      return "";
    }
    const found: string[] = [];
    for (const part of raw.split(";")) {
      const trimmed = part.trim();
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) {
        continue;
      }
      const name = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      if (name === this.cookieName) {
        found.push(value);
      }
    }
    if (found.length !== 1 || found[0]!.length > 128) {
      return "";
    }
    return found[0]!;
  }

  private jsonResponse(
    body: Record<string, unknown>,
    status: number = 200,
    extraHeaders?: Record<string, string>,
  ): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        ...JSON_SECURITY_HEADERS,
        ...extraHeaders,
      },
    });
  }

  private jsonError(error: ErrorCode, description: string, status?: number): Response {
    return this.jsonResponse(
      { error, error_description: description },
      status ?? ERROR_STATUS_CODES[error],
    );
  }

  private htmlResponse(
    html: string,
    status: number = 200,
    extraHeaders?: Record<string, string>,
  ): Response {
    return new Response(html, {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        ...HTML_SECURITY_HEADERS,
        ...extraHeaders,
      },
    });
  }

  private plainResponse(
    text: string,
    status: number = 200,
    extraHeaders?: Record<string, string>,
  ): Response {
    return new Response(text, {
      status,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        ...PLAIN_SECURITY_HEADERS,
        ...extraHeaders,
      },
    });
  }

  private async maybeExpire(nowTs: number): Promise<void> {
    if (!this.eventSink && nowTs - this.lastExpireAt < EXPIRE_SWEEP_INTERVAL_S) {
      return;
    }
    this.lastExpireAt = nowTs;
    if (this.eventSink && this.store.expireOldWithSessions) {
      const expired = await this.store.expireOldWithSessions(nowTs);
      for (const session of expired) {
        if (session.state !== DeviceState.DENIED) {
          await this.emit(
            "approval_expired",
            session,
            this.eventAttributes(session),
            false,
          );
        }
      }
    } else {
      await this.store.expireOld(nowTs);
    }
  }

  private isPersonCodeLocked(personId: string, nowTs: number): boolean {
    const cutoff = nowTs - CODE_FAILURE_WINDOW_S;
    const recent = (this.codeFailures.get(personId) ?? []).filter((t) => t > cutoff);
    if (recent.length > 0) {
      this.codeFailures.set(personId, recent);
    } else {
      this.codeFailures.delete(personId);
    }
    return recent.length >= this.maxCodeAttempts;
  }

  private recordPersonCodeFailure(personId: string, nowTs: number): boolean {
    const cutoff = nowTs - CODE_FAILURE_WINDOW_S;
    if (
      this.codeFailures.size >= MAX_TRACKED_CODE_FAILURES &&
      !this.codeFailures.has(personId)
    ) {
      for (const [k, ts] of this.codeFailures.entries()) {
        if (!ts.some((t) => t > cutoff)) {
          this.codeFailures.delete(k);
        }
      }
      if (this.codeFailures.size >= MAX_TRACKED_CODE_FAILURES) {
        const oldest = this.codeFailures.keys().next().value;
        if (oldest !== undefined) {
          this.codeFailures.delete(oldest);
        }
      }
    }
    const recent = (this.codeFailures.get(personId) ?? []).filter((t) => t > cutoff);
    recent.push(nowTs);
    this.codeFailures.set(personId, recent);
    return recent.length >= this.maxCodeAttempts;
  }

  /**
   * Dispatch a Web-Standard Request to the matching TapGrant endpoint.
   */
  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method.toUpperCase();

    const healthPath = ENDPOINTS.health.path;
    const devicePath = `${this.prefix}${ENDPOINTS.device.path}`;
    const connectPath = `${this.prefix}${ENDPOINTS.connect.path}`;
    const tokenPath = `${this.prefix}${ENDPOINTS.token.path}`;

    if (path === healthPath && (method === "GET" || method === "HEAD")) {
      return this.jsonResponse({ ok: true, version: PROTOCOL_VERSION }, 200);
    }

    if (path === devicePath && method === "POST") {
      return this.handleDevice(request);
    }

    if (path === connectPath) {
      if (method === "GET") {
        return this.handleConnectGet(request);
      }
      if (method === "POST") {
        return this.handleConnectPost(request);
      }
    }

    if (path === tokenPath && method === "POST") {
      return this.handleToken(request);
    }

    return this.plainResponse("not found", 404);
  }

  /**
   * Handle POST /device — start a new device authorization session.
   */
  async handleDevice(request: Request): Promise<Response> {
    const parsed = await parseRequestBody(request);
    if (!parsed) {
      return this.jsonError("invalid_request", "malformed request body");
    }

    const clientId = parsed.fields["client_id"] ?? "";
    const scope = parsed.fields["scope"] || "read";
    const resource = parsed.fields["resource"] ?? "";

    if (!clientId) {
      return this.jsonError("invalid_request", "client_id is required");
    }
    if (!resource) {
      return this.jsonError("invalid_request", "resource is required");
    }
    if (clientId.length > MAX_CLIENT_ID_LEN || !isPrintable(clientId)) {
      return this.jsonError("invalid_request", "invalid client_id");
    }
    if (scope.length > MAX_SCOPE_LEN || !isPrintable(scope)) {
      return this.jsonError("invalid_scope", "invalid scope");
    }
    if (resource.length > MAX_RESOURCE_LEN || !isPrintable(resource)) {
      return this.jsonError("invalid_target", "invalid resource");
    }

    const rawPurpose = parsed.fields["purpose"];
    const purpose: GrantPurpose =
      rawPurpose && (GRANT_PURPOSES as readonly string[]).includes(rawPurpose)
        ? (rawPurpose as GrantPurpose)
        : "connect";
    const summary = parsed.fields["summary"] || undefined;

    let effects: Effect[] | undefined;
    if (parsed.rawJson && Array.isArray(parsed.rawJson["effects"])) {
      effects = [];
      for (const item of parsed.rawJson["effects"]) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          effects.push(normalizeEffect(item as Record<string, unknown>));
        }
      }
    }

    let ask: AskSpec | undefined;
    const rawAsk = parsed.rawJson?.["ask"] ?? undefined;
    let askInput: unknown = rawAsk;
    if (askInput === undefined && parsed.fields["ask"]) {
      try {
        askInput = JSON.parse(parsed.fields["ask"]);
      } catch {
        return this.jsonError("invalid_request", "ask must be valid JSON");
      }
    }
    if (askInput !== undefined && askInput !== null) {
      try {
        ask = askFromDict(askInput);
      } catch (err) {
        if (err instanceof AskError) {
          return this.jsonError("invalid_request", err.message);
        }
        throw err;
      }
    }

    const nowTs = this.now();
    await this.maybeExpire(nowTs);

    let issued: Awaited<ReturnType<typeof startDevice>>;
    try {
      issued = await startDevice(this.store, this.policy, {
        clientId,
        scope,
        resource,
        verificationUri: this.verificationUri,
        now: nowTs,
        purpose,
        summary,
        effects,
        ask,
      });
    } catch (err) {
      if (err instanceof StoreFullError) {
        return this.jsonError("slow_down", "too many active device sessions");
      }
      throw err;
    }
    if (this.eventSink) {
      await this.emit("session_created", issued.session, { purpose });
      await this.emit("approval_requested", issued.session, { purpose });
    }
    return this.jsonResponse(issued.response as unknown as Record<string, unknown>, 200);
  }

  private buildLoginRedirectLocation(): string {
    const template = this.loginUrl!;
    const encodedNext = encodeURIComponent(this.connectPath);
    if (template.includes("{next}")) {
      return template.replaceAll("{next}", encodedNext);
    }
    const sep = template.includes("?") ? "&" : "?";
    return `${template}${sep}next=${encodedNext}`;
  }

  private needsLoginResponse(): Response {
    if (this.loginUrl) {
      return new Response("", {
        status: 303,
        headers: {
          Location: this.buildLoginRedirectLocation(),
          ...PLAIN_SECURITY_HEADERS,
        },
      });
    }
    return this.htmlResponse(renderNeedsLoginPage(this.verificationUri), 403);
  }

  /**
   * Handle GET /connect — consume single-use link (303 + seat cookie) or render approval page.
   */
  async handleConnectGet(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const nowTs = this.now();
    const queryParam = DEFAULTS.query_param;

    if (url.searchParams.has(queryParam)) {
      const secrets = url.searchParams.getAll(queryParam);
      if (secrets.length !== 1) {
        return this.plainResponse("gone", 410);
      }
      const seat = await openLink(this.store, this.policy, secrets[0]!, nowTs);
      if (seat === null) {
        return this.plainResponse("gone", 410);
      }
      return new Response("", {
        status: 303,
        headers: {
          Location: this.verificationUri,
          "Set-Cookie": this.formatCookie(seat),
          ...PLAIN_SECURITY_HEADERS,
        },
      });
    }

    const seat = this.extractSeatCookie(request);
    const session = seat ? await getSeated(this.store, seat, nowTs) : null;

    if (!session) {
      if (this.policy.codeMode === "type_in" && this.policy.linkMode === "none") {
        const person = await this.getPerson(request);
        if (!person) {
          return this.needsLoginResponse();
        }
        const placeholder: DeviceSession = {
          deviceHash: "",
          linkHash: null,
          userCode: "",
          clientId: "",
          scope: "",
          resource: "",
          state: DeviceState.WAITING,
          seatHash: null,
          until: 0,
          interval: this.policy.interval,
          slowerIntervalStep: this.policy.slowerIntervalStep,
          polledAt: null,
          answeredAt: null,
          approvedPayload: null,
          meta: { purpose: "connect" },
        };
        const html = this.renderPage({
          session: placeholder,
          personId: person.id,
          personData: person.data ?? {},
          codeMode: "type_in",
          formAction: this.connectPath,
        });
        return this.htmlResponse(html, 200);
      }
      return this.htmlResponse(renderOpenLinkPage(this.verificationUri), 200);
    }

    const person = await this.getPerson(request);
    if (!person) {
      return this.needsLoginResponse();
    }

    const html = this.renderPage({
      session,
      personId: person.id,
      personData: person.data ?? {},
      codeMode: this.policy.codeMode,
      formAction: this.connectPath,
    });
    await this.emit("approval_viewed", session);
    return this.htmlResponse(html, 200);
  }

  /**
   * Handle POST /connect — process user approval or denial with seat / code verification.
   */
  async handleConnectPost(request: Request): Promise<Response> {
    const parsed = await parseRequestBody(request);
    if (!parsed) {
      return this.plainResponse("invalid request body", 400);
    }

    const nowTs = this.now();
    const typeInUnlinked =
      this.policy.codeMode === "type_in" && this.policy.linkMode === "none";

    let session: DeviceSession | null = null;
    let person: PersonIdentity | null = null;
    let choice = "";

    if (typeInUnlinked) {
      person = await this.getPerson(request);
      if (!person) {
        return this.plainResponse("login required", 403);
      }
      choice = parsed.fields["choice"] ?? "";
      if (choice !== "yes" && choice !== "no" && choice !== "answer") {
        return this.plainResponse("choice must be yes or no", 400);
      }
      if (this.isPersonCodeLocked(person.id, nowTs)) {
        return this.plainResponse("too many failed user code attempts", 429);
      }
      const entered = normalizeUserCode(parsed.fields["user_code"] ?? "");
      const found =
        entered && typeof this.store.getByUserCode === "function"
          ? await this.store.getByUserCode(entered)
          : null;
      if (
        !found ||
        found.state !== DeviceState.WAITING ||
        found.until <= nowTs ||
        !constantTimeEqual(entered, normalizeUserCode(found.userCode))
      ) {
        const locked = this.recordPersonCodeFailure(person.id, nowTs);
        if (locked) {
          return this.plainResponse("too many failed user code attempts", 429);
        }
        return this.plainResponse("user code does not match", 400);
      }
      session = found;
    } else {
      const seat = this.extractSeatCookie(request);
      session = seat ? await getSeated(this.store, seat, nowTs) : null;
      if (!session) {
        return this.plainResponse("session expired", 409);
      }
      person = await this.getPerson(request);
      if (!person) {
        return this.plainResponse("login required", 403);
      }
      choice = parsed.fields["choice"] ?? "";
      if (choice !== "yes" && choice !== "no" && choice !== "answer") {
        return this.plainResponse("choice must be yes or no", 400);
      }
      if (this.policy.codeMode === "type_in") {
        const entered = normalizeUserCode(parsed.fields["user_code"] ?? "");
        const expected = normalizeUserCode(session.userCode);
        if (!entered || !constantTimeEqual(entered, expected)) {
          const locked = await recordSessionCodeFailure(
            this.store,
            session,
            this.maxCodeAttempts,
            nowTs,
          );
          if (locked) {
            const deniedSession = await this.store.getByDeviceHash(session.deviceHash);
            if (deniedSession?.state === DeviceState.DENIED) {
              await this.emit(
                "approval_denied",
                deniedSession,
                this.eventAttributes(deniedSession),
              );
            }
            return this.plainResponse("too many failed user code attempts", 429, {
              "Set-Cookie": this.formatCookie(""),
            });
          }
          return this.plainResponse("user code does not match", 400);
        }
      }
    }

    const askSpec = getSessionAsk(session);
    if ((askSpec === null) === (choice === "answer")) {
      return this.plainResponse("choice does not match request kind", 400);
    }
    let rawAnswer: Record<string, unknown> | null = null;
    if (askSpec !== null && choice === "answer") {
      rawAnswer = askSpec.free_text
        ? { text: parsed.fields["text"] ?? "" }
        : { selected: parsed.multi["selected"] ?? [] };
      try {
        validateAnswer(askSpec, rawAnswer);
      } catch (err) {
        if (err instanceof AskError) {
          return this.plainResponse(err.message, 400);
        }
        throw err;
      }
    }

    const deviceHash = session.deviceHash;
    if (this.inFlight.has(deviceHash)) {
      return this.plainResponse("session expired", 409);
    }
    this.inFlight.add(deviceHash);

    try {
      if (choice === "no") {
        const ok = await deny(this.store, session, nowTs);
        if (!ok) {
          return this.plainResponse("session expired", 409, {
            "Set-Cookie": this.formatCookie(""),
          });
        }
        await this.emit("approval_denied", session, this.eventAttributes(session));
        return this.htmlResponse(renderDeniedPage(), 200, {
          "Set-Cookie": this.formatCookie(""),
        });
      }

      // Re-check session is still waiting before invoking onApprove side effects.
      const current = await this.store.getByDeviceHash(deviceHash);
      if (!current || current.state !== DeviceState.WAITING || current.until <= nowTs) {
        return this.plainResponse("session expired", 409, {
          "Set-Cookie": this.formatCookie(""),
        });
      }

      let ok: boolean;
      if (rawAnswer !== null) {
        ok = await answer(this.store, current, rawAnswer, nowTs);
      } else {
        const payload = await this.onApprove(current, {
          session: current,
          personId: person.id,
          personData: person.data ?? {},
        });
        const mergedPayload: GrantToken = {
          person_id: person.id,
          ...(payload ?? {}),
        };
        ok = await approve(this.store, current, mergedPayload, nowTs);
      }
      if (!ok) {
        return this.plainResponse("session expired", 409, {
          "Set-Cookie": this.formatCookie(""),
        });
      }

      await this.emit("approval_granted", current, this.eventAttributes(current));
      return this.htmlResponse(renderApprovedPage(current), 200, {
        "Set-Cookie": this.formatCookie(""),
      });
    } finally {
      this.inFlight.delete(deviceHash);
    }
  }

  /**
   * Handle POST /token — poll for device authorization status and retrieve token once.
   */
  async handleToken(request: Request): Promise<Response> {
    const parsed = await parseRequestBody(request);
    if (!parsed) {
      return this.jsonError("invalid_request", "malformed request body");
    }

    const deviceCode = parsed.fields["device_code"] ?? "";
    const clientId = parsed.fields["client_id"] ?? "";
    if (!deviceCode || !clientId) {
      return this.jsonError("invalid_request", "device_code and client_id are required");
    }

    let auditSession: DeviceSession | null = null;
    if (this.eventSink) {
      const candidate = await this.store.getByDeviceHash(await sha256Hex(deviceCode));
      if (candidate && constantTimeEqual(candidate.clientId, clientId)) {
        await this.correlationId(candidate);
        auditSession = candidate;
      }
    }

    const result = await poll(this.store, deviceCode, clientId, this.now());
    if (auditSession) {
      if (result.status === "approved") {
        await this.emit("authorization_consumed", auditSession, {
          result: "consumed",
          ...this.eventAttributes(auditSession),
        });
      } else if (result.status === "expired") {
        await this.emit("approval_expired", auditSession, this.eventAttributes(auditSession));
        await this.emit("authorization_consumed", auditSession, {
          result: "rejected",
          ...this.eventAttributes(auditSession),
        });
      } else if (result.status === "denied") {
        await this.emit("authorization_consumed", auditSession, {
          result: "rejected",
          ...this.eventAttributes(auditSession),
        });
      }
    }
    switch (result.status) {
      case "approved":
        if (getSessionAsk(result.session) !== null) {
          return this.jsonResponse(
            {
              status: "answered",
              state: "answered",
              answer: result.payload?.["answer"] ?? null,
              answered_at: result.session.answeredAt,
            },
            200,
          );
        }
        return this.jsonResponse(
          { status: "approved", ...(result.payload ?? {}) },
          200,
        );
      case "denied":
        return this.jsonError("access_denied", "the person said no");
      case "expired":
        return this.jsonError("expired_token", "device code expired");
      case "invalid_grant":
        return this.jsonError("invalid_grant", "device code is invalid");
      case "slow_down":
        return this.jsonResponse(
          {
            error: "slow_down",
            error_description: `ask every ${result.interval} seconds`,
            interval: result.interval,
          },
          ERROR_STATUS_CODES.slow_down,
        );
      case "pending":
        return this.jsonError(
          "authorization_pending",
          "the person has not answered yet",
        );
    }
  }
}
