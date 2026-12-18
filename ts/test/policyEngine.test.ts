import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { evaluatePolicy, type Policy } from "../src/policyEngine.ts";
import type { AuditEvent } from "../src/events.ts";

const action = {
  action_id: "act_1",
  action_type: "payment",
  operation: "send",
  client_id: "client",
  resource: "payments",
  agent_id: "agent",
  parameters: { amount_minor: 5000, currency: "EUR" },
  effects: ["transfer"],
};

describe("policy engine", () => {
  it("uses ordered first-match rules and returns an explainable trace", () => {
    const policy: Policy = {
      rules: [
        { id: "block", when: { action_type: "payment" }, decision: "DENY" },
        { id: "allow", when: {}, decision: "ALLOW" },
      ],
    };

    assert.deepEqual(evaluatePolicy(action, policy), {
      decision: "DENY",
      rule_id: "block",
      reason: "matched rule block",
      trace: ["block:matched"],
    });
  });

  it("matches the threshold boundary and preserves all four decisions", () => {
    const policy: Policy = {
      rules: [
        {
          id: "large-eur-transfer",
          when: { amount_minor: { gte: 5000 }, currency: "EUR", rci_class: "I" },
          decision: "REQUIRE_STEP_UP",
          reason: "irreversible high-value transfer",
        },
        { id: "routine", when: {}, decision: "ALLOW" },
      ],
    };
    const equal = evaluatePolicy(action, policy, { rci_class: "I" });
    const below = evaluatePolicy(
      { ...action, parameters: { amount_minor: 4999, currency: "EUR" } },
      policy,
      { rci_class: "I" },
    );

    assert.equal(equal.decision, "REQUIRE_STEP_UP");
    assert.equal(equal.reason, "irreversible high-value transfer");
    assert.equal(below.decision, "ALLOW");
    for (const decision of ["ALLOW", "REQUIRE_APPROVAL", "REQUIRE_STEP_UP", "DENY"] as const) {
      assert.equal(evaluatePolicy(action, { rules: [{ id: "r", when: {}, decision }] }).decision, decision);
    }
  });

  it("emits correlated policy events without affecting decisions", () => {
    const events: AuditEvent[] = [];
    const result = evaluatePolicy(
      action,
      { rules: [{ id: "allow", when: {}, decision: "ALLOW" }] },
      {},
      {
        eventSink: (event) => {
          events.push(event);
        },
        correlationId: "b1c2a3d4-e5f6-4789-8abc-0123456789ab",
        policyId: "production",
      },
    );
    assert.equal(result.decision, "ALLOW");
    assert.equal(events[0]!.event_type, "policy_evaluated");
    assert.equal(events[0]!.correlation_id, "b1c2a3d4-e5f6-4789-8abc-0123456789ab");
    assert.deepEqual(events[0]!.attributes, {
      decision: "ALLOW",
      rule_id: "allow",
      policy_id: "production",
    });

    assert.equal(
      evaluatePolicy(
        action,
        { rules: [{ id: "deny", when: {}, decision: "DENY" }] },
        {},
        { eventSink: () => { throw new Error("sink unavailable"); } },
      ).decision,
      "DENY",
    );
  });

  it("defaults missing/unknown classifications to approval and rejects unknown policy attrs", () => {
    const policy: Policy = {
      rules: [{ id: "irreversible", when: { rci_class: "I" }, decision: "ALLOW" }],
    };

    assert.equal(evaluatePolicy(action, policy).decision, "REQUIRE_APPROVAL");
    assert.equal(evaluatePolicy(action, policy, { rci_class: "unknown" }).decision, "REQUIRE_APPROVAL");
    assert.equal(evaluatePolicy(action, policy, { rci_class: [] }).decision, "REQUIRE_APPROVAL");
    assert.equal(
      evaluatePolicy(action, { rules: [{ id: "bad-attr", when: { mystery: true }, decision: "ALLOW" }] }).decision,
      "DENY",
    );
  });

  it("fails closed on malformed rules even after an earlier match", () => {
    const result = evaluatePolicy(action, {
      rules: [
        { id: "allow-all", when: {}, decision: "ALLOW" },
        { id: "bad", when: { amount_minor: { eval: "1" } }, decision: "DENY" },
      ],
    });
    assert.equal(result.decision, "DENY");
    assert.equal(result.rule_id, null);
    assert.deepEqual(result.trace, ["invalid_policy"]);
  });

  it("supports effect matching and rejects invalid context", () => {
    assert.equal(
      evaluatePolicy(action, {
        rules: [{ id: "transfer", when: { effects: { contains: "transfer" } }, decision: "DENY" }],
      }).decision,
      "DENY",
    );
    assert.equal(evaluatePolicy(action, { rules: [] }, { extra: true } as never).decision, "DENY");
  });

  it("bounds rule and effect processing", () => {
    const oversizedPolicy = {
      rules: Array.from({ length: 257 }, (_, index) => ({
        id: String(index),
        when: {},
        decision: "ALLOW" as const,
      })),
    };
    const effectsPolicy: Policy = {
      rules: [{ id: "effect", when: { effects: { contains: "transfer" } }, decision: "ALLOW" }],
    };

    assert.equal(evaluatePolicy(action, oversizedPolicy).decision, "DENY");
    assert.equal(
      evaluatePolicy({ ...action, effects: Array(257).fill("transfer") }, effectsPolicy).decision,
      "REQUIRE_APPROVAL",
    );
  });
});
