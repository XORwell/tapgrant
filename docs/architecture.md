# Architecture overview

TapGrant is a small authorization component embedded beside an application's
existing authentication and execution logic.

```mermaid
flowchart LR
    Agent[Agent / CLI / MCP client] -->|Device authorization request| HTTP[TapGrant HTTP adapter]
    HTTP --> Core[TapGrant core state machine]
    Core --> Store[DeviceStore]
    Store --> Memory[MemoryStore]
    Store --> SQLite[SQLiteStore]
    Store --> Custom[Application store adapter]
    Browser[Human browser] -->|Existing app session| HTTP
    HTTP --> Page[Escaped approval page]
    App[Application] -->|Person identity / token issuance| HTTP
    App -->|consume exact action| Core
    App --> Execute[Application action executor]
```

## Components

- **Protocol specification:** `spec/protocol.json` is the canonical source for
  protocol constants; `scripts/codegen.py` generates the Python and TypeScript
  constants. `spec/conformance.json` supplies shared test vectors and
  cross-language scenarios.
- **Core:** the Python and TypeScript cores implement the device-flow state
  machine, single-use link redemption, browser binding, decisions, polling,
  optional action binding, and one-time consumption.
- **Stores:** `DeviceStore` is the storage seam. Built-in `MemoryStore` and
  `SQLiteStore` provide atomic operations for the supported lifecycle
  transitions. Applications can supply a store appropriate to their database.
- **Adapters:** the Python package provides standard-library HTTP/CLI support,
  a FastAPI router, and an HTTP MCP approval proxy. TypeScript uses Fetch
  `Request`/`Response` so it can be mounted in Web-standard runtimes.
- **Application-owned responsibilities:** authenticating users, verifying
  agent identity, minting app tokens, applying local policy, performing
  approved actions, and recording execution results.
- **Optional evidence:** action descriptors and previews support exact
  informed approval; receipts capture authorization decisions. These do not
  turn TapGrant into an executor or identity provider.

## Typical action-bound lifecycle

1. The application builds a descriptor from trusted, complete action data and
   starts a short-lived TapGrant request.
2. The human opens the single-use link in a browser bound to the session and
   reviews the escaped preview.
3. The application observes approval and later calls `consume()` with the same
   descriptor.
4. Only an `Approved` result authorizes the application to execute. The
   application should use `action_id` for idempotency and correlate its own
   execution evidence with a receipt.

For threat boundaries and deployment requirements, see the
[security model](security-model.md) and
[production checklist](production-checklist.md).
