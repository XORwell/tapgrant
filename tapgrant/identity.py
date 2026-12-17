"""Structured agent identity metadata for action descriptors."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


class IdentityError(ValueError):
    """Raised when agent identity metadata is malformed."""


def _validate_text(value: str, field_name: str) -> None:
    if not value.strip():
        raise IdentityError(f"{field_name} must be a non-empty string")
    if any(0xD800 <= ord(char) <= 0xDFFF for char in value):
        raise IdentityError(f"{field_name} must not contain lone surrogates")


@dataclass
class IdentityMetadata:
    """Optional agent attribution; values are claims, not independently verified."""

    agent_id: str | None = None
    agent_name: str | None = None
    agent_version: str | None = None
    agent_provider: str | None = None
    client_id: str | None = None
    instance_id: str | None = None
    initiating_user: str | None = None
    delegation_chain: list[str] | None = None
    identity_assurance: str = "self_declared"

    def __post_init__(self) -> None:
        for field_name in (
            "agent_id",
            "agent_name",
            "agent_version",
            "agent_provider",
            "client_id",
            "instance_id",
            "initiating_user",
        ):
            value = getattr(self, field_name)
            if value is not None:
                if not isinstance(value, str):
                    raise IdentityError(f"{field_name} must be a non-empty string")
                _validate_text(value, field_name)
        if self.delegation_chain is not None and (
            not isinstance(self.delegation_chain, list)
            or any(not isinstance(item, str) for item in self.delegation_chain)
        ):
            raise IdentityError("delegation_chain must be a list of non-empty strings")
        if self.delegation_chain is not None:
            for item in self.delegation_chain:
                _validate_text(item, "delegation_chain item")
        if self.identity_assurance not in ("authenticated", "self_declared"):
            raise IdentityError("identity_assurance must be authenticated or self_declared")
        if not any(
            getattr(self, field_name) is not None
            for field_name in (
                "agent_id",
                "agent_name",
                "agent_version",
                "agent_provider",
                "client_id",
                "instance_id",
                "initiating_user",
                "delegation_chain",
            )
        ):
            raise IdentityError("identity metadata must include at least one identity field")

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {}
        for field_name in (
            "agent_id",
            "agent_name",
            "agent_version",
            "agent_provider",
            "client_id",
            "instance_id",
            "initiating_user",
            "delegation_chain",
        ):
            value = getattr(self, field_name)
            if value is not None:
                data[field_name] = list(value) if field_name == "delegation_chain" else value
        data["identity_assurance"] = self.identity_assurance
        return data

    @classmethod
    def from_dict(cls, data: Any) -> IdentityMetadata:
        if not isinstance(data, dict):
            raise IdentityError("identity metadata must be an object")
        allowed = {
            "agent_id",
            "agent_name",
            "agent_version",
            "agent_provider",
            "client_id",
            "instance_id",
            "initiating_user",
            "delegation_chain",
            "identity_assurance",
        }
        unknown = set(data) - allowed
        if unknown:
            raise IdentityError(f"unknown identity fields: {', '.join(sorted(unknown))}")
        return cls(**data)


__all__ = ["IdentityError", "IdentityMetadata"]
