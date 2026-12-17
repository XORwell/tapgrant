"""Focused tests for the dependency-free MCP tool integration."""

from __future__ import annotations

import asyncio
from urllib.parse import parse_qs, urlsplit

import pytest

from tapgrant import MemoryStore, Policy, core
from tapgrant.mcp import MCPApprovalError, MCPApprovalGate, requires_approval
from tapgrant.page import default_page
from tapgrant.preview import ApprovalPreview


def _preview(arguments):
    payload = arguments.get("payload", {})
    target = arguments.get("document_id", payload.get("document_id", "document collection"))
    return ApprovalPreview(title="MCP action details", target=str(target))


def _gate_with_human_decision(decision: str, *, mutate: dict | None = None):
    store = MemoryStore()
    policy = Policy.link_only()

    async def notify(request):
        assert request.status == "pending"
        query = parse_qs(urlsplit(request.approval_url).query)
        seat = core.open_link(store, policy, query["c"][0])
        assert seat is not None
        session = core.get_seated(store, seat)
        assert session is not None
        assert session.meta["preview"]["title"] == "MCP action details"
        assert session.meta["action"]["effects"] == [request.effect]
        assert "MCP action details" in default_page(session, "person", {}, policy.code_mode)
        if mutate is not None:
            mutate["arguments"]["payload"]["document_id"] = "changed"
        if decision == "approve":
            assert core.approve(store, session)
        elif decision == "deny":
            assert core.deny(store, session)

    gate = MCPApprovalGate(
        store,
        policy,
        client_id="mcp-test",
        resource="https://documents.example/mcp",
        verification_uri="https://tapgrant.example/connect",
        notify=notify,
        poll_interval=0.001,
    )
    return gate, store


def test_approved_tool_consumes_bound_action_before_call():
    gate, _ = _gate_with_human_decision("approve")
    calls = []

    @requires_approval(gate, effect="I", operation="send_document", preview=_preview)
    async def send_document(document_id: str):
        calls.append(document_id)
        return "sent"

    result = asyncio.run(send_document(document_id="doc-1"))
    assert result == "sent"
    assert calls == ["doc-1"]


def test_pending_request_is_not_authorization_and_denial_blocks_handler():
    gate, _ = _gate_with_human_decision("deny")
    calls = []

    async def update_draft(**arguments):
        calls.append(arguments)

    tool = requires_approval(gate, effect="C", preview=_preview)(update_draft)
    with pytest.raises(MCPApprovalError) as error:
        asyncio.run(tool(document_id="doc-1", text="draft"))
    assert error.value.status == "denied"
    assert calls == []


def test_changed_arguments_after_approval_fail_closed():
    mutation = {"arguments": {"payload": {"document_id": "doc-1"}}}
    gate, _ = _gate_with_human_decision("approve", mutate=mutation)
    calls = []

    async def update_draft(**arguments):
        calls.append(arguments)

    tool = requires_approval(gate, effect="C", preview=_preview)(update_draft)
    with pytest.raises(MCPApprovalError) as error:
        asyncio.run(tool(**mutation["arguments"]))
    assert error.value.status == "action_mismatch"
    assert calls == []


def test_handler_receives_approved_snapshot_if_arguments_change_after_binding_check():
    gate, store = _gate_with_human_decision("approve")
    payload = {"document_id": "doc-1"}
    original_delete = store.delete

    def mutate_then_delete(session):
        payload["document_id"] = "changed-after-check"
        return original_delete(session)

    store.delete = mutate_then_delete
    calls = []

    async def update_draft(**arguments):
        calls.append(arguments["payload"]["document_id"])
        return "updated"

    tool = requires_approval(gate, effect="C", preview=_preview)(update_draft)

    assert asyncio.run(tool(payload=payload)) == "updated"
    assert calls == ["doc-1"]


def test_unanswered_request_expires_without_running_tool():
    store = MemoryStore()
    gate = MCPApprovalGate(
        store,
        Policy.link_only(),
        client_id="mcp-test",
        resource="https://documents.example/mcp",
        verification_uri="https://tapgrant.example/connect",
        notify=lambda request: None,
        timeout=0.005,
        poll_interval=0.001,
    )
    calls = []

    async def list_documents():
        calls.append(True)

    tool = requires_approval(gate, effect="R", preview=_preview)(list_documents)
    with pytest.raises(MCPApprovalError) as error:
        asyncio.run(tool())
    assert error.value.status == "expired"
    assert calls == []
