import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import {
  DEFAULTS,
  ERROR_STATUS_CODES,
  MemoryStore,
  POLICIES,
  PROTOCOL_VERSION,
  REV_LABELS,
  SECURITY_HEADERS,
  TapGrant,
  USER_CODE,
  Policy,
  AskError,
  actionDigest,
  answer,
  askFromDict,
  approve,
  canonicalizeDescriptor,
  constantTimeEqual,
  deny,
  descriptorDigest,
  descriptorFromDict,
  findByCode,
  getSeated,
  normalizeUserCode,
  openLink,
  poll,
  renderApprovalPage,
  sha256Hex,
  startDevice,
  type DeviceSession,
  type DeviceStore,
  type GrantPurpose,
  type GrantToken,
  type SessionState,
} from "../src/index.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SPEC_DIR = resolve(__dirname, "../../spec");

interface NormalizationVector {
  inputs: string[];
  expected: string;
}

interface ConformanceStep {
  op: string;
  args?: Record<string, unknown>;
  expect?: Record<string, unknown>;
}

interface ConformanceScenario {
  id: string;
  description: string;
  policy: string;
  steps: ConformanceStep[];
}

interface ConformanceSuite {
  version: string;
  normalization_vectors: NormalizationVector[];
  scenarios: ConformanceScenario[];
}

interface ProtocolSpec {
  version: string;
  user_code: {
    alphabet: string;
    length: number;
    group_size: number;
    separator: string;
  };
  policies: Record<
    string,
    {
      link_mode: string;
      code_mode: string;
      bind_browser: boolean;
      expires_in: number;
      interval: number;
      slower_interval_step: number;
    }
  >;
}

const protocolSpec = JSON.parse(
  readFileSync(resolve(SPEC_DIR, "protocol.json"), "utf8"),
) as ProtocolSpec;

const conformance = JSON.parse(
  readFileSync(resolve(SPEC_DIR, "conformance.json"), "utf8"),
) as ConformanceSuite;

/**
 * Async wrapper around MemoryStore to verify TapGrant works seamlessly with
 * Promise-based database stores (Postgres, Redis, Cloudflare D1, etc.).
 */
class AsyncMemoryStore implements DeviceStore {
  private readonly inner = new MemoryStore();

  async create(session: DeviceSession): Promise<void> {
    this.inner.create(session);
  }
  async getByDeviceHash(deviceHash: string): Promise<DeviceSession | null> {
    return this.inner.getByDeviceHash(deviceHash);
  }
  async getByLinkHash(linkHash: string): Promise<DeviceSession | null> {
    return this.inner.getByLinkHash(linkHash);
  }
  async getBySeatHash(seatHash: string): Promise<DeviceSession | null> {
    return this.inner.getBySeatHash(seatHash);
  }
  async getByUserCode(userCode: string): Promise<DeviceSession | null> {
    return this.inner.getByUserCode(userCode);
  }
  async update(session: DeviceSession): Promise<boolean> {
    return this.inner.update(session);
  }
  async delete(session: DeviceSession): Promise<boolean> {
    return this.inner.delete(session);
  }
  async expireOld(now: number): Promise<void> {
    this.inner.expireOld(now);
  }
  async consumeLink(
    linkHash: string,
    seatHash: string,
    now: number,
    singleUse: boolean,
  ): Promise<boolean> {
    return this.inner.consumeLink(linkHash, seatHash, now, singleUse);
  }
  async decide(
    deviceHash: string,
    state: Extract<SessionState, "approved" | "denied">,
    now: number,
    payload: GrantToken | null,
  ): Promise<boolean> {
    return this.inner.decide(deviceHash, state, now, payload);
  }
  async incrementAttempts(
    deviceHash: string,
    maxAttempts: number,
    now: number,
  ): Promise<boolean> {
    return this.inner.incrementAttempts(deviceHash, maxAttempts, now);
  }
}

