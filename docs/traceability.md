# Requirements-to-test traceability

| Requirement | GitHub Issue | Implementation | Tests | Status |
|-------------|--------------|----------------|-------|--------|
| P0-01 Exact Action Binding | #11 | `tapgrant/action.py`, `ts/src/action.ts`, `core.start(action=...)`, `core.consume`/`consume`, `verify_action`/`verifyAction` | `tests/test_action.py`, `ts/test/action.test.ts`, `spec/conformance.json` (`action_vectors`, `action_scenarios`), `tests/test_conformance.py::test_conformance_action_vectors`, `::test_conformance_action_scenario` | Implemented |
| P0-02 Approval Preview & Diff | #12 | — | — | Planned |
| P0-03 Verifiable Approval Receipts | #13 | — | — | Planned |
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
