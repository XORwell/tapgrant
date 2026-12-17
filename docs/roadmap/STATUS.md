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
| P1-04 | #14 | implemented — PR #26 |
| P1-05 | #16 | implemented — PR #26 |
| P1-06 | #17 | implemented — PR #26 |
| P1-07 | #15 | partial — PR #26; opt-in HTTP lifecycle events, with cancellation, policy evaluation, and execution reporting caller-owned |
| P2-08–10 | #18–#20 | planned |
| M4 | #21, #22 | partial (architecture/protocol/security/deployment/migration/compatibility docs, ADRs, traceability, interactive demo scenarios in progress) |

**Milestone M1 (Verifiable Action Approval) is implemented** as the dependent
PR chain #23 → #24 → #25. CI runs on those PRs previously showed
`action_required` (workflow approval needed by a maintainer); current local
validation is Python 214 passed, TypeScript 97 passed, and generated protocol
files in sync. Native stack metadata was not registered.

## Technical decisions

- Canonicalization: RFC 8785 compatible restricted subset (no floats, no lone surrogates, safe integers only, code-point key ordering) — see `docs/adr/0001-action-binding.md`.
- Money: integer minor units + ISO 4217 currency string; no floats.
- Action-mismatch semantics: fail closed, approval consumed; changed action ⇒ new approval.
- Receipts: authorization evidence only; optional HMAC-SHA256 via pluggable provider; no non-repudiation claims — see `docs/adr/0002-approval-receipts.md`.
- Previews: verified vs declared separation, byte-identical HTML across languages, caps + truncation notes, server-side redaction — see `docs/adr/0003-approval-previews.md`.

## Current working tree

- Current branch: `feat/docs-demo`, based on P1 PR #26.
- P1-04 through P1-07 implementation is committed in PR #26; P1-07 remains partial.
- M4 documentation and demo changes are in the current worktree and are not yet in a PR.
- The extra `action_vectors` conformance test now has its imports and passes with the full TypeScript suite.
- `uv.lock` is untracked and not required by the current dependency manifests; it is excluded from planned commits.
- MCP Apps may be useful for optional interactive previews in compatible hosts, but must never become the approval or execution enforcement boundary.

## Latest local verification

- Python: `/tmp/tg-venv/bin/pytest -q` → **214 passed**.
- TypeScript: `cd ts && npm test` → **97 passed**.
- `python scripts/codegen.py --check` → **OK**.
- `git diff --check` → **OK**.
- Ruff was unavailable at `/tmp/tg-venv/bin/ruff`; no lint result is claimed.

## Next steps

1. Finish and validate the remaining M4 demo scenarios (#22), then open the docs/demo PR above #26.
2. Continue P2 (#18, #20, #19) with the documented trust and atomicity boundaries.
