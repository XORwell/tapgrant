/**
 * Tests for structured approval previews (P0-02), including the shared
 * preview_vectors conformance vector (byte-identical HTML with Python).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  MAX_CHANGES,
  PreviewError,
  REDACTED,
  checkPreviewBinding,
  formatAmount,
  previewFromDict,
  redactPreview,
  renderPreviewHtml,
  type ApprovalPreview,
} from "../src/preview.ts";
import { escapeHtml, renderApprovalPage } from "../src/page.ts";
import { openLink, sha256Hex, startDevice } from "../src/core.ts";
import { Policy } from "../src/models.ts";
import { MemoryStore } from "../src/store.ts";
import { descriptorDigest } from "../src/action.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const conformance = JSON.parse(readFileSync(join(root, "spec", "conformance.json"), "utf8")) as {
  preview_vectors: { preview: Record<string, unknown>; expected_html: string }[];
};

const XSS = '<script>alert("x")</script>';

function makePreview(overrides: Partial<ApprovalPreview> = {}): ApprovalPreview {
  return {
    title: "E-Mail senden",
    target: "user@example.com",
    amount_minor: 5000,
    currency: "EUR",
    external_disclosure: true,
    consequences: ["Wird gesendet"],
    changes: [{ field: "status", change: "modified", before: "draft", after: "sent" }],
    attachments: [{ name: "cv.pdf", content_type: "application/pdf", size_bytes: 1024 }],
    declared: { agent_note: "alles ok" },
    ...overrides,
  };
}

describe("conformance: preview_vectors", () => {
  it("renders byte-identical HTML to Python", () => {
    assert.ok(conformance.preview_vectors.length >= 1);
    for (const vector of conformance.preview_vectors) {
      assert.equal(renderPreviewHtml(previewFromDict(vector.preview), escapeHtml), vector.expected_html);
    }
  });
});

describe("preview validation (TS)", () => {
  it("requires a title and supported version", () => {
    assert.throws(() => previewFromDict({ version: 1 }), /title/);
    assert.throws(() => previewFromDict({ title: "x", version: 9 }), /version/);
  });

  it("enforces amount/currency pairing and integer minor units", () => {
    assert.throws(() => previewFromDict({ title: "x", amount_minor: 100 }), /together/);
    assert.throws(() => previewFromDict({ title: "x", amount_minor: 100, currency: "EURO" }), /ISO 4217/);
    assert.throws(() => previewFromDict({ title: "x", amount_minor: 4.99, currency: "EUR" }), /integer/);
  });

  it("rejects invalid change kinds", () => {
    assert.throws(
      () => previewFromDict({ title: "x", changes: [{ field: "a", change: "tweaked" }] }),
      /change kind/,
    );
  });

  it("formats amounts without floats", () => {
    assert.equal(formatAmount(5000, "EUR"), "50,00 EUR");
    assert.equal(formatAmount(5, "EUR"), "0,05 EUR");
    assert.equal(formatAmount(-1234, "USD"), "-12,34 USD");
  });
});

describe("preview capping and truncation (TS)", () => {
  it("caps sections and records omission counts", () => {
    const changes = Array.from({ length: 60 }, (_, i) => ({ field: `f${i}`, change: "added" as const, after: "v" }));
    const preview = previewFromDict({ title: "x", changes });
    assert.equal(preview.changes!.length, MAX_CHANGES);
    assert.equal(preview.truncated!["changes"], 10);
    assert.match(renderPreviewHtml(preview, escapeHtml), /\+10 weitere/);
  });
});

describe("preview redaction (TS)", () => {
  it("redacts target and declared keys without mutating the original", () => {
    const original = makePreview();
    const redacted = redactPreview(original, ["target", "declared:agent_note"]);
    assert.equal(redacted.target, REDACTED);
    assert.equal(redacted.declared!["agent_note"], REDACTED);
    assert.equal(original.target, "user@example.com");
    const html = renderPreviewHtml(redacted, escapeHtml);
    assert.ok(!html.includes("user@example.com"));
    assert.ok(!html.includes("alles ok"));
  });

  it("redacts amounts", () => {
    const redacted = redactPreview(makePreview(), ["amount"]);
    assert.ok(!renderPreviewHtml(redacted, escapeHtml).includes("50,00"));
  });
});

describe("preview binding consistency (TS)", () => {
  it("rejects digest mismatch and digest without bound action", async () => {
    const preview = makePreview({ action_digest: "0".repeat(64) });
    assert.throws(() => checkPreviewBinding(preview, null), /binds no action/);
    assert.throws(() => checkPreviewBinding(preview, "f".repeat(64)), /does not match/);
  });

  it("auto-fills the digest from the bound action at startDevice", async () => {
    const store = new MemoryStore();
    const action = {
      action_id: "a1",
      action_type: "email",
      operation: "send",
      client_id: "cli_1",
      resource: "https://example.com/api",
      created_at: 1000,
    };
    const preview = makePreview();
    const issued = await startDevice(store, Policy.stepUp(), {
      clientId: "cli_1",
      scope: "send",
      resource: "https://example.com/api",
      verificationUri: "https://example.com/connect",
      now: 1000,
      purpose: "step_up",
      action,
      preview,
    });
    assert.equal(preview.action_digest, await descriptorDigest(action));
    const session = await store.getByDeviceHash(await sha256Hex(issued.deviceCode));
    assert.ok(session !== null);
    const seat = await openLink(store, Policy.stepUp(), issued.linkSecret, 1010);
    assert.ok(seat !== null);
    const page = renderApprovalPage({
      session,
      personId: "p1",
      personData: { name: "Sam" },
      codeMode: "none",
    });
    assert.ok(page.includes('class="preview"'));
    assert.ok(page.includes("E-Mail senden"));
  });
});

describe("preview rendering safety (TS)", () => {
  it("escapes XSS payloads in every field", () => {
    const preview = makePreview({
      title: XSS,
      target: XSS,
      consequences: [XSS],
      changes: [{ field: XSS, change: "added", after: XSS }],
      attachments: [{ name: XSS, content_type: XSS }],
      declared: { [XSS]: XSS },
    });
    const html = renderPreviewHtml(preview, escapeHtml);
    assert.ok(!html.includes("<script>"));
    assert.ok(html.includes("&lt;script&gt;"));
  });

  it("distinguishes verified from declared content", () => {
    const html = renderPreviewHtml(makePreview(), escapeHtml);
    assert.ok(html.includes('<div class="verified">'));
    assert.ok(html.includes("Angaben des Agenten (nicht geprüft)"));
  });

  it("renders nothing for malformed stored previews", () => {
    const page = renderApprovalPage({
      session: {
        deviceHash: "x",
        linkHash: null,
        userCode: "",
        clientId: "c",
        scope: "s",
        resource: "r",
        state: "waiting",
        seatHash: null,
        until: 9999,
        interval: 5,
        slowerIntervalStep: 5,
        polledAt: null,
        answeredAt: null,
        approvedPayload: null,
        meta: { purpose: "step_up", preview: { version: 99, garbage: true } },
      },
      personId: "p1",
      personData: {},
      codeMode: "none",
    });
    assert.ok(!page.includes('class="preview"'));
  });
});
