"""Framework-neutral helpers for action-bound MCP tool approval.

The module intentionally imports no MCP SDK. It wraps a tool handler, opens a
TapGrant device flow, and consumes the exact approval immediately before the
handler is invoked.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import secrets
import time
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from functools import wraps
from typing import Any, Literal, TypeVar

from . import core
from .action import ActionDescriptor, canonicalize, payload_sha256
from .models import (
    ActionMismatch,
    Approved,
    Denied,
    DeviceState,
    Effect,
    Expired,
    InvalidGrant,
    Policy,
)
from .preview import ApprovalPreview
from .store import DeviceStore

MCPRank = Literal["R", "C", "I"]
T = TypeVar("T")


class MCPApprovalError(RuntimeError):
    """A denied, expired, or invalid MCP tool approval.

    MCP SDK adapters should expose this as a tool execution error (`isError:
    true`), not as a successful tool result.
    """

    def __init__(self, status: str, message: str) -> None:
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class MCPApprovalRequest:
    """Safe, author-facing details for notifying a human about a pending call."""

    tool_name: str
    effect: MCPRank
    operation: str
    status: Literal["pending"]
    approval_url: str
    user_code: str | None
    expires_in: int
    action_digest: str


ApprovalNotifier = Callable[
    [MCPApprovalRequest], None | Awaitable[None]
]
PreviewFactory = Callable[[Mapping[str, Any]], ApprovalPreview]


class MCPApprovalGate:
    """Create and enforce one action-bound TapGrant approval per tool call."""

    def __init__(
        self,
        store: DeviceStore,
        policy: Policy,
        *,
        client_id: str,
        resource: str,
        verification_uri: str,
        notify: ApprovalNotifier,
        timeout: float | None = None,
        poll_interval: float = 0.1,
    ) -> None:
        if timeout is not None and timeout <= 0:
            raise ValueError("timeout must be positive")
        if poll_interval <= 0:
            raise ValueError("poll_interval must be positive")
        self.store = store
        self.policy = policy
        self.client_id = client_id
        self.resource = resource
        self.verification_uri = verification_uri
        self.notify = notify
        self.timeout = timeout
        self.poll_interval = poll_interval

    def _descriptor(
        self,
        *,
        tool_name: str,
        operation: str,
        arguments: Mapping[str, Any],
        effect: MCPRank,
        action_id: str,
        created_at: int,
        expires_at: int,
    ) -> ActionDescriptor:
        payload = canonicalize(dict(arguments)).encode("utf-8")
        return ActionDescriptor(
            action_id=action_id,
            action_type="mcp_tool",
            operation=operation,
            client_id=self.client_id,
            resource=self.resource,
            target=tool_name,
            payload_digest=payload_sha256(payload),
            effects=[effect],
            created_at=created_at,
            expires_at=expires_at,
        )

    async def execute(
        self,
        tool_name: str,
        arguments: Mapping[str, Any],
        handler: Callable[..., T],
        *,
        effect: MCPRank,
        preview: ApprovalPreview | PreviewFactory,
        operation: str | None = None,
    ) -> T:
        """Await human approval, consume its exact binding, then call a tool."""
        if effect not in ("R", "C", "I"):
            raise ValueError("effect must be R, C, or I")
        operation = operation or tool_name
        now = int(time.time())
        ttl = min(self.policy.expires_in, max(1, int(self.timeout))) if self.timeout else self.policy.expires_in
        expires_at = now + ttl
        action_id = "mcp_" + secrets.token_urlsafe(18)
        snapshot = json.loads(canonicalize(dict(arguments)))
        if not isinstance(snapshot, dict):
            raise ValueError("MCP arguments must be a JSON object")  # noqa: TRY004 - public error type
        preview_value = preview(snapshot) if callable(preview) else preview
        if not isinstance(preview_value, ApprovalPreview):
            raise TypeError("MCP preview must be an ApprovalPreview")
        preview_snapshot = ApprovalPreview.from_dict(preview_value.to_dict())
        action = self._descriptor(
            tool_name=tool_name,
            operation=operation,
            arguments=snapshot,
            effect=effect,
            action_id=action_id,
            created_at=now,
            expires_at=expires_at,
        )
        grant_policy = Policy(
            link_mode=self.policy.link_mode,
            code_mode=self.policy.code_mode,
            bind_browser=self.policy.bind_browser,
            expires_in=ttl,
            interval=self.policy.interval,
            slower_interval_step=self.policy.slower_interval_step,
            device_code_prefix=self.policy.device_code_prefix,
            link_secret_prefix=self.policy.link_secret_prefix,
            seat_prefix=self.policy.seat_prefix,
        )
        device_code, _, response = core.start(
            self.store,
            grant_policy,
            client_id=self.client_id,
            scope=f"tool:{tool_name}",
            resource=self.resource,
            verification_uri=self.verification_uri,
            effects=[Effect(id=tool_name, title=f"Run tool {tool_name}", rev=effect)],
            purpose="step_up",
            summary=f"Allow MCP tool {tool_name}",
            action=action,
            preview=preview_snapshot,
        )
        request = MCPApprovalRequest(
            tool_name=tool_name,
            effect=effect,
            operation=operation,
            status="pending",
            approval_url=str(
                response.get("verification_uri_complete") or response["verification_uri"]
            ),
            user_code=str(response["user_code"]) if response.get("user_code") else None,
            expires_in=ttl,
            action_digest=action.digest(),
        )
        device_hash = core._hash(device_code)
        try:
            notified = self.notify(request)
            if inspect.isawaitable(notified):
                await notified
        except BaseException:
            session = self.store.get_by_device_hash(device_hash)
            if session is not None and core.deny(self.store, session):
                self.store.delete(session)
            raise

        deadline = time.monotonic() + (self.timeout if self.timeout is not None else ttl)
        while True:
            session = self.store.get_by_device_hash(device_hash)
            if session is None:
                raise MCPApprovalError("invalid_grant", "MCP approval is no longer available")
            if session.state == DeviceState.DENIED:
                core.poll(self.store, device_code, self.client_id)
                raise MCPApprovalError("denied", "Human denied MCP tool execution")
            if session.state == DeviceState.APPROVED:
                break
            if session.until <= int(time.time()) or time.monotonic() >= deadline:
                if session.state == DeviceState.WAITING and core.deny(self.store, session):
                    self.store.delete(session)
                raise MCPApprovalError("expired", "MCP tool approval expired")
            await asyncio.sleep(min(self.poll_interval, max(0, deadline - time.monotonic())))

        # Check that the caller's arguments did not change while approval was pending.
        bound_now = self._descriptor(
            tool_name=tool_name,
            operation=operation,
            arguments=arguments,
            effect=effect,
            action_id=action_id,
            created_at=now,
            expires_at=expires_at,
        )
        result = core.consume(self.store, device_code, self.client_id, bound_now)
        if isinstance(result, ActionMismatch):
            raise MCPApprovalError("action_mismatch", "MCP tool arguments changed after approval")
        if isinstance(result, Denied):
            raise MCPApprovalError("denied", "Human denied MCP tool execution")
        if isinstance(result, Expired):
            raise MCPApprovalError("expired", "MCP tool approval expired")
        if isinstance(result, InvalidGrant) or not isinstance(result, Approved):
            raise MCPApprovalError("invalid_grant", "MCP approval could not be consumed")

        output = handler(**snapshot)
        if inspect.isawaitable(output):
            return await output  # type: ignore[return-value]
        return output


def requires_approval(
    gate: MCPApprovalGate,
    *,
    effect: MCPRank,
    preview: PreviewFactory,
    operation: str | None = None,
    tool_name: str | None = None,
) -> Callable[[Callable[..., T]], Callable[..., Awaitable[T]]]:
    """Decorate a keyword-argument tool handler with per-call approval."""

    def decorate(handler: Callable[..., T]) -> Callable[..., Awaitable[T]]:
        name = tool_name or handler.__name__
        selected_operation = operation or name

        @wraps(handler)
        async def wrapped(**arguments: Any) -> T:
            return await gate.execute(
                name,
                arguments,
                handler,
                effect=effect,
                preview=preview,
                operation=selected_operation,
            )

        return wrapped

    return decorate


__all__ = [
    "MCPApprovalError",
    "MCPApprovalGate",
    "MCPApprovalRequest",
    "requires_approval",
]
