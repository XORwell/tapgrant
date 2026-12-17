/**
 * Real TapGrant browser engine wrapping ts/src/ (MemoryStore, Policy, TapGrant,
 * startDevice, openLink, getSeated, poll, decide, renderApprovalPage, sha256Hex, randomToken)
 * plus a BroadcastChannel bridge for genuine multi-tab sync.
 */

import {
  DEFAULTS,
  DeviceState,
  MemoryStore,
  REV_LABELS,
  TapGrant,
  decide,
  getSeated,
  getSessionEffects,
  getSessionPurpose,
  getSessionSummary,
  openLink,
  randomToken,
  renderApprovalPage,
  renderApprovedPage,
  renderDeniedPage,
  sha256Hex,
  type CodeMode,
  type DeviceAuthorizationResponse,
  type DeviceSession,
  type Effect,
  type GrantPurpose,
} from "../../ts/src/index.ts";
import { type DemoScenario, getScenarioById } from "./scenarios.ts";

export const DEMO_CHANNEL_NAME = "tapgrant-interactive-demo-v1";

export interface TraceEntry {
  id: number;
  time: string;
  direction: "agent" | "phone" | "server" | "sync" | "security";
  method: string;
  path: string;
  status?: number;
  label: string;
  detail?: Record<string, unknown> | string;
}

export interface SerializedCardView {
  sid: string;
  scenarioId: string;
  appName: string;
  appDomain: string;
  actorLabel: string;
  actorDetail: string;
  clientId: string;
  scope: string;
  resource: string;
  purpose: GrantPurpose;
  policyLabel: string;
  codeMode: CodeMode;
  userCode: string;
  summary: string;
  effects: Effect[];
  requireIrreversibleConfirm: boolean;
  until: number;
  person: { id: string; name: string; email: string } | null;
  rawHtml: string;
  securityHeaders: Record<string, string>;
}

export type PhoneOpenResult =
  | {
      kind: "card";
      seat: string;
      setCookieHeader: string;
      card: SerializedCardView;
    }
  | {
      kind: "login_required";
      seat: string;
      setCookieHeader: string;
      redirectLocation: string;
      appName: string;
      appDomain: string;
      sid: string;
    }
  | {
      kind: "gone";
      status: number;
      reason: string;
    };

export type PhoneDecideResult =
  | {
      kind: "approved" | "denied";
      status: number;
      rawHtml: string;
      clearCookieHeader: string;
      summary: string;
      clientId: string;
      scope: string;
      purpose: GrantPurpose;
    }
  | {
      kind: "error";
      status: number;
      reason: string;
    };

export interface StoreSnapshot {
  sessionCount: number;
  session: {
    deviceHash: string;
    linkHash: string | null;
    seatHash: string | null;
    userCode: string;
    clientId: string;
    state: string;
    until: number;
    interval: number;
    polledAt: number | null;
    answeredAt: number | null;
    hasApprovedPayload: boolean;
  } | null;
  lastApprovalHtml: string;
}

export interface ActiveSessionInfo {
  sid: string;
  scenario: DemoScenario;
  deviceCode: string;
  deviceHash: string;
  linkSecret: string;
  authResponse: DeviceAuthorizationResponse;
  verificationUri: string;
  linkConsumed: boolean;
  openedBy: "none" | "embedded" | "remote_tab";
  seat: string | null;
  state: "waiting" | "approved" | "denied" | "expired";
  tokenResponse: Record<string, unknown> | null;
  currentInterval: number;
  expiresAt: number;
}

export const DEMO_USER = {
  id: "usr_alex_rivera",
  name: "Alex Rivera",
  email: "alex.rivera@example.com",
} as const;

