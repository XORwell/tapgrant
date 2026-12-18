import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  EventValidationError,
  createAuditEvent,
  createCallbackSink,
  createConfiguredSink,
  createJsonlSink,
  emitAuditEvent,
  type AuditEvent,
} from "../src/events.ts";

const correlationId = "b1c2a3d4-e5f6-4789-8abc-0123456789ab";

describe("structured audit events", () => {
  it("creates versioned authentication events with correlation IDs", () => {
    const event = createAuditEvent("approval_granted", {
      correlationId,
      timestamp: "2025-01-02T03:04:05Z",
    });
    assert.equal(event.schema_version, 1);
    assert.equal(event.category, "authentication");
    assert.equal(event.event_type, "approval_granted");
    assert.equal(event.correlation_id, correlationId);
    assert.equal(event.timestamp, "2025-01-02T03:04:05.000Z");
  });

  it("keeps app-reported execution separate from auth events", () => {
    const event = createAuditEvent("execution_reported", {
      correlationId,
      attributes: {
        outcome: "succeeded",
        action_digest: "a".repeat(64),
        duration_ms: 42,
      },
    });
    assert.equal(event.category, "application");
    assert.equal(event.event_type, "execution_reported");
  });

  it("rejects raw token fields and invalid schema values", () => {
    assert.throws(
      () =>
        createAuditEvent("session_created", {
          attributes: { device_code: "tgd_secret" },
        }),
      EventValidationError,
    );
    assert.throws(
      () =>
        createAuditEvent("execution_reported", {
          correlationId: "device-code-secret",
          attributes: { outcome: "succeeded" },
        }),
      /correlation_id/,
    );
    assert.throws(
      () =>
        createAuditEvent("execution_reported", {
          attributes: { outcome: "failed", action_digest: "not-a-digest" },
        }),
      /action_digest/,
    );
    assert.throws(
      () =>
        createAuditEvent("execution_reported", {
          attributes: {},
        }),
      /outcome/,
    );
  });

  it("rejects policy identifiers with trailing line separators", () => {
    for (const identifier of ["rule\n", "policy\u2028", "a".repeat(129)]) {
      assert.throws(
        () =>
          createAuditEvent("policy_evaluated", {
            attributes: { decision: "ALLOW", rule_id: identifier },
          }),
        EventValidationError,
      );
    }
  });

  it("writes JSONL and isolates callback sink failures", async () => {
    const event = createAuditEvent("session_created", {
      correlationId,
      attributes: { purpose: "connect" },
    });
    const lines: string[] = [];
    await emitAuditEvent(event, createJsonlSink((line) => lines.push(line)));
    assert.equal(lines.length, 1);
    assert.ok(lines[0]!.endsWith("\n"));
    assert.equal(JSON.parse(lines[0]!).schema_version, 1);
    assert.ok(!lines[0]!.includes("tgd_secret"));

    let received = false;
    await emitAuditEvent(
      event,
      createCallbackSink((receivedEvent) => {
        received = receivedEvent === event;
      }),
    );
    assert.equal(received, true);
    await emitAuditEvent(event, createCallbackSink(() => Promise.reject(new Error("sink unavailable"))));
  });

  it("applies redaction and retention hooks", async () => {
    const event = createAuditEvent("execution_reported", {
      correlationId,
      attributes: { outcome: "succeeded", duration_ms: 42 },
    });
    const received: AuditEvent[] = [];
    const sink = createConfiguredSink((value) => {
      received.push(value);
    }, {
      redact: (original) => ({ outcome: original.attributes["outcome"] }),
      retain: (original) => original.category === "application",
    });
    await emitAuditEvent(event, sink);
    assert.equal(received.length, 1);
    assert.deepEqual(received[0]!.attributes, { outcome: "succeeded" });
    assert.equal(received[0]!.event_id, event.event_id);

    await emitAuditEvent(event, createConfiguredSink(
      (value) => {
        received.push(value);
      },
      { retain: () => false },
    ));
    assert.equal(received.length, 1);
  });

  it("matches and emits the shared Python/TypeScript event conformance vectors", async () => {
    const vectors = JSON.parse(readFileSync(
      new URL("../../spec/events-conformance.json", import.meta.url),
      "utf8",
    )) as {
      schema_version: number;
      correlation_id: string;
      vectors: Array<{
        event_type: Parameters<typeof createAuditEvent>[0];
        category: string;
        attributes: Record<string, string | number>;
      }>;
    };
    assert.equal(vectors.schema_version, 1);
    const emitted: AuditEvent[] = [];
    for (const vector of vectors.vectors) {
      const event = createAuditEvent(vector.event_type, {
        correlationId: vectors.correlation_id,
        attributes: vector.attributes,
      });
      assert.equal(event.category, vector.category);
      assert.deepEqual(event.attributes, vector.attributes);
      await emitAuditEvent(event, (value) => {
        emitted.push(value);
      });
    }
    assert.deepEqual(
      emitted.map((event) => event.event_type),
      vectors.vectors.map((vector) => vector.event_type),
    );
  });

  it("supports the required authorization lifecycle and policy taxonomy", () => {
    for (const eventType of [
      "session_created",
      "approval_requested",
      "approval_viewed",
      "approval_granted",
      "approval_denied",
      "approval_expired",
      "approval_cancelled",
      "authorization_consumed",
      "policy_evaluated",
    ] as const) {
      assert.equal(createAuditEvent(eventType).category, "authentication");
    }
    assert.equal(
      createAuditEvent("execution_reported", { attributes: { outcome: "failed" } }).category,
      "application",
    );
    assert.deepEqual(
      createAuditEvent("policy_evaluated", { attributes: { decision: "DENY" } }).attributes,
      { decision: "DENY" },
    );
  });
});
