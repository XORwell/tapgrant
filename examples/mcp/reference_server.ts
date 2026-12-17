/**
 * Runnable dependency-free reference tool set for MCP integrations.
 *
 * Run from the repository root with:
 *   node --experimental-strip-types examples/mcp/reference_server.ts
 * This CLI demo asks for explicit local decisions; it is not an MCP transport
 * or a production approval notifier.
 */
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import {
  approve,
  deny,
  getSeated,
  MCPApprovalGate,
  openLink,
  Policy,
  requiresApproval,
  MemoryStore,
  type MCPApprovalRequest,
} from "../../ts/src/index.ts";

const store = new MemoryStore();
const policy = Policy.linkOnly();
const prompt = createInterface({ input: stdin, output: stdout });
const documents: Record<string, { title: string; draft: string; sent: boolean }> = {
  "doc-1": { title: "Quarterly plan", draft: "Initial draft", sent: false },
};

async function localDemoNotifier(request: MCPApprovalRequest): Promise<void> {
  /** Simulate a person deciding in this terminal; replace in a real server. */
  console.log(`\nPending ${request.effect}-rank tool: ${request.toolName}`);
  console.log(`Approval link (demo only): ${request.approvalUrl}`);
  const choice = (await prompt.question("Approve this tool call? [y/N] ")).trim().toLowerCase();

  // This local demo routes an explicit CLI choice through TapGrant's state
  // transition. A production notifier must direct the person to the app's
  // authenticated TapGrant approval page instead.
  const secret = new URL(request.approvalUrl).searchParams.get("c");
  if (!secret) return;
  const seat = await openLink(store, policy, secret);
  if (!seat) return;
  const session = await getSeated(store, seat);
  if (!session) return;
  if (choice === "y") await approve(store, session);
  else await deny(store, session);
}

const gate = new MCPApprovalGate({
  store,
  policy,
  clientId: "reference-documents-server",
  resource: "http://localhost:8080/mcp",
  verificationUri: "http://localhost:8080/connect",
  notify: localDemoNotifier,
});

const listDocuments = requiresApproval(
  gate,
  {
    toolName: "list_documents",
    effect: "R",
    operation: "list_documents",
    preview: () => ({
      title: "List documents",
      target: "Document collection",
      consequences: ["Read document metadata"],
    }),
  },
  async () => Object.entries(documents).map(([id, doc]) => ({ id, title: doc.title })),
);

const updateDraft = requiresApproval(
  gate,
  {
    toolName: "update_draft",
    effect: "C",
    operation: "update_draft",
    preview: (args) => ({
      title: "Update draft",
      target: String(args["document_id"] ?? ""),
      declared: { "Proposed draft text": String(args["text"] ?? "") },
    }),
  },
  async (args: Record<string, unknown>) => {
    const { document_id, text } = args;
    const id = String(document_id);
    documents[id]!.draft = String(text);
    return { document_id: id, status: "draft_updated" };
  },
);

const sendDocument = requiresApproval(
  gate,
  {
    toolName: "send_document",
    effect: "I",
    operation: "send_document",
    preview: (args) => ({
      title: "Send document",
      target: String(args["document_id"] ?? ""),
      consequences: ["Send this document to its configured recipient"],
      external_disclosure: true,
    }),
  },
  async (args: Record<string, unknown>) => {
    const { document_id } = args;
    const id = String(document_id);
    documents[id]!.sent = true;
    return { document_id: id, status: "sent" };
  },
);

// Register these wrapped callables with the MCP SDK already used by your host.
export const tools = {
  list_documents: listDocuments, // R: read-only
  update_draft: updateDraft, // C: revisable change
  send_document: sendDocument, // I: irreversible disclosure
};

async function main(): Promise<void> {
  try {
    for (const [name, args] of [
      ["list_documents", {}],
      ["update_draft", { document_id: "doc-1", text: "Updated draft" }],
      ["send_document", { document_id: "doc-1" }],
    ] as const) {
      try {
        console.log(`${name} ->`, await tools[name](args));
      } catch (error) {
        console.log(`${name} ->`, error instanceof Error ? `${error.name}: ${error.message}` : error);
      }
    }
  } finally {
    prompt.close();
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href) {
  await main();
}
