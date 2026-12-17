/**
 * Conformance: action binding vectors and scenarios (P0-01).
 * Reads `action_vectors` and `action_scenarios` from spec/conformance.json.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  ActionBindingError,
  actionDigest,
  canonicalize,
  canonicalizeDescriptor,
  descriptorDigest,
  descriptorFromDict,
  descriptorIsExpired,
  descriptorToDict,
  type ActionDescriptor,
} from "../src/action.ts";
import { approve, consume, openLink, poll, sha256Hex, startDevice } from "../src/core.ts";
import { DeviceState, Policy, type DeviceSession } from "../src/models.ts";
import { MemoryStore } from "../src/store.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const conformance = JSON.parse(readFileSync(join(root, "spec", "conformance.json"), "utf8")) as {
  action_vectors: { descriptor: Record<string, unknown>; canonical: string; digest: string }[];
  action_scenarios: {
    id: string;
    policy: string;
    steps: { op: string; args?: Record<string, unknown>; expect?: Record<string, unknown> }[];
  }[];
};

describe("conformance: action_vectors", () => {
  it("canonicalizes and digests descriptors byte-identically to Python", async () => {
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

describe("conformance: action_scenarios", () => {
  for (const scenario of conformance.action_scenarios) {
    it(`${scenario.id} [MemoryStore]`, async () => {
      const store = new MemoryStore();
      const policy = Policy.fromName(scenario.policy);
      let deviceCode = "";
      let linkSecret = "";

      for (let idx = 0; idx < scenario.steps.length; idx++) {
        const step = scenario.steps[idx]!;
        const args = step.args ?? {};
        const expect = step.expect ?? {};
        const ctx = `${scenario.id} step ${idx} (${step.op})`;
        const now = typeof args["now"] === "number" ? args["now"] : undefined;

        switch (step.op) {
          case "start": {
            const issued = await startDevice(store, policy, {
              clientId: String(args["client_id"]),
              scope: String(args["scope"]),
              resource: String(args["resource"]),
              verificationUri: String(args["verification_uri"]),
              now,
              purpose: (args["purpose"] as "connect" | "step_up" | undefined) ?? "connect",
              action: args["action"]
                ? descriptorFromDict(args["action"])
                : undefined,
            });
            deviceCode = issued.deviceCode;
            linkSecret = issued.linkSecret;
            if ("has_action_digest" in expect) {
              const has = "action_digest" in issued.response;
              assert.equal(has, expect["has_action_digest"], ctx);
            }
            if ("expires_in" in expect) {
              assert.equal(issued.response.expires_in, expect["expires_in"], ctx);
            }
            break;
          }
          case "open_link": {
            const seat = await openLink(store, policy, linkSecret, now);
            assert.equal(seat !== null, expect["ok"], ctx);
            break;
          }
          case "approve": {
            const session = await store.getByDeviceHash(await sha256Hex(deviceCode));
            assert.ok(session !== null, ctx);
            const ok = await approve(
              store,
              session,
              (args["payload"] as Record<string, unknown> | undefined) ?? null,
              now,
            );
            assert.equal(ok, expect["ok"], ctx);
            break;
          }
          case "consume": {
            const res = await consume(
              store,
              typeof args["device_code"] === "string" ? args["device_code"] : deviceCode,
              String(args["client_id"]),
              args["action"] as Record<string, unknown> | undefined,
              now,
            );
            assert.equal(res.status, expect["result"], ctx);
            if (res.status === "approved" && "payload" in expect) {
              assert.deepEqual(res.payload, expect["payload"], ctx);
            }
            break;
          }
          case "poll": {
            const res = await poll(
              store,
              typeof args["device_code"] === "string" ? args["device_code"] : deviceCode,
              String(args["client_id"]),
              now,
            );
            assert.equal(res.status, expect["result"], ctx);
            break;
          }
          default:
            assert.fail(`unknown action scenario op: ${step.op}`);
        }
      }
    });
  }
});

describe("action descriptor validation (TS)", () => {
  const base: ActionDescriptor = {
    action_id: "act_1",
    action_type: "email",
    operation: "send",
    client_id: "cli_1",
    resource: "https://example.com/api",
    created_at: 1000,
  };

  it("rejects floats, non-integers and out-of-range numbers", () => {
    assert.throws(
      () => canonicalize({ amount: 4.99 }),
      (e: unknown) => e instanceof ActionBindingError && /floats/.test((e as Error).message),
    );
    assert.throws(() => canonicalize({ big: Number.MAX_SAFE_INTEGER + 1 }), ActionBindingError);
    assert.throws(() => canonicalize({ nan: Number.NaN }), ActionBindingError);
  });

  it("rejects lone surrogates and non-object parameters", () => {
    assert.throws(() => canonicalize({ bad: "\ud800" }), ActionBindingError);
    assert.throws(() => descriptorFromDict({ ...base, parameters: [1, 2] }), ActionBindingError);
    assert.throws(() => descriptorFromDict({ ...base, effects: [1] }), ActionBindingError);
    assert.throws(() => descriptorFromDict({ ...base, version: 99 }), /version/);
    assert.throws(() => descriptorFromDict({ action_id: "x" }), /missing required/);
    assert.throws(() => descriptorFromDict({ ...base, surprise: 1 }), /unknown descriptor fields/);
  });

  it("sorts keys by Unicode code point and ignores input order", () => {
    const a = canonicalize({ b: 1, a: 2, "é": 3, z: 4 });
    const b = canonicalize({ z: 4, "é": 3, a: 2, b: 1 });
    assert.equal(a, b);
    assert.equal(a, '{"a":2,"b":1,"z":4,"é":3}');
  });

  it("descriptor expiry uses <= semantics", () => {
    assert.equal(descriptorIsExpired({ ...base, expires_at: 5000 }, 4999), false);
    assert.equal(descriptorIsExpired({ ...base, expires_at: 5000 }, 5000), true);
    assert.equal(descriptorIsExpired(base, 999999999), false);
  });

  it("to_dict round trip preserves digest", async () => {
    const d = descriptorFromDict({ ...base, parameters: { x: [true, null, "s"] } });
    const again = descriptorFromDict(descriptorToDict(d));
    assert.equal(await descriptorDigest(again), await descriptorDigest(d));
  });

  it("field mutation changes the digest", async () => {
    const d = descriptorFromDict({ ...base, target: "user@example.com" });
    const mutated = descriptorFromDict({ ...base, target: "attacker@evil.example" });
    assert.notEqual(await descriptorDigest(mutated), await descriptorDigest(d));
  });
});

describe("consume binding end-to-end (TS)", () => {
  const ACTION: ActionDescriptor = {
    version: 1,
    action_id: "act_e2e",
    action_type: "email",
    operation: "send",
    client_id: "cli_1",
    resource: "https://example.com/api",
    target: "user@example.com",
    parameters: { subject: "Hello" },
    effects: ["send"],
    created_at: 1000,
    expires_at: 2000,
  };

  async function approvedSession(store: MemoryStore) {
    const policy = Policy.stepUp();
    const issued = await startDevice(store, policy, {
      clientId: "cli_1",
      scope: "send",
      resource: "https://example.com/api",
      verificationUri: "https://example.com/connect",
      now: 1000,
      purpose: "step_up",
      action: ACTION,
    });
    const seat = await openLink(store, policy, issued.linkSecret, 1010);
    assert.ok(seat !== null);
    const session = await store.getByDeviceHash(await sha256Hex(issued.deviceCode));
    assert.ok(session !== null && session.state === DeviceState.WAITING);
    assert.equal(await approve(store, session, { ticket: "t" }, 1015), true);
    return issued.deviceCode;
  }

  it("consumes exactly once with the matching action", async () => {
    const store = new MemoryStore();
    const deviceCode = await approvedSession(store);
    const res = await consume(store, deviceCode, "cli_1", ACTION, 1030);
    assert.equal(res.status, "approved");
    const again = await consume(store, deviceCode, "cli_1", ACTION, 1031);
    assert.equal(again.status, "invalid_grant");
  });

  it("fails closed on tampered target and burns the grant", async () => {
    const store = new MemoryStore();
    const deviceCode = await approvedSession(store);
    const res = await consume(store, deviceCode, "cli_1", { ...ACTION, target: "evil@x.io" }, 1030);
    assert.equal(res.status, "action_mismatch");
    const after = await poll(store, deviceCode, "cli_1", 1031);
    assert.equal(after.status, "invalid_grant");
  });

  it("fails closed when the action is omitted on a bound session", async () => {
    const store = new MemoryStore();
    const deviceCode = await approvedSession(store);
    const res = await consume(store, deviceCode, "cli_1", undefined, 1030);
    assert.equal(res.status, "action_mismatch");
  });

  it("rejects mismatched client/resource at start", async () => {
    const store = new MemoryStore();
    await assert.rejects(
      startDevice(store, Policy.stepUp(), {
        clientId: "cli_other",
        scope: "send",
        resource: "https://example.com/api",
        verificationUri: "https://example.com/connect",
        action: ACTION,
      }),
      /client_id/,
    );
  });
});