describe("protocol spec sync & policies", () => {
  it("matches spec/protocol.json version, alphabet, and all policy presets", () => {
    assert.equal(PROTOCOL_VERSION, protocolSpec.version);
    assert.equal(USER_CODE.alphabet, protocolSpec.user_code.alphabet);
    assert.equal(USER_CODE.length, protocolSpec.user_code.length);

    for (const [name, expected] of Object.entries(protocolSpec.policies)) {
      const pol = Policy.fromName(name);
      assert.equal(pol.linkMode, expected.link_mode, `${name}.linkMode`);
      assert.equal(pol.codeMode, expected.code_mode, `${name}.codeMode`);
      assert.equal(pol.bindBrowser, expected.bind_browser, `${name}.bindBrowser`);
      assert.equal(pol.expiresIn, expected.expires_in, `${name}.expiresIn`);
      assert.equal(pol.interval, expected.interval, `${name}.interval`);
      assert.equal(
        pol.slowerIntervalStep,
        expected.slower_interval_step,
        `${name}.slowerIntervalStep`,
      );
    }

    assert.deepEqual(Policy.default(), Policy.recommended());
    assert.deepEqual(Policy.typeInCode(), Policy.classic());
    assert.deepEqual(Policy.linkOnly(), Policy.direct());
    assert.deepEqual(Policy.stepUp(), Policy.strict());
    assert.throws(() => Policy.fromName("nonexistent"), RangeError);
  });

  it("constantTimeEqual compares UTF-8 strings accurately", () => {
    assert.equal(constantTimeEqual("abc-123", "abc-123"), true);
    assert.equal(constantTimeEqual("abc-123", "abc-124"), false);
    assert.equal(constantTimeEqual("short", "longer-string"), false);
    assert.equal(constantTimeEqual("", ""), true);
  });
});

describe("conformance: normalization_vectors", () => {
  it("passes all normalization vectors from spec/conformance.json", () => {
    assert.ok(conformance.normalization_vectors.length >= 1);
    for (const vector of conformance.normalization_vectors) {
      for (const raw of vector.inputs) {
        assert.equal(normalizeUserCode(raw), vector.expected, `input=${JSON.stringify(raw)}`);
      }
    }
  });
});

describe("conformance: action_vectors", () => {
  it("canonicalizes and digests action descriptors byte-identically to Python", async () => {
    assert.ok(conformance.action_vectors.length >= 1);
    for (const vector of conformance.action_vectors) {
      const descriptor = descriptorFromDict(vector.descriptor);
      assert.equal(canonicalizeDescriptor(descriptor), vector.canonical);
      assert.equal(await actionDigest(vector.canonical), vector.digest);
      assert.equal(await descriptorDigest(descriptor), vector.digest);
      const reparsed = descriptorFromDict(JSON.parse(vector.canonical));
      assert.equal(await descriptorDigest(reparsed), vector.digest);
    }
  });
});

