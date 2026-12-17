"""Optional, framework-neutral delegated approval validation helpers.

Callers authenticate both parties and own durable delegation and revocation
storage. These helpers validate supplied claims; they do not verify identity.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from collections.abc import Set as AbstractSet
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any

Scalar = str | int | bool
ScopeInput = Mapping[str, Scalar | list[Scalar] | tuple[Scalar, ...]]
Scope = Mapping[str, tuple[Scalar, ...]]

_ATTRIBUTES = frozenset(
    {"action_type", "operation", "client_id", "resource", "target", "amount_minor", "currency"}
)
_MAX_ID_LENGTH = 128
_MAX_SCOPE_ATTRIBUTES = 16
_MAX_SCOPE_VALUES = 64
_HARD_MAX_DEPTH = 8
_CURRENCY = re.compile(r"^[A-Z]{3}$")


@dataclass(frozen=True)
class Delegation:
    delegation_id: str
    delegator_id: str
    delegate_id: str
    scope: Scope
    expires_at: int
    depth: int
    chain: tuple[str, ...]


@dataclass(frozen=True)
class DelegationResult:
    authorized: bool
    actual_approver_id: str | None
    delegation_id: str | None
    delegator_id: str | None
    delegation_chain: tuple[str, ...]
    depth: int
    reason: str


def _valid_id(value: Any) -> bool:
    return isinstance(value, str) and 0 < len(value) <= _MAX_ID_LENGTH and bool(value.strip())


def _valid_scalar(value: Any) -> bool:
    return (
        isinstance(value, str) and 0 < len(value) <= 256 and value != "*"
        or isinstance(value, bool)
        or isinstance(value, int) and not isinstance(value, bool) and abs(value) <= 9_007_199_254_740_991
    )


def _valid_attribute_value(attribute: str, value: Any) -> bool:
    if not _valid_scalar(value):
        return False
    if attribute == "amount_minor":
        return isinstance(value, int) and not isinstance(value, bool) and value >= 0
    if attribute == "currency":
        return isinstance(value, str) and _CURRENCY.fullmatch(value) is not None
    return True


def _normalize_scope(value: Any) -> dict[str, tuple[Scalar, ...]] | None:
    if not isinstance(value, Mapping) or not 0 < len(value) <= _MAX_SCOPE_ATTRIBUTES:
        return None
    normalized: dict[str, tuple[Scalar, ...]] = {}
    for attribute, raw_values in value.items():
        if not isinstance(attribute, str) or attribute not in _ATTRIBUTES:
            return None
        values = raw_values if isinstance(raw_values, (list, tuple)) else (raw_values,)
        if not 0 < len(values) <= _MAX_SCOPE_VALUES or not all(
            _valid_attribute_value(attribute, item) for item in values
        ):
            return None
        if len({(type(item), item) for item in values}) != len(values):
            return None
        normalized[attribute] = tuple(values)
    return normalized


def _is_subset(child: Mapping[str, tuple[Scalar, ...]], parent: Mapping[str, tuple[Scalar, ...]]) -> bool:
    return all(
        attribute in child
        and all(
            any(type(value) is type(allowed) and value == allowed for allowed in parent[attribute])
            for value in child[attribute]
        )
        for attribute in parent
    )


def _valid_time(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 9_007_199_254_740_991


def _valid_parent(parent: Any, max_depth: int) -> bool:
    if not isinstance(parent, Delegation):
        return False
    return (
        _valid_id(parent.delegation_id)
        and _valid_id(parent.delegator_id)
        and _valid_id(parent.delegate_id)
        and parent.delegator_id != parent.delegate_id
        and _valid_time(parent.expires_at)
        and isinstance(parent.depth, int)
        and not isinstance(parent.depth, bool)
        and 1 <= parent.depth < max_depth
        and isinstance(parent.chain, tuple)
        and len(parent.chain) == parent.depth
        and all(_valid_id(item) for item in parent.chain)
        and parent.chain[-1] == parent.delegation_id
        and len(set(parent.chain)) == len(parent.chain)
        and _normalize_scope(parent.scope) is not None
    )


def create_delegation(
    *,
    delegation_id: str,
    delegator_id: str,
    delegate_id: str,
    scope: ScopeInput,
    expires_at: int,
    now: int,
    authority: ScopeInput | None = None,
    parent: Delegation | None = None,
    max_depth: int = 3,
) -> Delegation:
    """Create a bounded delegation; root grants must fit existing authority."""
    if (
        not _valid_id(delegation_id)
        or not _valid_id(delegator_id)
        or not _valid_id(delegate_id)
        or delegator_id == delegate_id
    ):
        raise ValueError("invalid delegation identity")
    if not _valid_time(now) or not _valid_time(expires_at) or expires_at <= now:
        raise ValueError("delegation must expire after now")
    if (
        not isinstance(max_depth, int)
        or isinstance(max_depth, bool)
        or not 1 <= max_depth <= _HARD_MAX_DEPTH
    ):
        raise ValueError("max_depth must be between 1 and 8")
    normalized = _normalize_scope(scope)
    if normalized is None:
        raise ValueError("invalid delegation scope")

    if parent is None:
        existing_authority = _normalize_scope(authority)
        if existing_authority is None or not _is_subset(normalized, existing_authority):
            raise ValueError("delegation scope exceeds or lacks existing authority")
        chain = (delegation_id,)
        depth = 1
    else:
        if authority is not None:
            raise ValueError("authority is only supplied for a root delegation")
        if not _valid_parent(parent, max_depth) or parent.delegate_id != delegator_id:
            raise ValueError("invalid parent delegation")
        parent_scope = _normalize_scope(parent.scope)
        if (
            parent_scope is None
            or not _is_subset(normalized, parent_scope)
            or expires_at > parent.expires_at
            or delegation_id in parent.chain
        ):
            raise ValueError("child delegation exceeds parent authority")
        chain = (*parent.chain, delegation_id)
        depth = parent.depth + 1
    return Delegation(
        delegation_id,
        delegator_id,
        delegate_id,
        MappingProxyType({key: tuple(values) for key, values in normalized.items()}),
        expires_at,
        depth,
        chain,
    )


def _valid_action(action: Any) -> bool:
    if not isinstance(action, Mapping) or any(
        not isinstance(key, str) or key not in _ATTRIBUTES for key in action
    ):
        return False
    return all(_valid_attribute_value(attribute, value) for attribute, value in action.items())


def validate_delegation(
    delegation: Any,
    *,
    approver_id: Any,
    action: Any,
    now: int,
    revoked_ids: AbstractSet[str] | None = None,
    is_revoked: Callable[[str], bool] | None = None,
    max_depth: int = 3,
) -> DelegationResult:
    """Check delegation and scope, returning attribution only on authorization."""
    denial = lambda reason: DelegationResult(False, None, None, None, (), 0, reason)
    if (
        not isinstance(max_depth, int)
        or isinstance(max_depth, bool)
        or not 1 <= max_depth <= _HARD_MAX_DEPTH
    ):
        return denial("invalid_max_depth")
    if not isinstance(delegation, Delegation) or not _valid_parent(delegation, max_depth + 1):
        return denial("invalid_delegation")
    if delegation.depth > max_depth:
        return denial("max_depth_exceeded")
    if not _valid_time(now):
        return denial("invalid_time")
    if now >= delegation.expires_at:
        return denial("expired")
    if not _valid_id(approver_id) or approver_id != delegation.delegate_id:
        return denial("approver_mismatch")
    if revoked_ids is not None:
        try:
            if any(delegation_id in revoked_ids for delegation_id in delegation.chain):
                return denial("revoked")
        except Exception:  # noqa: BLE001
            return denial("revocation_check_failed")
    if is_revoked is not None:
        for delegation_id in delegation.chain:
            try:
                status = is_revoked(delegation_id)
            except Exception:  # noqa: BLE001
                return denial("revocation_check_failed")
            if not isinstance(status, bool):
                return denial("revocation_check_failed")
            if status:
                return denial("revoked")
    if not _valid_action(action):
        return denial("invalid_action")
    scope = _normalize_scope(delegation.scope)
    if scope is None:
        return denial("invalid_delegation")
    for attribute, allowed in scope.items():
        if attribute not in action:
            return denial("missing_attribute")
        actual = action[attribute]
        if not any(type(actual) is type(value) and actual == value for value in allowed):
            return denial("scope_mismatch")
    return DelegationResult(
        True,
        approver_id,
        delegation.delegation_id,
        delegation.delegator_id,
        delegation.chain,
        delegation.depth,
        "authorized",
    )


__all__ = [
    "Delegation",
    "DelegationResult",
    "create_delegation",
    "validate_delegation",
]
