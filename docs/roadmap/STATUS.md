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
| P2-08–10 | #18–#20 | Implemented on open PR #28 (`feat/governance-helpers`) |
| M4 docs | #21 | Documentation PR #27 is open; its base is behind #26 |
| M4 demo/examples | #22 | Implemented on open PR #29 (`feat/demo-scenarios`); browser verification remains outstanding |

**Milestone M1 (Verifiable Action Approval) is implemented** as the dependent
PR chain #23 → #24 → #25. CI runs on those PRs previously showed
`action_required` (workflow approval needed by a maintainer); current local
validation is Python 214 passed, TypeScript 97 passed, and generated protocol
files in sync. Native stack metadata was not registered.

**P1 implementation** is on PR #26, based on `feat/approval-previews`.
Its head is `20c8aa2`; GitHub currently reports it open and mergeable, with no
checks in the returned status rollup. PR #27 (`feat/docs-demo`) targets the
older `feat/policy-engine` commit `845e1cd`; its current mergeability is
unknown. A history-rewriting rebase was denied earlier and must not be retried
or bypassed.

## Technical decisions

- Canonicalization: RFC 8785 compatible restricted subset (no floats, no lone surrogates, safe integers only, code-point key ordering) — see `docs/adr/0001-action-binding.md`.
- Money: integer minor units + ISO 4217 currency string; no floats.
- Action-mismatch semantics: fail closed, approval consumed; changed action ⇒ new approval.
- Receipts: authorization evidence only; optional HMAC-SHA256 via pluggable provider; no non-repudiation claims — see `docs/adr/0002-approval-receipts.md`.
- Previews: verified vs declared separation, byte-identical HTML across languages, caps + truncation notes, server-side redaction — see `docs/adr/0003-approval-previews.md`.
- Budgets: expiration blocks new execution but does not free held capacity;
  settle after expiry for work already started, and release only when execution
  did not occur — see `docs/adr/0009-authorization-budgets.md`.

## Remaining constraints

- GitHub milestone creation was permission-blocked; M1–M4 remain represented in
  issue titles and the #10 roadmap table.
- The docs PR's rebase/history rewrite was explicitly denied; leave its branch
  unchanged. A dependent PR chain can be used without rewriting it.
- Browser verification of the expanded demo is unverified because preview
  server launch was denied. Demo build and direct engine checks passed.
- The demo's changed-action card uses a companion core session because
  `/oauth/device` does not accept action descriptors; those are not the same
  session. Its multi-party and budget scenes are simulations. Receipt
  inspection demonstrates unsigned structural verification, not a signature.
- The MCP gate binds and executes a canonical argument snapshot and requires
  an action-specific preview. The standard HTTP `/oauth/device` adapter still
  does not accept action descriptors. MCP Apps are a possible presentation
  surface only; no MCP Apps integration is implemented.
- Built-in stores can emit expiry audit events during sweeps; custom stores
  need the optional event-aware expiry method for the same guarantee.
- `uv.lock` is untracked in the worktree and has been left untouched.

## Next steps

1. Review and merge the dependent P2 PR #28 and demo PR #29 only through the
   authorized repository process; neither was merged in this session.
2. Obtain maintainer approval for their required CI workflows and complete
   browser interaction verification for the demo.
3. Resolve the stale documentation PR #27 through an authorized maintainer
   action; do not rewrite its history from this session.
4. Re-run full Python, TypeScript, codegen, and demo checks before proposing a
   release; request CI workflow approval for open PRs.

## Docs PR #27 notes (as of its branch)

- Current branch: `feat/docs-demo`, based on P1 PR #26.
- P1-04 through P1-07 implementation is committed in PR #26; P1-07 remains partial.
- M4 documentation and demo changes are in the current worktree and are not yet in a PR.
- The extra `action_vectors` conformance test now has its imports and passes with the full TypeScript suite.
- `uv.lock` is untracked and not required by the current dependency manifests; it is excluded from planned commits.
- MCP Apps may be useful for optional interactive previews in compatible hosts, but must never become the approval or execution enforcement boundary.

## Docs PR #27 local verification

- Python: `/tmp/tg-venv/bin/pytest -q` → **214 passed**.
- TypeScript: `cd ts && npm test` → **97 passed**.
- `python scripts/codegen.py --check` → **OK**.
- `git diff --check` → **OK**.
- Ruff was unavailable at `/tmp/tg-venv/bin/ruff`; no lint result is claimed.

## Docs PR #27 follow-ups

1. Finish and validate the remaining M4 demo scenarios (#22), then open the docs/demo PR above #26.
2. Continue P2 (#18, #20, #19) with the documented trust and atomicity boundaries.
