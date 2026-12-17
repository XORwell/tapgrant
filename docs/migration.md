# Migration guide

TapGrant's newer capabilities are optional. Existing device authorization
flows can continue using their current `start`/`poll` calls and stores; migrate
one integration at a time.

## Existing device authorization flows

No database migration is required for the built-in stores. Action descriptors,
previews, identity metadata, and audit correlation IDs are stored in the
existing session `meta` object. Custom stores with a fixed metadata schema must
preserve these optional keys and round-trip JSON values without dropping them.

## Bind an approval to an action

For consequential operations, create an immutable `ActionDescriptor` before
requesting approval and pass it to `start` (`startDevice` in TypeScript).
Construct the descriptor from the exact recipient, resource, operation,
parameters, and payload digest that the application will execute. Bind any
preview to the same descriptor.

After approval, call `consume` with the descriptor reconstructed from the
actual pending operation. Execute only if the result is `Approved`. A mismatch
fails closed and consumes the approval; do not retry the changed action with
the old device code. Create a new authorization request instead. Use integer
minor units and an ISO 4217 currency code for money; canonical action data does
not accept floating-point values.

`poll` remains available for legacy, unbound grants. Applications should not
use a successful `poll` result as a substitute for action verification when
they have opted into action binding.

## Add optional capabilities

- **Previews:** pass a structured preview bound to the action digest. Treat
  preview content as untrusted and redact it before storage.
- **Identity:** attach only minimal application-provided metadata. The
  `authenticated` assurance value is an application assertion, not an
  independently verified TapGrant identity.
- **Policy:** call the evaluator from application code. It does not intercept
  or automatically authorize existing flows.
- **Receipts:** issue a receipt after the authorization decision, and verify
  it independently where needed. A receipt records authorization, not
  execution.
- **Audit events:** configure an optional sink. Sink errors propagate, even
  when authorization state has already changed; applications should account
  for retries and idempotency at their own execution boundary.
- **MCP:** wrap only the tool handlers that need human approval. The optional
  gate has no MCP SDK dependency; the TapGrant server remains the authority
  enforcement point.

## Compatibility checklist

1. Keep the existing authentication and user-management integration.
2. Confirm custom stores preserve optional session metadata and implement
   atomic operations when cross-process race protection is required.
3. Use action binding and `consume` before adding any consequential side
   effect.
4. Treat mismatch, denial, expiry, cancellation, and storage errors as
   non-approval; never use a success-shaped fallback.
5. Test the migration with synthetic data and verify no raw credentials or
   sensitive payloads are added to previews, receipts, or event sinks.
