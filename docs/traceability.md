# Requirements-to-test traceability

| Requirement | GitHub Issue | Implementation | Tests | Status |
|-------------|--------------|----------------|-------|--------|
| P0-01 Exact Action Binding | #11 | `tapgrant/action.py`, `ts/src/action.ts`, `core.start(action=...)`, `core.consume`/`consume`, `verify_action`/`verifyAction` | `tests/test_action.py`, `ts/test/action.test.ts`, `spec/conformance.json` (`action_vectors`, `action_scenarios`), `tests/test_conformance.py::test_conformance_action_vectors`, `::test_conformance_action_scenario` | Implemented |
| P0-02 Approval Preview & Diff | #12 | `tapgrant/preview.py`, `ts/src/preview.ts`, `core.start(preview=...)`, page rendering in `tapgrant/page.py` + `ts/src/page.ts` | `tests/test_preview.py`, `ts/test/preview.test.ts`, `spec/conformance.json` (`preview_vectors`), `tests/test_conformance.py::test_conformance_preview_vectors` | Implemented |
| P0-03 Verifiable Approval Receipts | #13 | `tapgrant/receipt.py`, `ts/src/receipt.ts` (`issue_receipt`/`issueReceipt`, `verify_receipt`/`verifyReceipt`, `HmacSha256Provider`, `approver_reference_for`) | `tests/test_receipt.py`, `ts/test/receipt.test.ts`, `spec/conformance.json` (`receipt_vectors`), `tests/test_conformance.py::test_conformance_receipt_vectors` | Implemented |
| P1-04 Lightweight Policy Engine | #14 | `tapgrant/policy_engine.py`, `ts/src/policyEngine.ts`, public exports | `tests/test_policy_engine.py`, `ts/test/policyEngine.test.ts` | Implemented — PR #26 |
| P1-05 Agent Identity & Attribution | #16 | `tapgrant/identity.py`, `ts/src/identity.ts`, action descriptors and approval pages | `tests/test_identity.py`, `ts/test/identity.test.ts` | Implemented — PR #26 |
| P1-06 MCP Integration | #17 | `tapgrant/mcp.py`, `ts/src/mcp.ts`, runnable examples in `examples/mcp/`, `docs/mcp.md` | `tests/test_mcp.py`, `ts/test/mcp.test.ts`, Python example smoke test | Implemented — PR #26; no SDK dependency; MCP Apps UI intentionally not included |
| P1-07 Structured Audit Events | #15 | `tapgrant/events.py`, `ts/src/events.ts`, optional HTTP lifecycle sinks | `tests/test_events.py`, `tests/test_http_events.py`, `ts/test/events.test.ts`, `ts/test/http-events.test.ts` | Partial — PR #26; cancellation/policy events and execution reporting are caller-owned; retention/redaction is application-owned |
| P2-08 Delegated Approval | #18 | `tapgrant/delegation.py`, `ts/src/delegation.ts`, package exports | `tests/test_delegation.py`, `ts/test/delegation.test.ts` | Implemented locally; not yet published |
| P2-09 Multi-Party Approval | #20 | `tapgrant/quorum.py`, `ts/src/quorum.ts`, package exports | `tests/test_quorum.py`, `ts/test/quorum.test.ts` | Implemented locally; not yet published |
| P2-10 Authorization Budgets | #19 | `tapgrant/budget.py`, `ts/src/budget.ts`, package exports | `tests/test_budget.py`, `ts/test/budget.test.ts` | Implemented locally; not yet published |
| M4 Documentation suite | #21 | `docs/architecture.md`, `docs/protocol.md`, `docs/security-model.md`, `docs/production-checklist.md`, `docs/migration.md`, `docs/feature-matrix.md`, ADRs, README | Manual checks; protocol doc compared to `spec/protocol.json` | Open PR #27, base behind #26 |
| M4 Demo & examples | #22 | `demo/src/engine.ts`, `demo/src/scenarios.ts`, `demo/src/app.ts` | Demo build and direct engine checks; browser check outstanding | Implemented locally; not yet published |

## M4 documentation progress