describe("conformance: all 21 scenarios", () => {
  it("loads all 21 scenarios from spec/conformance.json", () => {
    assert.equal(conformance.scenarios.length, 21);
  });

  for (const [storeLabel, makeStore] of [
    ["MemoryStore", () => new MemoryStore()],
    ["AsyncMemoryStore", () => new AsyncMemoryStore()],
  ] as const) {
    for (const scenario of conformance.scenarios) {
      it(`${scenario.id} [${storeLabel}]`, async () => {
        const store = makeStore();
        const policy = Policy.fromName(scenario.policy);
        const state: {
          deviceCode: string;
          linkSecret: string;
          userCode: string;
          seat: string;
          session: DeviceSession | null;
        } = {
          deviceCode: "",
          linkSecret: "",
          userCode: "",
          seat: "",
          session: null,
        };

        for (let idx = 0; idx < scenario.steps.length; idx++) {
          const step = scenario.steps[idx]!;
          const args = step.args ?? {};
          const expect = step.expect ?? {};
          const ctx = `${scenario.id}[${storeLabel}] step ${idx} (${step.op})`;

          switch (step.op) {
            case "start": {
              if (expect["error"]) {
                await assert.rejects(
                  async () =>
                    startDevice(store, policy, {
                      clientId: String(args["client_id"]),
                      scope: String(args["scope"]),
                      resource: String(args["resource"]),
                      verificationUri: String(args["verification_uri"]),
                      now: typeof args["now"] === "number" ? args["now"] : undefined,
                      ask: askFromDict(args["ask"]),
                    }),
                  AskError,
                  ctx,
                );
                break;
              }
              const issued = await startDevice(store, policy, {
                clientId: String(args["client_id"]),
                scope: String(args["scope"]),
                resource: String(args["resource"]),
                verificationUri: String(args["verification_uri"]),
                now: typeof args["now"] === "number" ? args["now"] : undefined,
                purpose: (args["purpose"] as GrantPurpose | undefined) ?? "connect",
                summary: typeof args["summary"] === "string" ? args["summary"] : undefined,
                ask: "ask" in args ? askFromDict(args["ask"]) : undefined,
              });
              if ("kind" in expect) {
                assert.equal(issued.response.kind, expect["kind"], ctx);
              }
              state.deviceCode = issued.deviceCode;
              state.linkSecret = issued.linkSecret;
              state.userCode = issued.response.user_code ?? "";
              state.session = await store.getByDeviceHash(await sha256Hex(issued.deviceCode));

              if ("has_device_code" in expect) {
                assert.equal(Boolean(issued.deviceCode), expect["has_device_code"], ctx);
              }
              if ("has_link_secret" in expect) {
                assert.equal(Boolean(issued.linkSecret), expect["has_link_secret"], ctx);
              }
              if ("has_verification_uri_complete" in expect) {
                assert.equal(
                  "verification_uri_complete" in issued.response,
                  expect["has_verification_uri_complete"],
                  ctx,
                );
              }
              if ("has_user_code" in expect) {
                assert.equal("user_code" in issued.response, expect["has_user_code"], ctx);
              }
              if ("expires_in" in expect) {
                assert.equal(issued.response.expires_in, expect["expires_in"], ctx);
              }
              if ("interval" in expect) {
                assert.equal(issued.response.interval, expect["interval"], ctx);
              }
              if ("purpose" in expect) {
                assert.equal(issued.response.purpose, expect["purpose"], ctx);
              }
              break;
            }

            case "open_link": {
              const secret =
                typeof args["link_secret"] === "string"
                  ? args["link_secret"]
                  : state.linkSecret;
              const seat = await openLink(
                store,
                policy,
                secret,
                typeof args["now"] === "number" ? args["now"] : undefined,
              );
              assert.equal(seat !== null, expect["ok"], ctx);
              if (seat !== null) {
                state.seat = seat;
              }
              break;
            }

            case "verify_seat": {
              const seat =
                typeof args["seat"] === "string" ? args["seat"] : state.seat;
              const found = await getSeated(
                store,
                seat,
                typeof args["now"] === "number" ? args["now"] : undefined,
              );
              assert.equal(found !== null, expect["ok"], ctx);
              break;
            }

            case "lookup_user_code": {
              const rawCode = state.userCode;
              const variant = String(args["variant"] ?? "raw");
              let queryCode: string;
              if (variant === "lower_space") {
                queryCode = rawCode.toLowerCase().replace(/-/g, " ");
              } else if (variant === "no_dash") {
                queryCode = rawCode.replace(/-/g, "");
              } else {
                queryCode = String(args["user_code"] ?? rawCode);
              }
              const found = await store.getByUserCode!(queryCode);
              assert.equal(found !== null, expect["found"], ctx);
              if (found !== null) {
                assert.equal(found.deviceHash, await sha256Hex(state.deviceCode), ctx);
              }
              // Also verify findByCode returns the same session when waiting & unexpired.
              const viaFind = await findByCode(store, queryCode, 1005);
              assert.equal(viaFind !== null, expect["found"], `${ctx} (findByCode)`);
              break;
            }

            case "approve": {
              const session =
                (await store.getByDeviceHash(await sha256Hex(state.deviceCode))) ??
                state.session;
              assert.ok(session !== null, ctx);
              const ok = await approve(
                store,
                session,
                (args["payload"] as GrantToken | undefined) ?? null,
                typeof args["now"] === "number" ? args["now"] : undefined,
              );
              assert.equal(ok, expect["ok"], ctx);
              break;
            }

            case "answer": {
              const session =
                (await store.getByDeviceHash(await sha256Hex(state.deviceCode))) ??
                state.session;
              assert.ok(session !== null, ctx);
              const now = typeof args["now"] === "number" ? args["now"] : undefined;
              if (expect["error"]) {
                await assert.rejects(() => answer(store, session, args["answer"], now), AskError, ctx);
              } else {
                assert.equal(await answer(store, session, args["answer"], now), expect["ok"], ctx);
              }
              break;
            }

            case "deny": {
              const session =
                (await store.getByDeviceHash(await sha256Hex(state.deviceCode))) ??
                state.session;
              assert.ok(session !== null, ctx);
              const ok = await deny(
                store,
                session,
                typeof args["now"] === "number" ? args["now"] : undefined,
              );
              assert.equal(ok, expect["ok"], ctx);
              break;
            }

            case "poll": {
              const dc =
                typeof args["device_code"] === "string"
                  ? args["device_code"]
                  : state.deviceCode;
              const res = await poll(
                store,
                dc,
                String(args["client_id"]),
                typeof args["now"] === "number" ? args["now"] : undefined,
              );
              assert.equal(res.status, expect["result"], ctx);
              if (res.status === "slow_down" && "interval" in expect) {
                assert.equal(res.interval, expect["interval"], ctx);
              }
              if (res.status === "approved" && "payload" in expect) {
                assert.deepEqual(res.payload, expect["payload"], ctx);
              }
              break;
            }

            case "normalize_user_code": {
              assert.equal(normalizeUserCode(String(args["input"])), expect["output"], ctx);
              break;
            }

            default:
              assert.fail(`unknown conformance op: ${step.op}`);
          }
        }
      });
    }
  }
});

