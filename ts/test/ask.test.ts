import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TapGrant } from "../src/http.ts";
import { Policy } from "../src/models.ts";
import { MemoryStore } from "../src/store.ts";

const tg = () =>
  new TapGrant({
    store: new MemoryStore(),
    policy: Policy.compareCode(),
    verificationUri: "https://example.test/connect",
    getPerson: () => ({ id: "p1", data: {} }),
    onApprove: () => ({ access_token: "must-not-leak" }),
  });

const form = (path: string, fields: [string, string][], headers: Record<string, string> = {}) =>
  new Request(`https://example.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields),
  });

async function startAsk(app: TapGrant, ask: unknown) {
  return app.handle(
    new Request("https://example.test/device", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: "c1", scope: "ask", resource: "https://api.test", ask }),
    }),
  );
}

async function seat(app: TapGrant, started: Record<string, string>) {
  const link = started["verification_uri_complete"]!.split("?c=")[1]!;
  const opened = await app.handle(new Request(`https://example.test/connect?c=${link}`));
  return { Cookie: opened.headers.get("set-cookie")!.split(";")[0]! };
}

const token = (app: TapGrant, s: Record<string, string>) =>
  app.handle(form("/token", [["device_code", s["device_code"]!], ["client_id", "c1"]]));

describe("ask request kind (HTTP)", () => {
  it("round-trips a multi-select answer exactly once and escapes the question", async () => {
    const app = tg();
    const res = await startAsk(app, {
      question: "Which <b>repos</b>?",
      multi_select: true,
      options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
    });
    const started = (await res.json()) as Record<string, string>;
    assert.equal(started["kind"], "ask");
    const headers = await seat(app, started);
    const page = await (await app.handle(new Request("https://example.test/connect", { headers }))).text();
    assert.ok(page.includes("&lt;b&gt;repos&lt;/b&gt;") && !page.includes("<b>repos</b>"));
    const done = await app.handle(form("/connect", [["choice", "answer"], ["selected", "b"], ["selected", "a"]], headers));
    assert.equal(done.status, 200);
    const first = await token(app, started);
    const body = (await first.json()) as Record<string, unknown>;
    assert.equal(body["state"], "answered");
    assert.deepEqual(body["answer"], { selected: ["a", "b"] });
    assert.equal(typeof body["answered_at"], "number");
    assert.equal("access_token" in body, false);
    assert.equal((await token(app, started)).status, 400);
  });

  it("rejects bad answers, mismatched choices and invalid specs", async () => {
    const app = tg();
    const started = (await (await startAsk(app, { question: "Subject?", free_text: true })).json()) as Record<string, string>;
    const headers = await seat(app, started);
    assert.equal((await app.handle(form("/connect", [["choice", "answer"], ["text", "x".repeat(2001)]], headers))).status, 400);
    assert.equal((await app.handle(form("/connect", [["choice", "yes"]], headers))).status, 400);
    assert.equal((await token(app, started)).status, 202);
    assert.equal((await startAsk(app, { question: "Q", options: [{ id: "a", label: "A" }] })).status, 400);
  });
});
