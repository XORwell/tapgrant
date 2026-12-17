# Production deployment checklist

Use this checklist before exposing a TapGrant integration to real users.
TapGrant composes with application authentication; it does not replace it.

## Application and identity

- [ ] Authenticate the human with the application's existing session/auth
  system; never trust a person ID supplied by an agent.
- [ ] Ensure only the application's authenticated identity callback or trusted
  proxy can populate the TapGrant person identity.
- [ ] If using the sidecar identity headers, strip or overwrite those headers
  on every public request. Prevent direct public access to the sidecar port.
- [ ] Treat client and agent names as unverified unless an application-owned
  verifier establishes their identity.
- [ ] Verify login redirects accept only safe local return paths.

## Transport and browser

- [ ] Terminate HTTPS at a trusted reverse proxy; use secure cookies in
  production.
- [ ] Keep the single-use link flow and browser-seat cookie enabled unless the
  deployment's threat model explicitly justifies another policy.
- [ ] Preserve TapGrant's `Cache-Control: no-store`, `Referrer-Policy:
  no-referrer`, frame protections, content-type protections, and CSP headers.
- [ ] Ensure proxy/CDN configuration does not cache authorization pages or
  token/device endpoints.
- [ ] Do not inject third-party scripts into approval pages.

## Storage and concurrency

- [ ] Select a store with durability and concurrency properties appropriate to
  the deployment. `MemoryStore` is process-local and volatile.
- [ ] Back up and restrict access to persistent database files and backups.
- [ ] For custom stores, implement the atomic store operations when concurrent
  link redemption, approval decisions, polling, or consumption are possible.
- [ ] Test restart, database-lock, storage-full, and unavailable-store behavior.
- [ ] Run multiple sidecar instances only with a shared store that provides the
  required atomicity.

## Action authorization

- [ ] Use an action descriptor for consequential one-shot operations.
- [ ] Derive all security-relevant fields from trusted application data;
  include recipient/target, operation, parameters, amount/currency, and a
  payload digest where applicable.
- [ ] Do not put raw credentials or payload content in descriptors.
- [ ] Call `consume()` immediately before execution and execute only when the
  result is `Approved`.
- [ ] Treat `ActionMismatch`, `Denied`, `Expired`, and `InvalidGrant` as
  non-authorization; never execute on those results.
- [ ] Use `action_id` as an application idempotency key for non-idempotent or
  distributed execution.

## Previews and privacy

- [ ] Show enough verified application data for the human to understand the
  action; keep agent-provided descriptions visibly labelled as unverified.
- [ ] Redact sensitive fields before storing/rendering a preview.
- [ ] Review truncation/omission behavior for large previews.
- [ ] Use integer minor units and an explicit currency code for financial
  amounts.
- [ ] Apply data minimization and retention limits to previews and session
  metadata.

## Receipts and telemetry

- [ ] Treat receipts as sensitive bearer evidence and protect them at rest.
- [ ] Keep signing keys in a secret manager or protected runtime configuration;
  never commit or log them.
- [ ] Do not treat an approval receipt as proof of execution or
  non-repudiation.
- [ ] Redact secrets and personal data from logs/events; configure retention
  according to the application's needs.
- [ ] Correlate execution evidence with authorization receipts using a
  correlation ID, while keeping execution reporting application-owned.

## Operations

- [ ] Set short expirations appropriate to the action and use step-up approvals
  for consequential operations.
- [ ] Monitor authorization errors and store failures without logging raw
  tokens, codes, link secrets, or request payloads.
- [ ] Keep dependencies and runtime versions patched; run the repository's
  Python, TypeScript, codegen, and container checks in CI.
- [ ] Exercise denial, expiration, replay, changed-action, and concurrent
  consumption cases before launch.
- [ ] Use synthetic identities, recipients, amounts, and documents in demos and
  staging fixtures.
