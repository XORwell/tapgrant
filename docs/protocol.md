# Protocol overview

The normative machine-readable definition is [`spec/protocol.json`](../spec/protocol.json).
It is the single source of truth for endpoint paths, defaults, enums, error
responses, and security headers. `scripts/codegen.py` generates
`tapgrant/_spec.py` and `ts/src/spec.ts`; CI verifies generated files stay in
sync. `spec/conformance.json` is the shared source for language-neutral test
vectors and lifecycle scenarios.

## Device authorization endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/device` | Start a device authorization session |
| `GET` | `/connect?c=<single-use-secret>` | Redeem a link and bind a browser seat |
| `GET` | `/connect` | Render the approval page for a seated/authenticated browser |
| `POST` | `/connect` | Approve or deny |
| `POST` | `/token` | Poll and consume the device-flow result |

The wire flow is based on OAuth 2.0 Device Authorization Grant (RFC 8628).
TapGrant adds a single-use verification link, browser seat binding, structured
effects, and optional action-bound step-up authorization. It is not a general
OAuth authorization server and does not issue application credentials by
itself; the embedding application owns token issuance.

## Action descriptors

P0-01 adds an optional versioned descriptor to the library API. Its canonical
representation is a documented RFC 8785-compatible restricted subset: no
floating-point values, lone surrogates, or integers outside the safe
cross-language range. Applications bind payloads by digest rather than
retaining raw content. An action digest is stored with the session and
returned on the device-start response.
Optional `identity` metadata is part of the descriptor digest and uses
`agent_name`, `agent_version`, and `agent_provider` alongside structured
attribution fields. `identity_assurance: "authenticated"` is still an
application assertion; TapGrant does not verify it.

## Standards support

| Standard | Status in TapGrant |
|---|---|
| OAuth 2.0 Device Authorization Grant, RFC 8628 | Foundation of the device-flow endpoints; compatibility is not a blanket OAuth server compliance claim. |
| OAuth Rich Authorization Requests, RFC 9396 | Not implemented; structured action descriptors are an application-facing extension, not a RAR `authorization_details` implementation. |
| OAuth 2.0 Security Best Current Practice, RFC 9700 | Considered as guidance; TapGrant does not claim full RFC 9700 compliance. |
| JSON Canonicalization Scheme, RFC 8785 | Compatible restricted subset for action/receipt canonicalization; floats are rejected to preserve Python/TypeScript parity. |
| JSON Web Signature, RFC 7515 | Not emitted as a JWS compact serialization. Optional receipt signing uses a provider interface and an HS256-aligned algorithm label. |
| JSON Schema | No generated JSON Schema currently; protocol and descriptor shapes are documented in the checked-in JSON specification and source models. |
| MCP authorization specification | The framework-neutral MCP tool wrapper uses TapGrant's own action-bound device flow; it does not implement or claim MCP OAuth authorization-spec conformance. |
| W3C PROV | Not implemented; receipt fields provide a lightweight application correlation mechanism, not a PROV document. |
| OpenTelemetry | No mandatory SDK or exporter; the optional versioned event schema is not an OpenTelemetry SDK integration. |

MCP Apps may provide a richer preview inside compatible hosts, but it is not
required by this protocol and is not an authorization boundary. Any such UI
must remain a presentation layer over server-side approval and atomic action
consumption.

See the linked specifications for normative text. TapGrant does not claim
certification or conformance beyond the specific support described above.
