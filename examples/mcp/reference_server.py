"""Runnable, dependency-free reference tool set for MCP integrations.

Run from the repository root with: python examples/mcp/reference_server.py
This CLI demo asks for explicit local decisions; it is not an MCP transport or
a production approval notifier.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

# Keep the example runnable directly from a source checkout without installation.
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from tapgrant import ApprovalPreview, MemoryStore, Policy, core
from tapgrant.mcp import MCPApprovalGate, MCPApprovalRequest, requires_approval

store = MemoryStore()
policy = Policy.link_only()
documents = {
    "doc-1": {"title": "Quarterly plan", "draft": "Initial draft", "sent": False},
}


async def local_demo_notifier(request: MCPApprovalRequest) -> None:
    """Simulate a person deciding in this terminal; replace in a real server."""
    print(f"\nPending {request.effect}-rank tool: {request.tool_name}")
    print(f"Approval link (demo only): {request.approval_url}")
    choice = input("Approve this tool call? [y/N] ").strip().lower()

    # This local demo routes an explicit CLI choice through TapGrant's state
    # transition. A production notifier must direct the person to the app's
    # authenticated TapGrant approval page instead.
    secret = parse_qs(urlsplit(request.approval_url).query)["c"][0]
    seat = core.open_link(store, policy, secret)
    if seat is None:
        return
    session = core.get_seated(store, seat)
    if session is None:
        return
    if choice == "y":
        core.approve(store, session)
    else:
        core.deny(store, session)


gate = MCPApprovalGate(
    store,
    policy,
    client_id="reference-documents-server",
    resource="http://localhost:8080/mcp",
    verification_uri="http://localhost:8080/connect",
    notify=local_demo_notifier,
)


def list_preview(_arguments):
    return ApprovalPreview(
        title="List documents",
        target="Document collection",
        consequences=["Read document metadata"],
    )


def draft_preview(arguments):
    document_id = str(arguments.get("document_id", ""))
    text = str(arguments.get("text", ""))
    return ApprovalPreview(
        title="Update draft",
        target=document_id,
        declared={"Proposed draft text": text},
    )


def send_preview(arguments):
    document_id = str(arguments.get("document_id", ""))
    return ApprovalPreview(
        title="Send document",
        target=document_id,
        consequences=["Send this document to its configured recipient"],
        external_disclosure=True,
    )


@requires_approval(gate, effect="R", operation="list_documents", preview=list_preview)
async def list_documents() -> list[dict[str, str]]:
    return [{"id": key, "title": value["title"]} for key, value in documents.items()]


@requires_approval(gate, effect="C", operation="update_draft", preview=draft_preview)
async def update_draft(document_id: str, text: str) -> dict[str, str]:
    documents[document_id]["draft"] = text
    return {"document_id": document_id, "status": "draft_updated"}


@requires_approval(gate, effect="I", operation="send_document", preview=send_preview)
async def send_document(document_id: str) -> dict[str, str]:
    documents[document_id]["sent"] = True
    return {"document_id": document_id, "status": "sent"}


# Register these wrapped callables with the MCP SDK already used by your host.
TOOLS = {
    "list_documents": list_documents,  # R: read-only
    "update_draft": update_draft,  # C: revisable change
    "send_document": send_document,  # I: irreversible disclosure
}


async def main() -> None:
    for name, arguments in (
        ("list_documents", {}),
        ("update_draft", {"document_id": "doc-1", "text": "Updated draft"}),
        ("send_document", {"document_id": "doc-1"}),
    ):
        try:
            print(f"{name} -> {await TOOLS[name](**arguments)}")
        except Exception as error:  # noqa: BLE001 - demo prints any tool error
            print(f"{name} -> {type(error).__name__}: {error}")


if __name__ == "__main__":
    asyncio.run(main())
