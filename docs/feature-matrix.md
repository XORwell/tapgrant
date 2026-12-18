# Feature compatibility matrix

This matrix describes the current implementation, not a compliance
certification. See [roadmap status](roadmap/STATUS.md) for issue and PR state.

| Capability | Python | TypeScript | Protocol/storage | Integration boundary |
|---|---|---|---|---|
| OAuth device authorization flow | Implemented | Implemented | Shared protocol; pluggable session stores | Application owns identity and token issuance |
| Exact action binding and one-use consumption | Implemented | Implemented | Shared canonicalization vectors; descriptor in session metadata | Application must call `consume` before execution |
| Structured approval previews | Implemented | Implemented | Descriptor-bound preview in session metadata | Renderer escapes content; application supplies trusted classifications and redaction |
| Verifiable approval receipts | Implemented | Implemented | Shared versioned receipt vectors | Optional signing; receipt is not execution evidence |
| Policy evaluation | Implemented | Implemented | No remote service or mandatory storage | Application invokes evaluator; no automatic enforcement |
| Agent attribution | Implemented | Implemented | Optional digest-bound identity metadata | Application asserts identity; TapGrant does not verify it |
| MCP authorization gate | Implemented | Implemented | No mandatory MCP SDK | Application wraps tool handlers; enforcement remains server-side |
| Structured audit events | Implemented | Implemented | Optional sinks; correlation ID in session metadata | HTTP lifecycle subset is automatic; retention and execution reporting are application-owned |
| Request kind `ask` (structured question) | Implemented | Implemented | Answer travels as approval payload; shared conformance scenarios | Application interprets the answer; free text is untrusted input |
| Delegated approval | Planned | Planned | No protocol/storage support yet | Not implemented |
| Multi-party approval | Planned | Planned | No quorum storage semantics yet | Not implemented |
| Authorization budgets | Planned | Planned | No budget accounting store yet | Not implemented |
| MCP Apps presentation | Not implemented | Not implemented | No `ui://` resource surface | Optional host UI may present data only; never authorizes or executes |