| Requirement | Implementation | Verification | Status |
|---|---|---|---|
| Architecture overview | `docs/architecture.md` | Manual consistency check against current core, stores, adapters, and README | Implemented |
| Protocol overview and standards matrix | `docs/protocol.md` | Compared to `spec/protocol.json`; standards claims are scoped conservatively | Implemented |
| Security model | `docs/security-model.md` | Reviewed against action-binding/receipt ADRs and proxy/store boundaries | Implemented |
| Production deployment checklist | `docs/production-checklist.md` | Checklist covers identity headers, TLS, stores, consumption, redaction, receipts, and logging | Implemented |
| Migration guide and compatibility matrix | `docs/migration.md`, `docs/feature-matrix.md` | Manual review against current APIs and roadmap status | Implemented in current worktree |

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

## P1 acceptance criteria → verification

| Requirement | Verification |
|---|---|
| P1-04 deterministic first-match precedence and explainable decisions | `test_ordered_first_match_and_explainable_trace` (Py), `uses ordered first-match rules` (TS) |
| P1-04 missing/unknown attributes fail safe; malformed policies deny | missing-classification and malformed-rule tests in `tests/test_policy_engine.py` and `ts/test/policyEngine.test.ts` |
| P1-04 financial thresholds use integer minor units and bounded declarative input | threshold-boundary and execution-limit tests in both policy suites |
| P1-05 metadata is validated, digest-bound, escaped, and explicitly unverified | identity round-trip/page tests in `tests/test_identity.py` and `ts/test/identity.test.ts`; shared `action_vectors` identity vector |
| P1-06 MCP pending is not approval; deny/expiry/mutation prevent tool execution | focused tests in `tests/test_mcp.py` and `ts/test/mcp.test.ts` |
| P1-06 tool arguments are consumed against the same action immediately before execution | `test_approved_tool_consumes_bound_action_before_call`, `test_changed_arguments_after_approval_fail_closed`, and TS equivalents |
| P1-07 versioned event types and secret-safe allowlists | lifecycle taxonomy, schema validation, JSONL/callback and sink-failure tests in `tests/test_events.py` and `ts/test/events.test.ts` |
| P1-07 HTTP-observable lifecycle emission and correlation | `tests/test_http_events.py`, `ts/test/http-events.test.ts`; cancellation and policy events remain caller-emitted, execution reporting is application-reported |

## P2-08 acceptance criteria → verification

| Criterion | Verification |
|---|---|
| Root grants fit supplied authority; child grants cannot expand scope or expiry | `test_root_must_fit_existing_authority_and_rejects_wildcards`, `test_child_delegation_is_narrower_and_inherits_revocation` (Python/TS) |
| Actual approver attribution and delegation-chain revocation | `test_authorizes_with_actual_approver_attribution`, `test_revocation_callback_failure_and_boolean_type_confusion_fail_closed` (Python/TS) |
| Expiry, depth, malformed scope, and amount/currency boundaries fail closed | `test_validation_fails_closed_at_boundaries`, `test_depth_and_expiry_cannot_be_extended`, `test_money_attributes_reject_negative_amounts_and_malformed_currency` (Python/TS) |
| Identity and durable grant storage remain application-owned | ADR-0007 and `docs/authorization-extensions.md` |

## P2-09 acceptance criteria → verification

| Criterion | Verification |
|---|---|
| Partial approvals remain pending; threshold approval and denial terminal | `test_partial_votes_remain_pending_until_threshold`, `test_immediate_denial_is_terminal_even_after_partial_approval` (Python); matching quorum tests (TS) |
| Distinct approvers, separation of duties, deadline, and cancellation | `test_enforces_distinct_voters_separation_and_initiator_cancellation`, expiry-boundary tests (Python/TS) |
| Concurrent voting and distributed storage consistency boundary | `test_concurrent_votes_cannot_overcount_or_approve_early` (Python), synchronous-isolate test (TS), ADR-0008 |
| Quorum does not execute or consume an action | ADR-0008 and `docs/authorization-extensions.md` |

## P2-10 acceptance criteria → verification

| Criterion | Verification |
|---|---|
| Integer units, explicit currency, period limits, and atomic reservations | `test_integer_units_currency_and_safe_boundaries`, `test_concurrent_reservations_never_exceed_period_limit` (Python/TS) |
| Idempotent settlement/release, revocation, and failure-closed accounting | settlement/release, revocation, and ledger-failure tests in `test_budget.py` and `budget.test.ts` |
| Expiry prevents execution but does not silently free capacity | `test_expiry_disables_execution_but_capacity_stays_held_until_accounted` (Python), matching expiry test (TS) |
| No floating-point money; distributed consistency and external-execution limits documented | ADR-0009 and `docs/authorization-extensions.md` |
