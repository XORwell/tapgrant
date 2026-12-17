import assert from "node:assert/strict";
import { it } from "node:test";

import { MCPApprovalError, MCPApprovalGate, requiresApproval } from "../src/mcp.ts";
import { approve, deny, getSeated, openLink } from "../src/core.ts";
import { MemoryStore } from "../src/store.ts";
import { Policy } from "../src/models.ts";

function createGate(decision: "approve" | "deny", mutate?: Record<string, unknown>) {
  const store = new MemoryStore();
  const policy = Policy.linkOnly();
  const gate = new MCPApprovalGate({
    store,
    policy,
    clientId: "mcp-test",
    resource: "https://documents.example/mcp",
    verificationUri: "https://tapgrant.example/connect",
    pollInterval: 1,
    notify: async (request) => {
      assert.equal(request.status, "pending");
      const link = new URL(request.approvalUrl).searchParams.get("c")!;
      const seat = await openLink(store, policy, link);
      assert.ok(seat);
      const session = await getSeated(store, seat!);
      assert.ok(session);
      assert.equal((session!.meta["preview"] as Record<string, unknown>)["title"], "MCP action details");
      assert.deepEqual(
        (session!.meta["action"] as Record<string, unknown>)["effects"],
        [request.effect],
      );
      if (mutate) (mutate["payload"] as Record<string, unknown>)["document_id"] = "changed";
      if (decision === "approve") assert.equal(await approve(store, session!), true);
      else assert.equal(await deny(store, session!), true);
    },
  });
  return { gate, store };
}

function preview(arguments_: Readonly<Record<string, unknown>>) {
  const payload = arguments_["payload"] as Record<string, unknown> | undefined;
  const target = arguments_["document_id"] ?? payload?.["document_id"] ?? "document collection";
  return { title: "MCP action details", target: String(target) };
}

it("approves and consumes the bound action immediately before execution", async () => {
  const { gate } = createGate("approve");
  const calls: unknown[] = [];
  const sendDocument = requiresApproval(
    gate,
    { toolName: "send_document", effect: "I", operation: "send_document", preview },
    async (args) => {
      calls.push(args["document_id"]);
      return "sent";
    },
  );
  assert.equal(await sendDocument({ document_id: "doc-1" }), "sent");
  assert.deepEqual(calls, ["doc-1"]);
});

it("treats a pending request as pending and denies execution after refusal", async () => {
  const { gate } = createGate("deny");
  const updateDraft = requiresApproval(
    gate,
    { toolName: "update_draft", effect: "C", preview },
    async () => assert.fail("denied tool must not execute"),
  );
  await assert.rejects(updateDraft({ document_id: "doc-1" }), (error: unknown) =>
    error instanceof MCPApprovalError && error.status === "denied",
  );
});

it("rejects argument changes made while approval is pending", async () => {
  const args: Record<string, unknown> = { payload: { document_id: "doc-1" } };
  const { gate } = createGate("approve", args);
  const updateDraft = requiresApproval(
    gate,
    { toolName: "update_draft", effect: "C", preview },
    async () => assert.fail("changed action must not execute"),
  );
  await assert.rejects(updateDraft(args), (error: unknown) =>
    error instanceof MCPApprovalError && error.status === "action_mismatch",
  );
});

it("expires an unanswered request without running the tool", async () => {
  const store = new MemoryStore();
  const gate = new MCPApprovalGate({
    store,
    policy: Policy.linkOnly(),
    clientId: "mcp-test",
    resource: "https://documents.example/mcp",
    verificationUri: "https://tapgrant.example/connect",
    timeout: 5,
    pollInterval: 1,
    notify: (request) => assert.equal(request.status, "pending"),
  });
  const listDocuments = requiresApproval(
    gate,
    { toolName: "list_documents", effect: "R", preview },
    async () => assert.fail("expired tool must not execute"),
  );
  await assert.rejects(listDocuments({}), (error: unknown) =>
    error instanceof MCPApprovalError && error.status === "expired",
  );
});

it("passes the exact approved argument snapshot despite a later caller mutation", async () => {
  const { gate, store } = createGate("approve");
  const payload: Record<string, unknown> = { document_id: "doc-1" };
  const deleteSession = store.delete.bind(store);
  store.delete = (session) => {
    payload["document_id"] = "changed-after-check";
    return deleteSession(session);
  };
  const updateDraft = requiresApproval(
    gate,
    { toolName: "update_draft", effect: "C", preview },
    async (args) => (args["payload"] as Record<string, unknown>)["document_id"],
  );

  assert.equal(await updateDraft({ payload }), "doc-1");
});
