# Requirements-to-test traceability

| Requirement | GitHub Issue | Implementation | Tests | Status |
|-------------|--------------|----------------|-------|--------|
| P0-01 Exact Action Binding | #11 | `tapgrant/action.py`, `ts/src/action.ts`, `core.start(action=...)`, `core.consume`/`consume`, `verify_action`/`verifyAction` | `tests/test_action.py`, `ts/test/action.test.ts`, `spec/conformance.json` (`action_vectors`, `action_scenarios`), `tests/test_conformance.py::test_conformance_action_vectors`, `::test_conformance_action_scenario` | Implemented |
| P0-02 Approval Preview & Diff | #12 | `tapgrant/preview.py`, `ts/src/preview.ts`, `core.start(preview=...)`, page rendering in `tapgrant/page.py` + `ts/src/page.ts` | `tests/test_preview.py`, `ts/test/preview.test.ts`, `spec/conformance.json` (`preview_vectors`), `tests/test_conformance.py::test_conformance_preview_vectors` | Implemented |
| P0-03 Verifiable Approval Receipts | #13 | `tapgrant/receipt.py`, `ts/src/receipt.ts` (`issue_receipt`/`issueReceipt`, `verify_receipt`/`verifyReceipt`, `HmacSha256Provider`, `approver_reference_for`) | `tests/test_receipt.py`, `ts/test/receipt.test.ts`, `spec/conformance.json` (`receipt_vectors`), `tests/test_conformance.py::test_conformance_receipt_vectors` | Implemented |
| P1-04 Lightweight Policy Engine | #14 | — | — | Planned |
| P1-05 Agent Identity & Attribution | #16 | — | — | Planned |
| P1-06 MCP Integration | #17 | — | — | Planned |
| P1-07 Structured Audit Events | #15 | — | — | Planned |
| P2-08 Delegated Approval | #18 | — | — | Planned |
| P2-09 Multi-Party Approval | #20 | — | — | Planned |
| P2-10 Authorization Budgets | #19 | — | — | Planned |
| M4 Documentation suite | #21 | `docs/adr/0001-action-binding.md`, `docs/roadmap/STATUS.md` (partial) | — | In progress |
| M4 Demo & examples | #22 | — | — | Planned |

## P0-01 acceptance criteria → verification

| Criterion | Verification |
|---|---|
| Descriptor schema in spec, codegen in sync | `spec/protocol.json` `action_descriptor`; `scripts/codegen.py --check` (CI) |
| Byte-identical canonicalization Python/TS | `action_vectors` run by both suites |
| Tamper detection (recipient/target/operation/parameters/payload) | `tests/test_action.py::test_field_mutation_changes_digest`, scenario `action_binding_tamper_detected` |
| Single-use atomic consumption | `test_consume_happy_path`, `test_concurrent_consumption_single_winner`, scenario `action_binding_happy_path` |
| Expired/denied/consumed approvals rejected | `test_consume_expired_descriptor`, `test_consume_denied_session`, scenarios |
| Backward compatibility for unbound sessions | scenario `action_binding_unbound_legacy`, full legacy suites pass |
| ADR | `docs/adr/0001-action-binding.md` |

## P0-03 acceptance criteria → verification

| Criterion | Verification |
|---|---|
| Versioned receipt schema; canonical form byte-identical across languages | `receipt_vectors` in `spec/conformance.json` run by both suites |
| Receipts for approval, denial, cancellation | `test_all_decisions` (Py), `issues receipts for all decisions` (TS) |
| Verification API (structure, binding, signature) | `verify_receipt`/`verifyReceipt`; tamper, wrong-key, unsigned/signed matrix tests |
| No credentials or raw personal data (opaque approver reference) | `test_no_raw_personal_data` (Py), `never embeds raw personal data` (TS) |
| Correlation ID for execution-log join | `correlation_id` field, issuance options |
| Trust assumptions documented; no non-repudiation claims | `docs/adr/0002-approval-receipts.md` |

## P0-02 acceptance criteria → verification

| Criterion | Verification |
|---|---|
| Preview schema versioned | `PREVIEW_VERSION` in both runtimes; round-trip tests |
| Verified vs declared distinction | `test_verified_declared_distinction` (Py), `distinguishes verified from declared` (TS) |
| No HTML/JS injection from untrusted content | `test_xss_escaped_everywhere` (Py), `escapes XSS payloads in every field` (TS) |
| Diff added/modified/removed + explicit truncation | `test_changes_capped_with_omission_count`, vector HTML contains all three change kinds + `(+3 weitere)` |
| Byte-identical rendering across languages | `preview_vectors` in `spec/conformance.json` run by both suites |
| Consistency with bound action (fail closed) | `TestBindingConsistency` (Py), `preview binding consistency` (TS) |
| Configurable redaction | `TestRedaction` (Py), `preview redaction` (TS) |
| Simple flows unchanged | `test_page_without_preview_unchanged`, malformed-preview fail-safe tests |
| Five example scenarios | README "Approval previews" section |
