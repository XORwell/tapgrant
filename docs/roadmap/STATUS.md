# TapGrant Evolution — Status

_Last updated: 2026-12-17_

## Repository assessment (verified)

- Single Python package `tapgrant/` (zero deps) + zero-dependency Web-Standard TypeScript core in `ts/src/`.
- Shared single source of truth: `spec/protocol.json` → `scripts/codegen.py` → `tapgrant/_spec.py` + `ts/src/spec.ts` (CI `--check`).
- 13 cross-language conformance scenarios in `spec/conformance.json` (+ 2 action vectors + 4 action scenarios added by P0-01).
- Storage: `MemoryStore`, `SQLiteStore` (atomic `transaction`/`consume_link`/`decide`), plus a fallback in-process lock for custom stores.
- HTTP layer: stdlib sidecar (`tapgrant serve`), FastAPI router, MCP approval proxy (`tapgrant proxy`), Docker image.
- Existing issues #1–#9 cover adjacent ideas; roadmap issues #10–#22 cross-reference rather than duplicate them.

## Baseline (2026-12-17, pre-change)

- `python scripts/codegen.py --check` → OK.
- Python `pytest -q` → **106 passed**.
- TypeScript `node --experimental-strip-types --test ts/test/conformance.test.ts` → **35 passed**.

## GitHub project management

- Labels created: security, protocol, architecture, developer-experience, testing, python, typescript, mcp, priority/p0, priority/p1, priority/p2.
- Tracking issue: **#10** (full roadmap table + dependency map).
- Feature issues: #11 (P0-01), #12 (P0-02), #13 (P0-03), #14 (P1-04), #16 (P1-05), #17 (P1-06), #15 (P1-07), #18 (P2-08), #20 (P2-09), #19 (P2-10), #21 (M4 docs), #22 (M4 demo/examples).
- Milestone creation via API was permission-blocked; M1–M4 are tracked in issue titles and the #10 table.

## Work items

| ID | Issue | Status |
|----|-------|--------|
| P0-01 | #11 | Implemented — PR #23 (`feat/action-binding`) |
| P0-02 | #12 | Implemented — PR #25 (`feat/approval-previews`, stacked on #24) |
| P0-03 | #13 | Implemented — PR #24 (`feat/approval-receipts`, stacked on #23) |
| P1-04–07 | #14–#17 | planned |
| P2-08–10 | #18–#20 | planned |
| M4 | #21, #22 | partial (ADR-0001/0002/0003, traceability, this doc) |

**Milestone M1 (Verifiable Action Approval) is fully implemented** as the
3-PR stack #23 → #24 → #25. CI runs on the PRs show `action_required`
(workflow approval needed by a maintainer); all suites were validated
locally: Python 181 passed, TS 38 + 35 passed, codegen in sync.

## Technical decisions

- Canonicalization: RFC 8785 compatible restricted subset (no floats, no lone surrogates, safe integers only, code-point key ordering) — see `docs/adr/0001-action-binding.md`.
- Money: integer minor units + ISO 4217 currency string; no floats.
- Action-mismatch semantics: fail closed, approval consumed; changed action ⇒ new approval.
- Receipts: authorization evidence only; optional HMAC-SHA256 via pluggable provider; no non-repudiation claims — see `docs/adr/0002-approval-receipts.md`.
- Previews: verified vs declared separation, byte-identical HTML across languages, caps + truncation notes, server-side redaction — see `docs/adr/0003-approval-previews.md`.

## Known issue in working tree

- `ts/test/conformance.test.ts` has a locally-added `action_vectors` describe block whose import line could not be added (file write permission was denied mid-session). The block is redundant with `ts/test/action.test.ts`; the file was therefore **excluded from the P0-01 commit**, so committed state passes CI. Local fix: add `actionDigest, canonicalizeDescriptor, descriptorDigest, descriptorFromDict` to the `../src/index.ts` import list, or delete the local block.

## Next steps

1. P0-02 Approval Preview & Diff (#12).
2. P0-03 Verifiable Approval Receipts (#13).
3. P1 features in dependency order (#14 → #16 → #17 → #15), then P2 (#18, #20, #19), then M4 (#21, #22).
