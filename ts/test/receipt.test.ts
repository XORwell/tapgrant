/**
 * Tests for verifiable approval receipts (P0-03), including shared
 * conformance vectors (receipt_vectors in spec/conformance.json).
 * All keys and identities are synthetic test data.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  DECISIONS,
  HmacSha256Provider,
  ReceiptError,
  approverReferenceFor,
  canonicalizeReceipt,
  issueReceipt,
  receiptFromDict,
  receiptToDict,
  signReceipt,
  verifyReceipt,
  type Receipt,
} from "../src/receipt.ts";
import { approve, openLink, sha256Hex, startDevice } from "../src/core.ts";
import { Policy, type DeviceSession } from "../src/models.ts";
import { MemoryStore } from "../src/store.ts";
import { descriptorFromDict } from "../src/action.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const conformance = JSON.parse(readFileSync(join(root, "spec", "conformance.json"), "utf8")) as {
  receipt_vectors: { receipt: Record<string, unknown>; canonical: string; digest: string }[];
};

const TEST_KEY = new Uint8Array(32).map((_, i) => i); // synthetic test key

describe("conformance: receipt_vectors", () => {
  it("canonicalizes receipts byte-identically to Python", async () => {
    assert.ok(conformance.receipt_vectors.length >= 1);
    const { createHash } = await import("node:crypto");
    for (const vector of conformance.receipt_vectors) {
      const receipt = receiptFromDict(vector.receipt);
      assert.equal(canonicalizeReceipt(receipt), vector.canonical);
      const digest = createHash("sha256").update(canonicalizeReceipt(receipt)).digest("hex");
      assert.equal(digest, vector.digest);
      const reparsed = receiptFromDict(JSON.parse(vector.canonical));
      assert.equal(canonicalizeReceipt(reparsed), vector.canonical);
    }
  });
});

async function decidedSession(bound: boolean): Promise<DeviceSession> {
  const store = new MemoryStore();
  const policy = Policy.stepUp();
  const issued = await startDevice(store, policy, {
    clientId: "cli_1",
    scope: "send",
    resource: "https://example.com/api",
    verificationUri: "https://example.com/connect",
    now: 1000,
    purpose: "step_up",
    action: bound
      ? descriptorFromDict({
          action_id: "act_1",
          action_type: "email",
          operation: "send",
          client_id: "cli_1",
          resource: "https://example.com/api",
          agent_id: "agent-007",
          created_at: 1000,
        })
      : undefined,
  });
  const seat = await openLink(store, policy, issued.linkSecret, 1010);
  assert.ok(seat !== null);
  const session = await store.getByDeviceHash(await sha256Hex(issued.deviceCode));
  assert.ok(session !== null);
  assert.equal(await approve(store, session, { ticket: "t" }, 1015), true);
  return session;
}

describe("receipt validation (TS)", () => {
  const base: Receipt = {
    receipt_id: "r1",
    decision: "approved",
    client_reference: "cli_1",
    resource: "https://example.com/api",
    approval_timestamp: 1015,
  };

  it("rejects malformed receipts", () => {
    assert.throws(() => receiptFromDict({ decision: "approved" }), /missing required/);
    assert.throws(() => receiptFromDict({ ...base, decision: "maybe" }), /decision/);
    assert.throws(() => receiptFromDict({ ...base, version: 2 }), /version/);
    assert.throws(() => receiptFromDict({ ...base, approval_timestamp: 1.5 }), /integer/);
    assert.throws(() => receiptFromDict({ ...base, signature: "ab" }), /together/);
    assert.throws(() => new HmacSha256Provider(new Uint8Array(8)), /16 bytes/);
  });

  it("issues receipts for all decisions with action linkage", async () => {
    const session = await decidedSession(true);
    for (const decision of DECISIONS) {
      const receipt = await issueReceipt(session, decision, { now: 1015 });
      assert.equal(receipt.decision, decision);
      assert.equal(receipt.action_id, "act_1");
      assert.ok(receipt.action_digest);
      assert.equal(receipt.agent_reference, "agent-007");
      assert.equal(await verifyReceipt(receiptToDict(receipt)), true);
    }
  });

  it("omits action fields for unbound sessions", async () => {
    const session = await decidedSession(false);
    const receipt = await issueReceipt(session, "denied", { now: 1015 });
    assert.equal(receipt.action_id, undefined);
    assert.equal(receipt.action_digest, undefined);
  });

  it("never embeds raw personal data in the canonical form", async () => {
    const session = await decidedSession(true);
    const ref = await approverReferenceFor("person_1");
    const receipt = await issueReceipt(session, "approved", { approverReference: ref, now: 1015 });
    assert.ok(!canonicalizeReceipt(receipt).includes("person_1"));
    assert.ok(ref.startsWith("sha256:"));
    assert.notEqual(await approverReferenceFor("person_2"), ref);
  });
});

describe("receipt signing (TS, synthetic key)", () => {
  it("sign/verify roundtrip and tamper detection", async () => {
    const provider = new HmacSha256Provider(TEST_KEY);
    const session = await decidedSession(true);
    const receipt = await issueReceipt(session, "approved", { now: 1015 });
    const signed = await signReceipt(receipt, provider);
    assert.equal(signed.signature_algorithm, "HS256");
    assert.equal(await verifyReceipt(receiptToDict(signed), provider), true);

    const tampered = receiptFromDict({ ...receiptToDict(signed), resource: "https://evil.example" });
    assert.equal(await verifyReceipt(receiptToDict(tampered), provider), false);

    const wrongKey = new HmacSha256Provider(new Uint8Array(32).map((_, i) => 31 - i));
    assert.equal(await verifyReceipt(receiptToDict(signed), wrongKey), false);
  });

  it("signature is excluded from the canonical form", async () => {
    const provider = new HmacSha256Provider(TEST_KEY);
    const session = await decidedSession(true);
    const receipt = await issueReceipt(session, "approved", { now: 1015 });
    const signed = await signReceipt(receipt, provider);
    assert.equal(canonicalizeReceipt(signed), canonicalizeReceipt(receipt));
  });

  it("signed receipts require a matching provider; unsigned reject one", async () => {
    const provider = new HmacSha256Provider(TEST_KEY);
    const session = await decidedSession(true);
    const unsigned = await issueReceipt(session, "approved", { now: 1015 });
    assert.equal(await verifyReceipt(receiptToDict(unsigned)), true);
    assert.equal(await verifyReceipt(receiptToDict(unsigned), provider), false);
    const signed = await signReceipt(unsigned, provider);
    assert.equal(await verifyReceipt(receiptToDict(signed)), false);
  });

  it("malformed receipts never verify", async () => {
    assert.equal(await verifyReceipt({ decision: "nonsense" }), false);
    assert.equal(await verifyReceipt("not a dict" as unknown as Record<string, unknown>), false);
  });

  it("rejects invalid decisions at issuance", async () => {
    const session = await decidedSession(true);
    await assert.rejects(issueReceipt(session, "maybe" as never), ReceiptError);
  });
});