function extractCookiePair(setCookie: string | null): string {
  assert.ok(setCookie, "expected Set-Cookie header");
  return setCookie.split(";")[0]!;
}

function assertCommonSecurityHeaders(headers: Headers): void {
  assert.equal(headers.get("cache-control"), SECURITY_HEADERS["Cache-Control"]);
  assert.equal(headers.get("pragma"), SECURITY_HEADERS["Pragma"]);
  assert.equal(headers.get("x-content-type-options"), SECURITY_HEADERS["X-Content-Type-Options"]);
  assert.equal(headers.get("x-frame-options"), SECURITY_HEADERS["X-Frame-Options"]);
  assert.equal(headers.get("referrer-policy"), SECURITY_HEADERS["Referrer-Policy"]);
}

describe("HTTP TapGrant end-to-end (Web Standard Request/Response)", () => {
  it("completes full connect flow with security headers, seat cookie, link replay, and custom onApprove token", async () => {
    let clock = 2000;
    const store = new MemoryStore();
    const tg = new TapGrant({
      store,
      policy: Policy.recommended(),
      verificationUri: "https://auth.example.com/connect",
      now: () => clock,
      getPerson: (req) => {
        const id = req.headers.get("x-person");
        return id ? { id, data: { name: "Alice" } } : null;
      },
      onApprove: async (session, ctx) => ({
        access_token: `tok_${ctx.personId}_${session.scope}`,
        token_type: "Bearer",
        custom_claim: "verified",
      }),
    });

    // 1. Health endpoint
    const healthResp = await tg.handle(new Request("https://auth.example.com/healthz"));
    assert.equal(healthResp.status, 200);
    assertCommonSecurityHeaders(healthResp.headers);
    assert.deepEqual(await healthResp.json(), { ok: true, version: PROTOCOL_VERSION });

    // 2. Start device flow using JSON body
    const startResp = await tg.handle(
      new Request("https://auth.example.com/device", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: "cli_ts",
          scope: "read write",
          resource: "https://api.example.com",
        }),
      }),
    );
    assert.equal(startResp.status, 200);
    assertCommonSecurityHeaders(startResp.headers);
    const started = (await startResp.json()) as Record<string, unknown>;
    const deviceCode = String(started["device_code"]);
    const verifyComplete = String(started["verification_uri_complete"]);
    const userCode = String(started["user_code"]);
    assert.ok(deviceCode.startsWith(DEFAULTS.device_code_prefix));
    assert.ok(verifyComplete.startsWith("https://auth.example.com/connect?c="));
    assert.equal(userCode.split("-").length, 2);

    // 3. Poll while pending -> 202 authorization_pending, fast retry -> 429 slow_down
    const pendingResp = await tg.handle(
      new Request("https://auth.example.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ device_code: deviceCode, client_id: "cli_ts" }),
      }),
    );
    assert.equal(pendingResp.status, ERROR_STATUS_CODES.authorization_pending);
    assertCommonSecurityHeaders(pendingResp.headers);
    assert.equal(((await pendingResp.json()) as Record<string, unknown>)["error"], "authorization_pending");

    clock += 2;
    const slowResp = await tg.handle(
      new Request("https://auth.example.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: deviceCode, client_id: "cli_ts" }),
      }),
    );
    assert.equal(slowResp.status, ERROR_STATUS_CODES.slow_down);
    const slowBody = (await slowResp.json()) as Record<string, unknown>;
    assert.equal(slowBody["error"], "slow_down");
    assert.equal(slowBody["interval"], 10);

    // 4. Open single-use link -> 303 + HttpOnly Secure SameSite=Lax seat cookie
    const openResp = await tg.handle(new Request(verifyComplete));
    assert.equal(openResp.status, 303);
    assertCommonSecurityHeaders(openResp.headers);
    assert.equal(openResp.headers.get("location"), "https://auth.example.com/connect");
    const setCookie = openResp.headers.get("set-cookie");
    assert.ok(setCookie);
    assert.ok(setCookie.includes(`${DEFAULTS.cookie_name}=`));
    assert.ok(setCookie.includes("HttpOnly"));
    assert.ok(setCookie.includes("SameSite=Lax"));
    assert.ok(setCookie.includes("Path=/"));
    assert.ok(setCookie.includes("; Secure"));
    const seatCookie = extractCookiePair(setCookie);

    // Replay of single-use link -> 410 Gone
    const replayResp = await tg.handle(new Request(verifyComplete));
    assert.equal(replayResp.status, 410);
    assertCommonSecurityHeaders(replayResp.headers);

    // 5. GET /connect without person -> 403; with person -> 200 HTML + CSP
    const unauthPage = await tg.handle(
      new Request("https://auth.example.com/connect", {
        headers: { Cookie: seatCookie },
      }),
    );
    assert.equal(unauthPage.status, 403);
    assertCommonSecurityHeaders(unauthPage.headers);
    assert.equal(
      unauthPage.headers.get("content-security-policy"),
      SECURITY_HEADERS["Content-Security-Policy"],
    );

    const pageResp = await tg.handle(
      new Request("https://auth.example.com/connect", {
        headers: { Cookie: seatCookie, "X-Person": "alice" },
      }),
    );
    assert.equal(pageResp.status, 200);
    assertCommonSecurityHeaders(pageResp.headers);
    assert.equal(
      pageResp.headers.get("content-security-policy"),
      SECURITY_HEADERS["Content-Security-Policy"],
    );
    const html = await pageResp.text();
    assert.ok(html.includes(userCode));
    assert.ok(html.includes("Hallo Alice"));
    assert.ok(html.includes('action="/connect"'));

    // Wrong seat cookie on POST -> 409
    const wrongSeatPost = await tg.handle(
      new Request("https://auth.example.com/connect", {
        method: "POST",
        headers: {
          Cookie: `${DEFAULTS.cookie_name}=tgs_bogus`,
          "X-Person": "alice",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ choice: "yes" }),
      }),
    );
    assert.equal(wrongSeatPost.status, 409);

    // 6. Approve with real seat cookie -> 200 + clears cookie
    const approveResp = await tg.handle(
      new Request("https://auth.example.com/connect", {
        method: "POST",
        headers: {
          Cookie: seatCookie,
          "X-Person": "alice",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ choice: "yes" }),
      }),
    );
    assert.equal(approveResp.status, 200);
    assertCommonSecurityHeaders(approveResp.headers);
    assert.ok((approveResp.headers.get("set-cookie") ?? "").includes("Max-Age=0"));

    // Seat is now burned -> second POST returns 409
    const burnedPost = await tg.handle(
      new Request("https://auth.example.com/connect", {
        method: "POST",
        headers: {
          Cookie: seatCookie,
          "X-Person": "alice",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ choice: "no" }),
      }),
    );
    assert.equal(burnedPost.status, 409);

    // 7. Poll returns custom onApprove payload once, then 400 invalid_grant
    clock += 15;
    const tokResp = await tg.handle(
      new Request("https://auth.example.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ device_code: deviceCode, client_id: "cli_ts" }),
      }),
    );
    assert.equal(tokResp.status, 200);
    assertCommonSecurityHeaders(tokResp.headers);
    assert.deepEqual(await tokResp.json(), {
      status: "approved",
      person_id: "alice",
      access_token: "tok_alice_read write",
      token_type: "Bearer",
      custom_claim: "verified",
    });

    const replayTok = await tg.handle(
      new Request("https://auth.example.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: deviceCode, client_id: "cli_ts" }),
      }),
    );
    assert.equal(replayTok.status, ERROR_STATUS_CODES.invalid_grant);
    assert.equal(((await replayTok.json()) as Record<string, unknown>)["error"], "invalid_grant");
  });

  it("enforces brute-force lockout in type_in_code mode and seated type_in mode", async () => {
    let clock = 3000;
    const store = new MemoryStore();
    const tg = new TapGrant({
      store,
      policy: Policy.classic(),
      verificationUri: "https://auth.example.com/connect",
      maxCodeAttempts: 3,
      now: () => clock,
      getPerson: () => ({ id: "bob" }),
      onApprove: () => ({ access_token: "tok_bob" }),
    });

    const startResp = await tg.handle(
      new Request("https://auth.example.com/device", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: "tv_app",
          scope: "read",
          resource: "https://api.example.com",
        }),
      }),
    );
    assert.equal(startResp.status, 200);
    const started = (await startResp.json()) as Record<string, unknown>;
    assert.equal("verification_uri_complete" in started, false);
    const realCode = String(started["user_code"]);

    // 2 wrong attempts -> 400; 3rd wrong attempt -> 429 lockout
    for (let i = 1; i <= 3; i++) {
      const resp = await tg.handle(
        new Request("https://auth.example.com/connect", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ choice: "yes", user_code: "WRONG1" }),
        }),
      );
      assert.equal(resp.status, i < 3 ? 400 : 429);
    }

    // Even the real code is blocked while locked out
    const blockedResp = await tg.handle(
      new Request("https://auth.example.com/connect", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ choice: "yes", user_code: realCode }),
      }),
    );
    assert.equal(blockedResp.status, 429);

    // Seated type_in mode locks out & denies the session on maxCodeAttempts
    const seatedStore = new MemoryStore();
    const seatedTg = new TapGrant({
      store: seatedStore,
      policy: new Policy({ linkMode: "single_use", codeMode: "type_in", bindBrowser: true }),
      verificationUri: "https://auth.example.com/connect",
      maxCodeAttempts: 2,
      now: () => clock,
      getPerson: () => ({ id: "carol" }),
      onApprove: () => ({ access_token: "tok_carol" }),
    });

    const sStart = (await (
      await seatedTg.handle(
        new Request("https://auth.example.com/device", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_id: "cli_seated",
            scope: "read",
            resource: "https://api.example.com",
          }),
        }),
      )
    ).json()) as Record<string, unknown>;

    const open = await seatedTg.handle(new Request(String(sStart["verification_uri_complete"])));
    assert.equal(open.status, 303);
    const cookie = extractCookiePair(open.headers.get("set-cookie"));

    const attempt1 = await seatedTg.handle(
      new Request("https://auth.example.com/connect", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ choice: "yes", user_code: "BAD001" }),
      }),
    );
    assert.equal(attempt1.status, 400);

    const attempt2 = await seatedTg.handle(
      new Request("https://auth.example.com/connect", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ choice: "yes", user_code: "BAD002" }),
      }),
    );
    assert.equal(attempt2.status, 429);
    assert.ok((attempt2.headers.get("set-cookie") ?? "").includes("Max-Age=0"));

    // Session was automatically denied on lockout
    const tok = await seatedTg.handle(
      new Request("https://auth.example.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device_code: String(sStart["device_code"]),
          client_id: "cli_seated",
        }),
      }),
    );
    assert.equal(tok.status, ERROR_STATUS_CODES.access_denied);
    assert.equal(((await tok.json()) as Record<string, unknown>)["error"], "access_denied");
  });

  it("handles step_up with R/C/I badges and escapes all HTML/XSS payloads", async () => {
    const store = new MemoryStore();
    const xss = `<script>alert("xss")</script>'&`;
    const tg = new TapGrant({
      store,
      policy: Policy.stepUp(),
      verificationUri: "http://localhost:8080/oauth/connect",
      cookieSecure: false,
      getPerson: () => ({ id: "p1", data: { name: `<b>${xss}</b>` } }),
      onApprove: () => ({ ticket: "tkt_step_up" }),
    });

    const startResp = await tg.handle(
      new Request("http://localhost:8080/oauth/device", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: xss,
          scope: `pay:${xss}`,
          resource: "https://bank.example/v1",
          purpose: "step_up",
          summary: `Transfer €100 ${xss}`,
          effects: [
            { id: "e1", title: `Send payment ${xss}`, description: `Detail ${xss}`, rev: "I" },
            { id: "e2", title: "Update draft", rev: "C" },
            { id: "e3", title: "Read balance", rev: "R" },
          ],
        }),
      }),
    );
    assert.equal(startResp.status, 200);
    const started = (await startResp.json()) as Record<string, unknown>;
    assert.equal(started["purpose"], "step_up");
    assert.equal(started["expires_in"], POLICIES.step_up.expires_in);
    assert.equal("user_code" in started, false);

    const openResp = await tg.handle(new Request(String(started["verification_uri_complete"])));
    assert.equal(openResp.status, 303);
    const setCookie = openResp.headers.get("set-cookie") ?? "";
    assert.equal(setCookie.includes("; Secure"), false);
    const cookie = extractCookiePair(setCookie);

    const pageResp = await tg.handle(
      new Request("http://localhost:8080/oauth/connect", {
        headers: { Cookie: cookie },
      }),
    );
    assert.equal(pageResp.status, 200);
    const html = await pageResp.text();

    // Must not contain raw unescaped script tags
    assert.equal(html.includes("<script>"), false);
    assert.ok(html.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&#x27;&amp;"));
    // Must include R/C/I badges and labels from spec
    assert.ok(html.includes('class="rank rank-I"'));
    assert.ok(html.includes('class="rank rank-C"'));
    assert.ok(html.includes('class="rank rank-R"'));
    assert.ok(html.includes(REV_LABELS.I));
    assert.ok(html.includes(REV_LABELS.C));
    assert.ok(html.includes(REV_LABELS.R));
    assert.ok(html.includes('action="/oauth/connect"'));
    // I-rank must appear before C-rank, and C-rank before R-rank in the effects list
    assert.ok(html.indexOf('class="rank rank-I"') < html.indexOf('class="rank rank-C"'));
    assert.ok(html.indexOf('class="rank rank-C"') < html.indexOf('class="rank rank-R"'));

    // Direct renderApprovalPage also escapes formAction
    const directHtml = renderApprovalPage({
      session: {
        deviceHash: "h",
        linkHash: null,
        userCode: "BCD-FGH",
        clientId: xss,
        scope: xss,
        resource: "https://example.com",
        state: "waiting",
        seatHash: null,
        until: 9999999999,
        interval: 5,
        slowerIntervalStep: 5,
        polledAt: null,
        answeredAt: null,
        approvedPayload: null,
        meta: { purpose: "connect" },
      },
      personId: "p1",
      personData: { name: xss },
      codeMode: "compare_only",
      formAction: `/connect" onclick="alert(1)`,
    });
    assert.equal(directHtml.includes("<script>"), false);
    assert.equal(directHtml.includes('onclick="alert(1)"'), false);
  });

  it("handles expiry, deny, and bounded MemoryStore capacity over HTTP", async () => {
    let clock = 5000;
    const store = new MemoryStore({ maxSessions: 1, now: () => clock });
    const tg = new TapGrant({
      store,
      policy: Policy.recommended(),
      verificationUri: "https://auth.example.com/connect",
      now: () => clock,
      getPerson: () => ({ id: "dana" }),
      onApprove: () => ({ ok: true }),
    });

    const first = await tg.handle(
      new Request("https://auth.example.com/device", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: "c1",
          scope: "read",
          resource: "https://api.example.com",
        }),
      }),
    );
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as Record<string, unknown>;

    // Second session hits maxSessions=1 -> 429 slow_down
    const full = await tg.handle(
      new Request("https://auth.example.com/device", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: "c2",
          scope: "read",
          resource: "https://api.example.com",
        }),
      }),
    );
    assert.equal(full.status, 429);
    assert.equal(((await full.json()) as Record<string, unknown>)["error"], "slow_down");

    // Advance past expiry -> 400 expired_token once, then invalid_grant
    clock += 600;
    const expired = await tg.handle(
      new Request("https://auth.example.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device_code: String(firstBody["device_code"]),
          client_id: "c1",
        }),
      }),
    );
    assert.equal(expired.status, ERROR_STATUS_CODES.expired_token);
    assert.equal(((await expired.json()) as Record<string, unknown>)["error"], "expired_token");

    const gone = await tg.handle(
      new Request("https://auth.example.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device_code: String(firstBody["device_code"]),
          client_id: "c1",
        }),
      }),
    );
    assert.equal(gone.status, ERROR_STATUS_CODES.invalid_grant);
    assert.equal(((await gone.json()) as Record<string, unknown>)["error"], "invalid_grant");

    // Start a fresh session and deny it via POST /connect -> seat burned & poll returns access_denied
    const second = (await (
      await tg.handle(
        new Request("https://auth.example.com/device", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_id: "c3",
            scope: "read",
            resource: "https://api.example.com",
          }),
        }),
      )
    ).json()) as Record<string, unknown>;

    const openResp = await tg.handle(new Request(String(second["verification_uri_complete"])));
    assert.equal(openResp.status, 303);
    const cookie = extractCookiePair(openResp.headers.get("set-cookie"));

    const denyResp = await tg.handle(
      new Request("https://auth.example.com/connect", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ choice: "no" }),
      }),
    );
    assert.equal(denyResp.status, 200);
    assert.ok((denyResp.headers.get("set-cookie") ?? "").includes("Max-Age=0"));

    // Seat is burned after deny -> subsequent approve attempt fails with 409
    const lateApprove = await tg.handle(
      new Request("https://auth.example.com/connect", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ choice: "yes" }),
      }),
    );
    assert.equal(lateApprove.status, 409);

    const deniedTok = await tg.handle(
      new Request("https://auth.example.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device_code: String(second["device_code"]),
          client_id: "c3",
        }),
      }),
    );
    assert.equal(deniedTok.status, ERROR_STATUS_CODES.access_denied);
    assert.equal(((await deniedTok.json()) as Record<string, unknown>)["error"], "access_denied");
  });

  it("redirects logged-out users to loginUrl while preserving the tapgrant_seat cookie", async () => {
    const store = new MemoryStore();
    const tg = new TapGrant({
      store,
      policy: Policy.compareCode(),
      verificationUri: "https://app.example.com/oauth/connect",
      prefix: "/oauth",
      loginUrl: "/login?next={next}",
      getPerson: (req) => {
        const cookie = req.headers.get("cookie") ?? "";
        return cookie.includes("app_session=valid") ? { id: "u42", data: { name: "Sam" } } : null;
      },
      onApprove: (_session, ctx) => ({ access_token: `tok_${ctx.personId}` }),
    });

    const startResp = await tg.handle(
      new Request("https://app.example.com/oauth/device", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: "cli_1",
          scope: "read",
          resource: "https://app.example.com/api",
        }),
      }),
    );
    assert.equal(startResp.status, 200);
    const started = (await startResp.json()) as Record<string, unknown>;

    // 1. Open single-use link while logged out -> 303 + tapgrant_seat cookie
    const openResp = await tg.handle(new Request(String(started["verification_uri_complete"])));
    assert.equal(openResp.status, 303);
    const seatCookie = extractCookiePair(openResp.headers.get("set-cookie"));

    // 2. GET /oauth/connect while still logged out -> 303 redirect to loginUrl
    const redirectResp = await tg.handle(
      new Request("https://app.example.com/oauth/connect", {
        headers: { Cookie: seatCookie },
      }),
    );
    assert.equal(redirectResp.status, 303);
    assert.equal(redirectResp.headers.get("location"), "/login?next=%2Foauth%2Fconnect");
    assert.equal(redirectResp.headers.get("cache-control"), "no-store");
    assert.equal(redirectResp.headers.get("referrer-policy"), "no-referrer");

    // 3. After app login, GET /oauth/connect with tapgrant_seat + app_session -> approval card
    const cardResp = await tg.handle(
      new Request("https://app.example.com/oauth/connect", {
        headers: { Cookie: `${seatCookie}; app_session=valid` },
      }),
    );
    assert.equal(cardResp.status, 200);
    const html = await cardResp.text();
    assert.ok(html.includes(String(started["user_code"])));
    assert.ok(html.includes("Sam"));

    // Also verify loginUrl formatting variants (without {next} placeholder and with existing query)
    for (const [loginUrl, expected] of [
      ["/login", "/login?next=%2Foauth%2Fconnect"],
      ["/login?from=agent", "/login?from=agent&next=%2Foauth%2Fconnect"],
      ["/sign-in?redirect_url={next}", "/sign-in?redirect_url=%2Foauth%2Fconnect"],
    ] as const) {
      const variantTg = new TapGrant({
        store,
        policy: Policy.compareCode(),
        verificationUri: "https://app.example.com/oauth/connect",
        prefix: "/oauth",
        loginUrl,
        getPerson: () => null,
        onApprove: () => ({}),
      });
      const r = await variantTg.handle(
        new Request("https://app.example.com/oauth/connect", {
          headers: { Cookie: seatCookie },
        }),
      );
      assert.equal(r.status, 303);
      assert.equal(r.headers.get("location"), expected);
    }
  });
});
