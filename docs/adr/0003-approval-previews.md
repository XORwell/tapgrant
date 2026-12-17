# ADR-0003: Structured approval previews

## Status

Accepted (2026-12-17). Implements issue #12 (P0-02).

## Context

Approval pages showed only `summary` + `effects`. Users could not see the
exact recipient, a before/after diff, amounts or attachments, and
agent-provided text was indistinguishable from application-verified data.

## Decision

A versioned **ApprovalPreview** (`tapgrant/preview.py`, `ts/src/preview.ts`)
attached to the session at `start`, rendered as a safe HTML fragment on the
approval page:

- **Verified vs declared:** application-computed fields (title, target,
  amount, diff, attachments, consequences, disclosure flag) render in a
  `verified` section; agent-supplied free text renders separately under
  "Angaben des Agenten (nicht geprüft)" in a collapsed `<details>`.
- **Safety:** all values are plain strings/integers, escaped at render; the
  fragment contains no scripts/styles/event handlers and fits the existing
  CSP. Malformed stored previews are skipped (page still renders).
- **Consistency:** when the session binds an action descriptor (ADR-0001),
  `preview.action_digest` must match it — `start` enforces this and
  auto-fills the digest when omitted. A mismatched preview is rejected at
  session creation (fail closed).
- **Money:** integer minor units + ISO 4217 currency; formatted as
  German-locale `50,00 EUR` without floats.
- **Bounds:** sections are capped (50 changes, 20 attachments/consequences/
  declared entries, 500-char strings); omissions render an explicit
  truncation note with counts.
- **Redaction:** `preview.redact([...])` / `redactPreview(...)` returns a
  redacted copy; applications apply it server-side before `start`.
- **Parity:** `render_preview_html` / `renderPreviewHtml` produce
  byte-identical fragments, pinned by `preview_vectors` in
  `spec/conformance.json`.
- **Progressive disclosure:** simple actions keep the existing simple card;
  the preview block only appears when a preview is attached. Complex declared
  metadata is collapsed by default.

## Alternatives considered

- **Free-form HTML/Markdown previews:** rejected; untrusted content must
  never become executable markup.
- **Client-side rendering from JSON:** rejected for the default pages; the
  zero-dependency, CSP-locked pages render server-side. The demo app may
  render the same JSON client-side.
- **Embedding previews in the action descriptor:** rejected; the descriptor
  is the security-bound minimal action, the preview is presentational and
  may be redacted without changing the bound action.

## Consequences

- New optional `preview` parameter on `start`/`startDevice`; sessions
  without a preview render exactly as before.
- Previews are stored in session meta (digest-bound when an action is bound)
  and live only as long as the session.
- Five reference example payloads are documented in the README
  ("Approval previews") and exercised by tests.

## Compatibility impact

Fully additive; no wire or storage changes.
