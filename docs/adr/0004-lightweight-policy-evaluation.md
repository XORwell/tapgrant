# ADR-0004: Lightweight policy evaluation

## Status

Accepted (2026-12-17). Implements the evaluator slice of issue #14.

## Context

Applications need deterministic decisions over structured actions without
delegating authorization to a remote service or allowing configuration to
execute code. Missing classifications and malformed policy input must not
silently grant authority.

## Decision

Provide a small data-only evaluator in Python and TypeScript:

- Rules are evaluated in declaration order; the first matching rule wins.
- Decisions are `ALLOW`, `REQUIRE_APPROVAL`, `REQUIRE_STEP_UP`, or `DENY`.
- No match requires human approval. Malformed rules or invalid context deny.
- Missing attributes never match a predicate.
- Trusted classifications are supplied separately by the application;
  effect text and agent metadata do not establish trust.
- The evaluator supports a bounded set of scalar, membership, amount-threshold,
  and effect predicates. It does not interpret expressions or run user code.
- A trace identifies matched/unmatched rules without copying action payloads.

## Alternatives considered

- **Arbitrary policy callbacks or expressions:** rejected because configuration
  could execute code and make decisions difficult to reproduce.
- **External policy service:** rejected because it adds infrastructure and a
  network dependency to a lightweight library.
- **Implicit priority numbers:** rejected; list order is the explicit,
  deterministic precedence rule.

## Consequences

- The evaluator is optional and is not automatically applied by the OAuth
  device-flow core.
- Applications remain responsible for choosing trusted context and enforcing
  the returned decision before execution.
- Python and TypeScript tests cover decision parity, threshold boundaries,
  missing attributes, malformed rules, and bounded input.

## Compatibility impact

Additive. Existing `Policy` presets and the device-flow protocol are unchanged.
