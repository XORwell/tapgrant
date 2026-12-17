import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { descriptorDigest, descriptorFromDict, descriptorToDict, type ActionDescriptor } from "../src/action.ts";
import { IdentityError, identityFromDict } from "../src/identity.ts";
import { renderApprovalPage } from "../src/page.ts";
import type { DeviceSession } from "../src/models.ts";

const IDENTITY = {
  agent_id: "assistant-7",
  agent_name: "Research Assistant",
  agent_version: "2.1",
  agent_provider: "Example AI",
  client_id: "agent-client",
  instance_id: "run-42",
  initiating_user: "user-9",
  delegation_chain: ["user-9", "assistant-7"],
  identity_assurance: "authenticated",
};

const BASE: ActionDescriptor = {
  action_id: "a1",
  action_type: "email",
  operation: "send",
  client_id: "app-client",
  resource: "https://example.com/api",
};

describe("agent identity metadata", () => {
  it("round-trips through action descriptors", () => {
    const descriptor = descriptorFromDict({ ...BASE, identity: IDENTITY });
    const parsed = descriptorFromDict(descriptorToDict(descriptor));
    assert.deepEqual(parsed.identity, IDENTITY);
  });

  it("binds identity changes to a different action digest", async () => {
    const descriptor = descriptorFromDict({ ...BASE, identity: IDENTITY });
    const changed = descriptorFromDict({
      ...BASE,
      identity: { ...IDENTITY, agent_name: "Different Agent" },
    });
    assert.notEqual(await descriptorDigest(descriptor), await descriptorDigest(changed));
  });

  it("validates fields and defaults the assurance to self-declared", () => {
    assert.deepEqual(identityFromDict({ agent_id: "assistant" }), {
      agent_id: "assistant",
      identity_assurance: "self_declared",
    });
    for (const bad of [
      {},
      { agent_id: "" },
      { delegation_chain: ["assistant", ""] },
      { agent_id: "assistant", identity_assurance: "trusted" },
      { agent_id: "assistant", unexpected: true },
      { agent_id: "\ud800" },
    ]) {
      assert.throws(() => identityFromDict(bad), IdentityError);
    }
  });

  it("escapes identity content and presents application identity separately from claims", () => {
    const session: DeviceSession = {
      deviceHash: "h",
      linkHash: null,
      userCode: "",
      clientId: "app-client",
      scope: "send",
      resource: "https://example.com/api",
      state: "waiting",
      seatHash: null,
      until: 9999,
      interval: 5,
      slowerIntervalStep: 5,
      polledAt: null,
      answeredAt: null,
      approvedPayload: null,
      meta: {
        purpose: "step_up",
        action: {
          identity: { ...IDENTITY, agent_name: '<img src=x onerror="alert(1)">' },
        },
      },
    };
    const page = renderApprovalPage({
      session,
      personId: null,
      personData: {},
      codeMode: "none",
    });
    assert.ok(!page.includes("<img src=x"));
    assert.ok(page.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
    assert.ok(page.includes("Agent identity"));
    assert.ok(page.includes("not independently verified by TapGrant"));
    assert.ok(page.includes("app-client"));
  });

  it("omits malformed stored identity instead of breaking the page", () => {
    const session: DeviceSession = {
      deviceHash: "h",
      linkHash: null,
      userCode: "",
      clientId: "app-client",
      scope: "send",
      resource: "https://example.com/api",
      state: "waiting",
      seatHash: null,
      until: 9999,
      interval: 5,
      slowerIntervalStep: 5,
      polledAt: null,
      answeredAt: null,
      approvedPayload: null,
      meta: { action: { identity: { agent_id: "" } } },
    };
    const page = renderApprovalPage({ session, personId: null, personData: {}, codeMode: "none" });
    assert.ok(!page.includes("Agent identity"));
  });
});
