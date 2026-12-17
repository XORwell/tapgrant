# ADR-0007: Optional delegated approval helpers

## Status

Accepted (2026-12-17).

## Context

Applications may need to let one authenticated person approve a narrowly
bounded action on behalf of another, including chains of onward delegation.
This must not change TapGrant's core approval flow or require an identity
provider or persistence backend.

## Decision

Add equivalent optional helpers in `tapgrant.delegation` and
`ts/src/delegation.ts`. `create_delegation` / `createDelegation` validates an
explicit root grant against caller-supplied existing authority, or creates a
child grant no broader than its parent. Grant scopes are exact attribute
value allowlists; wildcards are not supported. Scope and action attributes use
a small allowlist, and unknown, missing, or invalid attributes fail closed.
Expiration is an integer Unix timestamp in seconds; a grant is expired when
`now >= expires_at`. Child grants cannot outlive their parent.

`validate_delegation` / `validateDelegation` checks the actual approver,
scope, expiration, and a bounded delegation depth. Revocation can be checked
against an application-provided revoked-ID set or callback. Ancestor IDs are
checked too, so revoking a parent invalidates its descendants. On success,
the result attributes the approval to the actual delegate and includes the
delegator, grant chain, and depth. Validation failures return a deterministic
denial reason and no successful attribution.

## Trust assumptions

The caller authenticates the delegator and delegate, decides what authority
the delegator currently holds, and owns durable grant and revocation storage.
The helper validates supplied data but does not verify identities, persist
grants, or establish that a supplied authority claim is authentic. The caller
must load grants from trusted storage and supply authoritative action
attributes and current time.

## Consequences

- Delegation is opt-in and does not alter existing approval APIs or storage.
- The helpers have no mandatory dependencies and are framework-neutral.
- Applications remain responsible for durable grants, revocation, identity
  authentication, and delivery of the returned approver attribution to their
  own audit trail.
- Delegation depth is capped at eight even if a caller configures a lower cap.