function formatTime(): string {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

function parseSeatFromSetCookie(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const prefix = `${DEFAULTS.cookie_name}=`;
  const parts = headerValue.split(";");
  const first = parts[0]?.trim() ?? "";
  if (!first.startsWith(prefix)) return null;
  const val = first.slice(prefix.length);
  return val.length > 0 ? val : null;
}

function headersToObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

export class TapGrantDemoEngine {
  private store: MemoryStore;
  private tg: TapGrant | null = null;
  private clockOffsetSec = 0;
  private traceSeq = 0;
  private lastApprovalHtml = "";
  public loginGateEnabled = false;
  public active: ActiveSessionInfo | null = null;
  public traces: TraceEntry[] = [];

  private readonly onUpdate: () => void;

  constructor(onUpdate: () => void) {
    this.onUpdate = onUpdate;
    this.store = new MemoryStore({ now: () => this.now() });
  }

  public now(): number {
    return Math.floor(Date.now() / 1000) + this.clockOffsetSec;
  }

  public remainingSeconds(): number {
    if (!this.active) return 0;
    return Math.max(0, this.active.expiresAt - this.now());
  }

  public setLoginGate(enabled: boolean): void {
    this.loginGateEnabled = enabled;
    this.pushTrace({
      direction: "security",
      method: "CONFIG",
      path: "loginUrl",
      label: enabled
        ? 'App Login Gate ON — loginUrl: "/login?next={next}" (simulates logged-out phone)'
        : "App Login Gate OFF — phone browser already signed in as Alex Rivera",
    });
    this.onUpdate();
  }

  public pushTrace(entry: Omit<TraceEntry, "id" | "time">): void {
    this.traces.push({
      id: ++this.traceSeq,
      time: formatTime(),
      ...entry,
    });
    if (this.traces.length > 80) {
      this.traces.shift();
    }
  }

  public clearTraces(): void {
    this.traces = [];
    this.onUpdate();
  }

  /**
   * Start a new real TapGrant authorization session via POST /oauth/device.
   */
  public async startScenario(scenarioId: string): Promise<ActiveSessionInfo> {
    const scenario = getScenarioById(scenarioId);
    this.clockOffsetSec = 0;
    this.lastApprovalHtml = "";
    this.store = new MemoryStore({ now: () => this.now() });

    const policy = scenario.createPolicy();
    const verificationUri = `https://${scenario.appDomain}/oauth/connect`;

    this.tg = new TapGrant({
      store: this.store,
      policy,
      verificationUri,
      prefix: "/oauth",
      cookieSecure: true,
      loginUrl: "/login?next={next}",
      now: () => this.now(),
      getPerson: (request: Request) => {
        const loggedInHeader = request.headers.get("x-demo-logged-in");
        if (this.loginGateEnabled && loggedInHeader !== "1") {
          return null;
        }
        return {
          id: DEMO_USER.id,
          data: { name: DEMO_USER.name, email: DEMO_USER.email },
        };
      },
      onApprove: async (session, ctx) => ({
        access_token: randomToken("tpo_", 24),
        grant_id: randomToken("tgg_", 10),
        scope: session.scope,
        resource: session.resource,
        approved_by: ctx.personData["email"] ?? ctx.personId,
        approved_at: new Date(this.now() * 1000).toISOString(),
        ...scenario.tokenExtras,
      }),
    });

    this.pushTrace({
      direction: "agent",
      method: "MCP/RPC",
      path: scenario.rpcToolName,
      label: `Agent invoked ${scenario.rpcToolName} → requesting TapGrant approval`,
      detail: scenario.rpcParams,
    });

    const reqBody = {
      client_id: scenario.clientId,
      scope: scenario.scope,
      resource: scenario.resource,
      purpose: scenario.purpose,
      summary: scenario.summary,
      effects: scenario.effects,
    };

    const req = new Request(`https://${scenario.appDomain}/oauth/device`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reqBody),
    });

    const res = await this.tg.handle(req);
    const data = (await res.json()) as DeviceAuthorizationResponse;

    const completeUrl = new URL(data.verification_uri_complete ?? verificationUri);
    const linkSecret = completeUrl.searchParams.get(DEFAULTS.query_param) ?? "";
    const deviceHash = await sha256Hex(data.device_code);
    const sid = randomToken("sid_", 6);

    this.active = {
      sid,
      scenario,
      deviceCode: data.device_code,
      deviceHash,
      linkSecret,
      authResponse: data,
      verificationUri,
      linkConsumed: false,
      openedBy: "none",
      seat: null,
      state: "waiting",
      tokenResponse: null,
      currentInterval: data.interval,
      expiresAt: this.now() + data.expires_in,
    };

    this.pushTrace({
      direction: "server",
      method: "POST",
      path: "/oauth/device",
      status: res.status,
      label: `Session created (${scenario.policyLabel})`,
      detail: {
        device_code: `${data.device_code.slice(0, 14)}… (${data.device_code.length} chars)`,
        ...(data.user_code ? { user_code: data.user_code } : {}),
        verification_uri_complete: `${verificationUri}?c=${linkSecret.slice(0, 12)}…`,
        expires_in: data.expires_in,
        interval: data.interval,
        purpose: data.purpose,
      },
    });

    this.onUpdate();
    return this.active;
  }

  /**
   * Burn the single-use verification link via core `openLink()` (real browsers strip forbidden
   * Fetch `Set-Cookie`/`Cookie` headers on `Request`/`Response`, so phone steps invoke the exact
   * same `@tapgrant/core` protocol state machine directly).
   */
  public async openPhoneLink(
    linkSecret: string,
    opts: { loggedIn: boolean; source: "embedded" | "remote_tab" },
  ): Promise<PhoneOpenResult> {
    if (!this.tg || !this.active) {
      return { kind: "gone", status: 410, reason: "No active authorization session." };
    }
    const sourceTag = opts.source === "remote_tab" ? "2nd Tab" : "Phone";

    const seat = await openLink(this.store, this.tg.policy, linkSecret, this.now());
    if (!seat) {
      this.pushTrace({
        direction: "security",
        method: "GET",
        path: "/oauth/connect?c=…",
        status: 410,
        label: `${sourceTag} link rejected (410 Gone) — single-use link already burned or expired!`,
      });
      this.onUpdate();
      return {
        kind: "gone",
        status: 410,
        reason: "410 Gone — This single-use verification link was already consumed or expired.",
      };
    }

    const setCookieHeader = `${DEFAULTS.cookie_name}=${seat}; Path=/oauth; Max-Age=${this.tg.policy.expiresIn}; HttpOnly; Secure; SameSite=Lax`;
    this.active.linkConsumed = true;
    this.active.openedBy = opts.source;
    this.active.seat = seat;

    this.pushTrace({
      direction: opts.source === "remote_tab" ? "sync" : "phone",
      method: "GET",
      path: "/oauth/connect?c=…",
      status: 303,
      label: `${sourceTag} burned single-use link → 303 + HttpOnly seat cookie`,
      detail: {
        Location: "/oauth/connect",
        "Set-Cookie": `${DEFAULTS.cookie_name}=${seat.slice(0, 12)}…; Path=/oauth; HttpOnly; SameSite=Lax`,
        linkHash_in_store: null,
      },
    });

    const result = await this.fetchSeatedView(seat, {
      loggedIn: opts.loggedIn,
      source: opts.source,
      setCookieHeader,
    });
    this.onUpdate();
    return result;
  }

  /**
   * Simulate GET /oauth/connect carrying the browser's tapgrant_seat cookie via core `getSeated()`.
   */
  public async fetchSeatedView(
    seat: string,
    opts: { loggedIn: boolean; source: "embedded" | "remote_tab"; setCookieHeader?: string },
  ): Promise<PhoneOpenResult> {
    if (!this.tg || !this.active) {
      return { kind: "gone", status: 410, reason: "Session no longer active." };
    }
    const sourceTag = opts.source === "remote_tab" ? "2nd Tab" : "Phone";

    const session = await getSeated(this.store, seat, this.now());
    if (!session || session.state !== DeviceState.WAITING) {
      return {
        kind: "gone",
        status: 409,
        reason: "Session already completed or expired.",
      };
    }

    if (this.loginGateEnabled && !opts.loggedIn) {
      const location = "/login?next=%2Foauth%2Fconnect";
      this.pushTrace({
        direction: "security",
        method: "GET",
        path: "/oauth/connect",
        status: 303,
        label: `${sourceTag} unauthenticated → loginUrl redirect (seat cookie preserved!)`,
        detail: {
          Location: location,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          seat_preserved: true,
        },
      });
      this.onUpdate();
      return {
        kind: "login_required",
        seat,
        setCookieHeader: opts.setCookieHeader ?? `${DEFAULTS.cookie_name}=${seat}`,
        redirectLocation: location,
        appName: this.active.scenario.appName,
        appDomain: this.active.scenario.appDomain,
        sid: this.active.sid,
      };
    }

    const html = renderApprovalPage({
      session,
      personData: { name: DEMO_USER.name, email: DEMO_USER.email },
      codeMode: this.tg.policy.codeMode,
      formAction: "/oauth/connect",
    });

    this.lastApprovalHtml = html;
    const secHeaders: Record<string, string> = {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      pragma: "no-cache",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'",
    };

    this.pushTrace({
      direction: opts.source === "remote_tab" ? "sync" : "phone",
      method: "GET",
      path: "/oauth/connect",
      status: 200,
      label: `${sourceTag} loaded TapGrant approval card (${getSessionPurpose(session)})`,
      detail: {
        person: DEMO_USER.email,
        code_mode: this.tg.policy.codeMode,
        effects_count: getSessionEffects(session).length,
        "X-Frame-Options": secHeaders["x-frame-options"],
        "Cache-Control": secHeaders["cache-control"],
      },
    });

    const card: SerializedCardView = {
      sid: this.active.sid,
      scenarioId: this.active.scenario.id,
      appName: this.active.scenario.appName,
      appDomain: this.active.scenario.appDomain,
      actorLabel: this.active.scenario.actorLabel,
      actorDetail: this.active.scenario.actorDetail,
      clientId: session.clientId,
      scope: session.scope,
      resource: session.resource,
      purpose: getSessionPurpose(session),
      policyLabel: this.active.scenario.policyLabel,
      codeMode: this.tg.policy.codeMode,
      userCode: session.userCode,
      summary: getSessionSummary(session) ?? this.active.scenario.summary,
      effects: getSessionEffects(session),
      requireIrreversibleConfirm: Boolean(this.active.scenario.requireIrreversibleConfirm),
      until: session.until,
      person: { ...DEMO_USER },
      rawHtml: html,
      securityHeaders: secHeaders,
    };

    this.onUpdate();
    return {
      kind: "card",
      seat,
      setCookieHeader: opts.setCookieHeader ?? `${DEFAULTS.cookie_name}=${seat}`,
      card,
    };
  }

  /**
   * Simulate POST /oauth/connect with choice=yes or choice=no via core `decide()`.
   */
  public async submitDecision(
    seat: string,
    choice: "yes" | "no",
    opts: { loggedIn: boolean; source: "embedded" | "remote_tab" },
  ): Promise<PhoneDecideResult> {
    if (!this.tg || !this.active) {
      return { kind: "error", status: 409, reason: "No active session." };
    }
    const sourceTag = opts.source === "remote_tab" ? "2nd Tab" : "Phone";

    if (this.loginGateEnabled && !opts.loggedIn) {
      return { kind: "error", status: 403, reason: "Login required." };
    }

    const session = await getSeated(this.store, seat, this.now());
    if (!session || session.state !== DeviceState.WAITING) {
      this.pushTrace({
        direction: "security",
        method: "POST",
        path: "/oauth/connect",
        status: 409,
        label: `${sourceTag} decision rejected (409: Session expired or already decided)`,
      });
      this.onUpdate();
      return { kind: "error", status: 409, reason: "Session expired or already decided." };
    }

    const kind = choice === "yes" ? "approved" : "denied";
    const payload =
      kind === "approved"
        ? {
            access_token: randomToken("tpo_", 24),
            grant_id: randomToken("tgg_", 10),
            scope: session.scope,
            resource: session.resource,
            approved_by: DEMO_USER.email,
            approved_at: new Date(this.now() * 1000).toISOString(),
            ...this.active.scenario.tokenExtras,
          }
        : null;

    const ok = await decide(
      this.store,
      session,
      kind === "approved" ? DeviceState.APPROVED : DeviceState.DENIED,
      payload,
      this.now(),
    );
    if (!ok) {
      return { kind: "error", status: 409, reason: "Session already decided or expired." };
    }

    const bodyText = kind === "approved" ? renderApprovedPage(session) : renderDeniedPage();
    const clearCookieHeader = `${DEFAULTS.cookie_name}=; Path=/oauth; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

    this.pushTrace({
      direction: opts.source === "remote_tab" ? "sync" : "phone",
      method: "POST",
      path: "/oauth/connect",
      status: 200,
      label:
        kind === "approved"
          ? `${sourceTag} tapped ALLOW — seat burned, grant payload staged for agent`
          : `${sourceTag} tapped DENY — session denied & seat burned`,
      detail: {
        choice,
        seat_cookie_cleared: clearCookieHeader.includes("Max-Age=0"),
        ...(opts.source === "remote_tab" ? { transport: "BroadcastChannel" } : {}),
      },
    });

    this.onUpdate();
    return {
      kind,
      status: 200,
      rawHtml: bodyText,
      clearCookieHeader,
      summary: this.active.scenario.summary,
      clientId: this.active.scenario.clientId,
      scope: this.active.scenario.scope,
      purpose: this.active.scenario.purpose,
    };
  }

  /**
   * Simulate Agent POST /oauth/token polling tick.
   */
  public async pollOnce(manual = false): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!this.tg || !this.active) {
      return { status: 400, body: { error: "invalid_grant" } };
    }
    const domain = this.active.scenario.appDomain;
    const req = new Request(`https://${domain}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        device_code: this.active.deviceCode,
        client_id: this.active.scenario.clientId,
      }),
    });

    const res = await this.tg.handle(req);
    const body = (await res.json()) as Record<string, unknown>;

    if (res.status === 200 && body["status"] === "approved") {
      this.active.state = "approved";
      this.active.tokenResponse = body;
      this.pushTrace({
        direction: "agent",
        method: "POST",
        path: "/oauth/token",
        status: 200,
        label: "GRANT APPROVED — single-use device_code redeemed for cryptographic token!",
        detail: body,
      });
    } else if (res.status === 202) {
      this.pushTrace({
        direction: "agent",
        method: "POST",
        path: "/oauth/token",
        status: 202,
        label: `authorization_pending${manual ? " (manual poll)" : ""} — waiting for 1-tap decision`,
        detail: body,
      });
    } else if (res.status === 429) {
      const nextInterval =
        typeof body["interval"] === "number" ? body["interval"] : this.active.currentInterval + 3;
      this.active.currentInterval = nextInterval;
      this.pushTrace({
        direction: "security",
        method: "POST",
        path: "/oauth/token",
        status: 429,
        label: `slow_down — polled too fast! Interval escalated to ${nextInterval}s`,
        detail: body,
      });
    } else if (body["error"] === "access_denied") {
      this.active.state = "denied";
      this.active.tokenResponse = body;
      this.pushTrace({
        direction: "agent",
        method: "POST",
        path: "/oauth/token",
        status: res.status,
        label: "access_denied — human denied the request; agent blocked (fail-closed)",
        detail: body,
      });
    } else if (body["error"] === "expired_token") {
      this.active.state = "expired";
      this.active.tokenResponse = body;
      this.pushTrace({
        direction: "agent",
        method: "POST",
        path: "/oauth/token",
        status: res.status,
        label: "expired_token — session TTL elapsed; session purged from MemoryStore",
        detail: body,
      });
    } else {
      this.pushTrace({
        direction: "security",
        method: "POST",
        path: "/oauth/token",
        status: res.status,
        label: `${String(body["error"] ?? "error")} — token cannot be replayed once consumed`,
        detail: body,
      });
    }

    this.onUpdate();
    return { status: res.status, body };
  }

  /**
   * Fast-forward virtual clock past session.until so the user can watch real expiry handling.
   */
  public async forceExpire(): Promise<void> {
    if (!this.active) return;
    const delta = this.active.expiresAt - this.now() + 5;
    if (delta > 0) {
      this.clockOffsetSec += delta;
    }
    this.pushTrace({
      direction: "security",
      method: "CLOCK",
      path: "+TTL",
      label: `Fast-forwarded virtual clock +${Math.max(delta, 5)}s past session.until`,
    });
    await this.pollOnce(true);
  }

  /**
   * Attempt to replay the original single-use link to prove 410 Gone protection.
   */
  public async testLinkReplay(): Promise<PhoneOpenResult> {
    if (!this.active) {
      return { kind: "gone", status: 410, reason: "No active session." };
    }
    return this.openPhoneLink(this.active.linkSecret, {
      loggedIn: !this.loginGateEnabled,
      source: "embedded",
    });
  }

  /**
   * Snapshot real MemoryStore hashes to prove no plaintext secrets are stored.
   */
  public inspectStore(): StoreSnapshot {
    const raw: DeviceSession | null = this.active
      ? this.store.getByDeviceHash(this.active.deviceHash)
      : null;
    return {
      sessionCount: this.store.count(),
      session: raw
        ? {
            deviceHash: raw.deviceHash,
            linkHash: raw.linkHash,
            seatHash: raw.seatHash,
            userCode: raw.userCode,
            clientId: raw.clientId,
            state: raw.state,
            until: raw.until,
            interval: raw.interval,
            polledAt: raw.polledAt,
            answeredAt: raw.answeredAt,
            hasApprovedPayload: raw.approvedPayload !== null,
          }
        : null,
      lastApprovalHtml: this.lastApprovalHtml,
    };
  }
}

export { REV_LABELS };

/**
 * Typed BroadcastChannel messages between the Agent/Host tab and a 2nd Phone tab (?mode=phone).
 */
export type BridgeMessage =
  | {
      type: "PHONE_OPEN_LINK";
      reqId: string;
      sid: string;
      linkSecret: string;
      loggedIn: boolean;
    }
  | {
      type: "PHONE_GET_SEATED";
      reqId: string;
      sid: string;
      seat: string;
      loggedIn: boolean;
    }
  | {
      type: "PHONE_DECIDE";
      reqId: string;
      sid: string;
      seat: string;
      choice: "yes" | "no";
      loggedIn: boolean;
    }
  | {
      type: "HOST_OPEN_RESULT";
      reqId: string;
      sid: string;
      result: PhoneOpenResult;
    }
  | {
      type: "HOST_DECIDE_RESULT";
      reqId: string;
      sid: string;
      result: PhoneDecideResult;
    }
  | {
      type: "HOST_SESSION_ENDED";
      sid: string;
      reason: "approved" | "denied" | "expired" | "replaced";
    };
