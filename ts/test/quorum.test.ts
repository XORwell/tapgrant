import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  cancelQuorum,
  castVote,
  createQuorum,
  getQuorum,
  MemoryQuorumStore,
  QuorumError,
  QuorumStoreFullError,
} from "../src/index.ts";

function setup(
  store = new MemoryQuorumStore(),
  options: {
    quorum_id?: string;
    initiator?: string;
    approvers?: string[];
    required?: number;
    deadline?: number;
    now?: number;
    separation_of_duties?: boolean;
  } = {},
) {
  return createQuorum(store, options.quorum_id ?? "q-1", {
    initiator: options.initiator ?? "requester",
    approvers: options.approvers ?? ["a", "b", "c"],
    required: options.required ?? 2,
    deadline: options.deadline ?? 200,
    now: options.now ?? 100,
    separation_of_duties: options.separation_of_duties,
  });
}

describe("optional quorum state machine", () => {
  it("keeps partial approval pending and approves only at the threshold", () => {
    const store = new MemoryQuorumStore();
    assert.equal(setup(store).status, "pending");
    const partial = castVote(store, "q-1", "a", true, 101);
    assert.equal(partial.status, "pending");
    assert.deepEqual(partial.approvals, ["a"]);
    assert.equal(getQuorum(store, "q-1", 102).status, "pending");

    const approved = castVote(store, "q-1", "b", true, 102);
    assert.equal(approved.status, "approved");
    assert.deepEqual(approved.approvals, ["a", "b"]);
    assert.throws(() => castVote(store, "q-1", "c", true, 103), /cannot vote/);
  });

  it("supports the one-of-one boundary", () => {
    const store = new MemoryQuorumStore();
    setup(store, { approvers: ["solo"], required: 1 });
    assert.equal(castVote(store, "q-1", "solo", true, 101).status, "approved");
  });

  it("denies immediately and never later authorizes", () => {
    const store = new MemoryQuorumStore();
    setup(store);
    castVote(store, "q-1", "a", true, 101);
    const denied = castVote(store, "q-1", "b", false, 102);
    assert.equal(denied.status, "denied");
    assert.equal(denied.denied_by, "b");
    assert.deepEqual(denied.approvals, ["a"]);
    assert.throws(() => castVote(store, "q-1", "c", true, 103), /cannot vote/);
  });

  it("expires at the deadline boundary before accepting a vote", () => {
    const store = new MemoryQuorumStore();
    setup(store);
    assert.equal(castVote(store, "q-1", "a", true, 199).status, "pending");
    assert.equal(getQuorum(store, "q-1", 200).status, "expired");
    assert.throws(() => castVote(store, "q-1", "b", false, 200), /expired/);
  });

  it("enforces distinct eligible voters, separation of duties, and initiator cancellation", () => {
    const store = new MemoryQuorumStore();
    assert.throws(() => setup(store, { approvers: ["a", "a"] }), /distinct/);
    setup(store, {
      approvers: ["requester", "a", "b"],
      required: 2,
      separation_of_duties: true,
    });
    assert.throws(() => castVote(store, "q-1", "requester", true, 101), /initiator/);
    castVote(store, "q-1", "a", true, 101);
    assert.throws(() => castVote(store, "q-1", "a", true, 101), /already voted/);
    assert.equal(castVote(store, "q-1", "b", true, 101).status, "approved");

    setup(store, { quorum_id: "q-2" });
    assert.throws(() => cancelQuorum(store, "q-2", "other", 101), /only the initiator/);
    assert.equal(cancelQuorum(store, "q-2", "requester", 101).status, "cancelled");
  });

  it("rejects malformed configuration and bounds retained records", () => {
    assert.throws(() => setup(new MemoryQuorumStore(), { required: 0 }), QuorumError);
    assert.throws(() => setup(new MemoryQuorumStore(), { deadline: 100 }), QuorumError);
    assert.throws(() => setup(new MemoryQuorumStore(), { deadline: Number.MAX_SAFE_INTEGER + 1 }), /safe integer/);
    assert.throws(() => setup(new MemoryQuorumStore(), { approvers: [""] }), QuorumError);
    const sparse = new Array<string>(1);
    assert.throws(() => setup(new MemoryQuorumStore(), { approvers: sparse }), QuorumError);
    const store = new MemoryQuorumStore(1);
    setup(store);
    assert.throws(() => setup(store), /already exists/);
    assert.throws(() => setup(store, { quorum_id: "q-2" }), QuorumStoreFullError);
  });

  it("serializes concurrent votes without exceeding the threshold", async () => {
    const store = new MemoryQuorumStore();
    setup(store, { approvers: Array.from({ length: 12 }, (_, i) => `a${i}`), required: 4 });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        Promise.resolve().then(() => {
          try {
            return castVote(store, "q-1", `a${i}`, true, 101);
          } catch {
            return null;
          }
        }),
      ),
    );
    const final = getQuorum(store, "q-1", 101);
    assert.equal(final.status, "approved");
    assert.equal(final.approvals.length, 4);
    assert.equal(results.filter((result) => result !== null).length, 4);
  });
});
