from __future__ import annotations

import pytest

from tapgrant.action import ActionDescriptor
from tapgrant.identity import IdentityError, IdentityMetadata
from tapgrant.models import DeviceSession, DeviceState
from tapgrant.page import default_page

IDENTITY = {
    "agent_id": "assistant-7",
    "agent_name": "Research Assistant",
    "agent_version": "2.1",
    "agent_provider": "Example AI",
    "client_id": "agent-client",
    "instance_id": "run-42",
    "initiating_user": "user-9",
    "delegation_chain": ["user-9", "assistant-7"],
    "identity_assurance": "authenticated",
}


def action(**overrides) -> ActionDescriptor:
    data = {
        "action_id": "a1",
        "action_type": "email",
        "operation": "send",
        "client_id": "app-client",
        "resource": "https://example.com/api",
        "identity": IdentityMetadata.from_dict(IDENTITY),
        **overrides,
    }
    return ActionDescriptor(**data)


def test_identity_round_trips_in_descriptor_and_canonical_form():
    descriptor = action()
    parsed = ActionDescriptor.from_dict(descriptor.to_dict())
    assert parsed.identity is not None
    assert parsed.identity.to_dict() == IDENTITY
    assert parsed.canonical() == descriptor.canonical()


def test_identity_change_changes_bound_action_digest():
    descriptor = action()
    changed = action(
        identity=IdentityMetadata.from_dict({**IDENTITY, "agent_name": "Different Agent"})
    )
    assert changed.digest() != descriptor.digest()


@pytest.mark.parametrize(
    "identity",
    [
        {"agent_id": ""},
        {"delegation_chain": ["agent", ""]},
        {"agent_id": "agent", "identity_assurance": "trusted"},
        {"agent_id": "agent", "unexpected": True},
        {"agent_id": "\ud800"},
        {},
    ],
)
def test_invalid_identity_is_rejected(identity):
    with pytest.raises(IdentityError):
        IdentityMetadata.from_dict(identity)


def test_unknown_descriptor_identity_does_not_get_ignored():
    raw = action().to_dict()
    raw["identity"] = {"agent_id": "agent", "unexpected": True}
    with pytest.raises(IdentityError, match="unknown identity"):
        ActionDescriptor.from_dict(raw)


def test_identity_page_escapes_values_and_clearly_labels_assurance_claim():
    descriptor = action(identity=IdentityMetadata.from_dict({
        **IDENTITY,
        "agent_name": '<img src=x onerror="alert(1)">',
    }))
    session = DeviceSession(
        device_hash="h",
        link_hash=None,
        user_code="",
        client_id="app-client",
        scope="send",
        resource="https://example.com/api",
        state=DeviceState.WAITING,
        meta={"purpose": "step_up", "action": descriptor.to_dict()},
    )
    page = default_page(session, None, {}, code_mode="none")
    assert '<img src=x' not in page
    assert "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;" in page
    assert "Agent identity" in page
    assert "not independently verified by TapGrant" in page
    assert "app-client" in page


def test_malformed_identity_is_omitted_from_page():
    session = DeviceSession(
        device_hash="h",
        link_hash=None,
        user_code="",
        client_id="app-client",
        scope="send",
        resource="https://example.com/api",
        state=DeviceState.WAITING,
        meta={"action": {"identity": {"agent_id": ""}}},
    )
    assert "Agent identity" not in default_page(session, None, {}, code_mode="none")
