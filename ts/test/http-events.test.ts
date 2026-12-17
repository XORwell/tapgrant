import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TapGrant } from "../src/http.ts";
import { sha256Hex } from "../src/core.ts";
import { DeviceState, Policy } from "../src/models.ts";
import { MemoryStore } from "../src/store.ts";
import type { AuditEvent } from "../src/events.ts";

function createTapGrant(store: MemoryStore, eventSink?: (event: AuditEvent) => void | Promise<void>) {
  return new TapGrant({
    store,
    policy: Policy.compareCode(),
    verificationUri: "https://example.test/connect",
    getPerson: () => ({ id: "person-1", data: { name: "Alice" } }),
    onApprove: () => ({ access_token: "access-secret" }),
    eventSink,
  });
}

async function post(tapgrant: TapGrant, path: string, fields: Record<string, string>) {
  return tapgrant.handle(
    new Request(`https://example.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    }),
  );
}

async function start(tapgrant: TapGrant) {
  const response = await post(tapgrant, "/device", {
    client_id: "client-1",
    scope: "read",
    resource: "https://api.test",
  });
  assert.equal(response.status, 200);
  return (await response.json()) as Record<string, string>;
}

describe("HTTP TapGrant audit events", () => {
  it("orders and correlates lifecycle events without serializing secrets", async () => {
    const store = new MemoryStore();
    const events: AuditEvent[] = [];
    const tapgrant = createTapGrant(store, (event) => events.push(event));
    const started = await start(tapgrant);
    const session = await store.getByDeviceHash(await sha256Hex(started["device_code"]!));
    assert.ok(session);
    const correlationId = session.meta["correlation_id"];
    assert.equal(typeof correlationId, "string");

    const link = new URL(started["verification_uri_complete"]!).searchParams.get("c")!;
    const opened = await tapgrant.handle(
      new Request(`https://example.test/connect?c=${encodeURIComponent(link)}`),
    );
    const cookie = opened.headers.get("set-cookie")!.split(";", 1)[0]!;
    await tapgrant.handle(
      new Request("https://example.test/connect", { headers: { Cookie: cookie } }),
    );
    await postWithCookie(tapgrant, "/connect", { choice: "yes" }, cookie);
    const consumed = await post(tapgrant, "/token", {
      device_code: started["device_code"]!,
      client_id: "client-1",
    });
    assert.equal(consumed.status, 200);

    assert.deepEqual(
      events.map((event) => event.event_type),
      [
        "session_created",
        "approval_requested",
        "approval_viewed",
        "approval_granted",
        "authorization_consumed",
      ],
    );
    assert.ok(events.every((event) => event.correlation_id === correlationId));
    assert.deepEqual(events.at(-1)!.attributes, { result: "consumed" });
    const encoded = JSON.stringify(events);
    for (const secret of [
      started["device_code"]!,
      started["user_code"]!,
      link,
      cookie,
      "access-secret",
      "Alice",
    ]) {
      assert.ok(!encoded.includes(secret));
    }
    assert.ok(events.every((event) =>
      Object.keys(event.attributes).every((key) =>
        ["purpose", "action_digest", "result"].includes(key),
      ),
    ));
  });

  it("reports denial as rejected, remains opt-in, and propagates sink failures", async () => {
    const store = new MemoryStore();
    const tapgrant = createTapGrant(store);
    const started = await start(tapgrant);
    const session = await store.getByDeviceHash(await sha256Hex(started["device_code"]!));
    assert.ok(session);
    assert.equal(session.meta["correlation_id"], undefined);

    const events: AuditEvent[] = [];
    const audited = createTapGrant(new MemoryStore(), (event) => events.push(event));
    const deniedStarted = await start(audited);
    const { cookie } = await showPage(audited, deniedStarted);
    await postWithCookie(audited, "/connect", { choice: "no" }, cookie);
    const denied = await post(audited, "/token", {
      device_code: deniedStarted["device_code"]!,
      client_id: "client-1",
    });
    assert.equal(denied.status, 400);
    assert.deepEqual(events.slice(-2).map((event) => event.event_type), [
      "approval_denied",
      "authorization_consumed",
    ]);
    assert.deepEqual(events.at(-1)!.attributes, { result: "rejected" });

    const failureStore = new MemoryStore();
    const failing = createTapGrant(failureStore, (event) => {
      if (event.event_type === "approval_granted") {
        throw new Error("audit sink unavailable");
      }
    });
    const failureStarted = await start(failing);
    const { cookie: failureCookie } = await showPage(failing, failureStarted);
    await assert.rejects(
      postWithCookie(failing, "/connect", { choice: "yes" }, failureCookie),
      /audit sink unavailable/,
    );
    const persisted = await failureStore.getByDeviceHash(
      await sha256Hex(failureStarted["device_code"]!),
    );
    assert.ok(persisted);
    assert.equal(persisted.state, DeviceState.APPROVED);
  });

  it("reports expired authorizations as expired and rejected", async () => {
    const store = new MemoryStore();
    const events: AuditEvent[] = [];
    const tapgrant = createTapGrant(store, (event) => events.push(event));
    const started = await start(tapgrant);
    const session = await store.getByDeviceHash(await sha256Hex(started["device_code"]!));
    assert.ok(session);
    session.until = 0;
    await store.update(session);

    const response = await post(tapgrant, "/token", {
      device_code: started["device_code"]!,
      client_id: "client-1",
    });
    assert.equal(response.status, 400);
    assert.deepEqual(events.slice(-2).map((event) => event.event_type), [
      "approval_expired",
      "authorization_consumed",
    ]);
    assert.deepEqual(events.at(-1)!.attributes, { result: "rejected" });
    assert.equal(events.at(-1)!.correlation_id, events[0]!.correlation_id);
  });

  it("emits expiration when an HTTP lifecycle sweep removes a session", async () => {
    const store = new MemoryStore();
    const events: AuditEvent[] = [];
    const tapgrant = createTapGrant(store, (event) => events.push(event));
    const first = await start(tapgrant);
    const session = await store.getByDeviceHash(await sha256Hex(first["device_code"]!));
    assert.ok(session);
    session.until = 0;
    await store.update(session);

    await start(tapgrant);

    assert.equal(await store.getByDeviceHash(await sha256Hex(first["device_code"]!)), null);
    const expired = events.filter((event) => event.event_type === "approval_expired");
    assert.equal(expired.length, 1);
    assert.equal(expired[0]!.correlation_id, events[0]!.correlation_id);
  });
});

async function postWithCookie(
  tapgrant: TapGrant,
  path: string,
  fields: Record<string, string>,
  cookie: string,
) {
  return tapgrant.handle(
    new Request(`https://example.test${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookie,
      },
      body: new URLSearchParams(fields),
    }),
  );
}

async function showPage(tapgrant: TapGrant, started: Record<string, string>) {
  const link = new URL(started["verification_uri_complete"]!).searchParams.get("c")!;
  const opened = await tapgrant.handle(
    new Request(`https://example.test/connect?c=${encodeURIComponent(link)}`),
  );
  const cookie = opened.headers.get("set-cookie")!.split(";", 1)[0]!;
  const viewed = await tapgrant.handle(
    new Request("https://example.test/connect", { headers: { Cookie: cookie } }),
  );
  assert.equal(viewed.status, 200);
  return { cookie };
}
