import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createDelegation, validateDelegation } from "../src/index.ts";

const AUTHORITY = { operation: ["read", "write"], resource: "invoice-7" };
const SCOPE = { operation: "read", resource: "invoice-7" };
const ACTION = { operation: "read", resource: "invoice-7", client_id: "billing" };

function grant(overrides: Record<string, unknown> = {}) {
  return createDelegation({
    delegationId: "grant-1",
    delegatorId: "user-1",
    delegateId: "user-2",
    scope: SCOPE,
    authority: AUTHORITY,
    expiresAt: 200,
    now: 100,
    ...overrides,
  } as Parameters<typeof createDelegation>[0]);
}

describe("delegated approval helpers", () => {
  it("authorizes with actual approver attribution", () => {
    const result = validateDelegation({
      delegation: grant(), approverId: "user-2", action: ACTION, now: 199,
    });
    assert.equal(result.authorized, true);
    assert.equal(result.actualApproverId, "user-2");
    assert.equal(result.delegatorId, "user-1");
    assert.deepEqual(result.delegationChain, ["grant-1"]);
  });

  it("fails closed at expiry, identity, scope, and attribute boundaries", () => {
    const cases = [
      [{ now: 200 }, "expired"],
      [{ approverId: "user-3" }, "approver_mismatch"],
      [{ action: { operation: "write", resource: "invoice-7" } }, "scope_mismatch"],
      [{ action: { operation: "read" } }, "missing_attribute"],
      [{ action: { ...ACTION, extra: "x" } }, "invalid_action"],
    ] as const;
    for (const [overrides, reason] of cases) {
      const result = validateDelegation({
        delegation: grant(),
        approverId: "user-2",
        action: ACTION,
        now: 199,
        ...overrides,
      });
      assert.equal(result.authorized, false);
      assert.equal(result.reason, reason);
      assert.equal(result.actualApproverId, null);
    }
  });

  it("requires a bounded root scope within the delegator's authority", () => {
    assert.throws(() => grant({ scope: { operation: "admin", resource: "invoice-7" } }), /exceeds/);
    assert.throws(() => grant({ scope: { operation: "*" } }), /scope/);
    assert.throws(() => grant({ authority: undefined }), /authority/);
  });

  it("rejects negative monetary amounts and malformed currencies", () => {
    assert.throws(() => grant({
      scope: { amount_minor: -1 },
      authority: { amount_minor: [-1, 0] },
    }), /scope/);
    assert.throws(() => grant({
      scope: { currency: "eur" },
      authority: { currency: ["eur"] },
    }), /scope/);

    const monetary = grant({
      scope: { amount_minor: 1000, currency: "EUR" },
      authority: { amount_minor: [0, 1000], currency: "EUR" },
    });
    const result = validateDelegation({
      delegation: monetary,
      approverId: "user-2",
      action: { amount_minor: -1, currency: "EUR" },
      now: 120,
    });
    assert.equal(result.authorized, false);
    assert.equal(result.reason, "invalid_action");
  });

  it("narrows child scope and propagates ancestor revocation", () => {
    const parent = grant();
    const child = createDelegation({
      delegationId: "grant-2",
      delegatorId: "user-2",
      delegateId: "user-3",
      scope: SCOPE,
      expiresAt: 180,
      now: 110,
      parent,
    });
    const result = validateDelegation({
      delegation: child,
      approverId: "user-3",
      action: ACTION,
      now: 120,
      revokedIds: new Set(["grant-1"]),
    });
    assert.equal(child.depth, 2);
    assert.equal(result.reason, "revoked");
    assert.throws(() => createDelegation({
      delegationId: "grant-3",
      delegatorId: "user-2",
      delegateId: "user-3",
      scope: { operation: "read" },
      expiresAt: 180,
      now: 110,
      parent,
    }), /parent authority/);
  });

  it("does not extend parent expiry or exceed the configured depth", () => {
    const parent = grant({ expiresAt: 150 });
    assert.throws(() => createDelegation({
      delegationId: "grant-2",
      delegatorId: "user-2",
      delegateId: "user-3",
      scope: SCOPE,
      expiresAt: 151,
      now: 110,
      parent,
    }), /parent authority/);
    assert.throws(() => createDelegation({
      delegationId: "grant-2",
      delegatorId: "user-2",
      delegateId: "user-3",
      scope: SCOPE,
      expiresAt: 140,
      now: 110,
      parent,
      maxDepth: 1,
    }), /parent/);
  });

  it("fails closed when revocation lookup fails or attributes have wrong types", () => {
    assert.equal(validateDelegation({
      delegation: grant(),
      approverId: "user-2",
      action: ACTION,
      now: 120,
      isRevoked: () => { throw new Error("storage unavailable"); },
    }).reason, "revocation_check_failed");
    assert.equal(validateDelegation({
      delegation: grant(),
      approverId: "user-2",
      action: { operation: true, resource: "invoice-7" },
      now: 120,
    }).reason, "scope_mismatch");
  });
});
