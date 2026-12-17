# MCP tool approval integration

`tapgrant.mcp` and `@tapgrant/core`'s `./mcp` module provide a small
framework-neutral wrapper for MCP tool handlers. Neither requires an MCP SDK:
register the wrapped function with the Python or TypeScript SDK already used
by your server. TapGrant itself remains zero-dependency.

## Python

```python
from tapgrant import ApprovalPreview, MemoryStore, Policy
from tapgrant.mcp import MCPApprovalGate, requires_approval

gate = MCPApprovalGate(
    store=MemoryStore(),
    policy=Policy.step_up(),
    client_id="documents-mcp",
    resource="https://docs.example/mcp",
    verification_uri="https://app.example/connect",
    notify=send_approval_link,  # deliver approval_url and user_code to a person
)

def send_preview(arguments):
    return ApprovalPreview(
        title="Send document",
        target=str(arguments["document_id"]),
        consequences=["Send to the document's configured recipient"],
        external_disclosure=True,
    )

@requires_approval(
    gate, effect="I", operation="send_document", preview=send_preview
)
async def send_document(document_id: str):
    return await documents.send(document_id)
```

The notifier receives an immutable `MCPApprovalRequest` whose state is
`pending`. Delivering or opening its link is not approval; only a human
decision in TapGrant's approval flow authorizes execution.

## TypeScript

```ts
import { MCPApprovalGate, Policy, requiresApproval } from "@tapgrant/core";

const gate = new MCPApprovalGate({
  store, policy: Policy.stepUp(), clientId: "documents-mcp",
  resource: "https://docs.example/mcp",
  verificationUri: "https://app.example/connect",
  notify: sendApprovalLink,
});
const sendDocument = requiresApproval(
  gate, {
    toolName: "send_document",
    operation: "send_document",
    effect: "I",
    preview: (arguments_) => ({
      title: "Send document",
      target: String(arguments_["document_id"]),
      consequences: ["Send to the document's configured recipient"],
      external_disclosure: true,
    }),
  },
  async ({ document_id }) => documents.send(document_id),
);
```

## Authorization boundary and statuses

Each invocation creates a short-lived, single-use grant bound to the tool,
operation, resource, R/C/I classification, and SHA-256 digest of canonical
arguments. Raw arguments are not copied into the action descriptor. Tool
authors must provide a preview builder for every call; it receives a private
snapshot of the arguments and returns a structured `ApprovalPreview` shown on
the TapGrant approval page. This is how the approver sees the relevant
recipient, target, changes, and consequences rather than only a tool name.
Keep that preview minimal, redact sensitive values, and use verified fields
only for data the application actually verified. The built-in renderer escapes
all content.

While approval is pending, the handler is not called. The wrapper checks the
live arguments against the approved binding, consumes the grant, and calls the
handler with the same private argument snapshot that was bound and previewed.
Argument mutation, denied, expired, or invalid grants raise
`MCPApprovalError`; MCP adapters should surface it as a tool execution error
(`isError: true`), never as successful tool content. If consumption succeeds
but the tool itself fails, a new approval is required for a retry.

The wrapped handler accepts JSON arguments as keyword arguments in Python or
one argument object in TypeScript. The notification callback is responsible
for delivering the approval URL through the application's authenticated
channel. Protect that one-time URL and user code as credentials.

## Reference implementation

The runnable Python and TypeScript examples define and register the same three
tool handlers:

- `examples/mcp/reference_server.py`
- `examples/mcp/reference_server.ts`

Run them from the repository root with
`python examples/mcp/reference_server.py` or
`node --experimental-strip-types examples/mcp/reference_server.ts`. Each uses
an in-memory document collection and an explicitly interactive, local demo
notifier. Each tool supplies a preview builder so the approval page shows
tool-specific details. It asks for a decision for each tool and applies that choice through
TapGrant's approve/deny transition; it does not automatically equate a pending
request with approval. The displayed URL is illustrative: the local notifier
simulates the human decision in the terminal rather than opening an approval
page. Replace this notifier and the in-memory store/document functions with
your app's authenticated approval flow and persistence before production. The
wrapped callables are ready to register with the MCP SDK your server already
uses; neither example adds an SDK dependency or implements MCP transport.

## Reference tool effects

| Tool | Effect | Why |
|---|---|---|
| `list_documents` | `R` | Read-only |
| `update_draft` | `C` | Changes a draft that can be revised |
| `send_document` | `I` | Sends/discloses information irreversibly |

The reference examples declare and gate all three ranks so the effect mapping
is explicit. In a production app, an `R` tool normally does not need approval
and can be registered directly. Do not rely on MCP client prompts,
approval-pending state, or an optional host UI for authorization.

MCP Apps are not implemented here. If an app later adds an MCP Apps `ui://`
resource, it is only a preview surface for compatible hosts; it is not the
TapGrant approval page, does not authorize an action, and must not enforce
execution. Server-side TapGrant decision and one-time action consumption
remain the sole authorization boundary.
