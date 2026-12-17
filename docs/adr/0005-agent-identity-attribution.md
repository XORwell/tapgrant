# ADR-0005: Agent identity is attribution, not authentication

## Status

Accepted (2026-12-17). Implements issue #16's metadata and presentation slice.

## Context

Approval pages need to identify the agent and its application context, while
TapGrant must not imply that self-declared agent data has been authenticated.

## Decision

Add optional structured identity metadata to action descriptors, using
`agent_id`, `agent_name`, `agent_version`, `agent_provider`, `client_id`,
`instance_id`, `initiating_user`, `delegation_chain`, and an
`identity_assurance` claim. Validate fields consistently in Python and
TypeScript, include metadata in the action digest, and HTML-escape it on
approval pages. The default assurance is `self_declared`. An
`authenticated` value remains an application assertion and is explicitly
shown as not independently verified by TapGrant.

## Alternatives considered

- **Treat supplied agent metadata as verified identity:** rejected; TapGrant
  cannot authenticate arbitrary agent providers.
- **Build an identity provider:** rejected; identity management belongs to the
  host application.
- **Keep identity outside the action digest:** rejected; changing attributed
  identity after approval should require a new action approval.

## Consequences

- Applications may supply trusted identity only after their own verification.
- Identity fields are included in canonical action serialization and therefore
  in cross-language action binding.
- Approval-page text is escaped and identity metadata is optional.

## Compatibility impact

Additive for unbound and existing action descriptors. New metadata fields are
optional; the shared action conformance vector verifies canonical parity.
