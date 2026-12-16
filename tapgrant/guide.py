"""Helper to generate agent instructions for a tapgrant device flow."""

from __future__ import annotations

from typing import Any


GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code"


def steps(
    base_url: str,
    device_path: str = "/oauth/device",
    token_path: str = "/oauth/token",
    register_path: str | None = "/oauth/register",
    verification_path: str = "/oauth/connect",
    resource: str | None = None,
    scope: str = "read",
    register_fields: dict[str, Any] | None = None,
) -> list[str]:
    """Return the device-flow steps as plain text for an agent."""
    if resource is None:
        resource = f"{base_url.rstrip('/')}/api"
    base_url = base_url.rstrip("/")
    device = f"{base_url}{device_path}"
    token = f"{base_url}{token_path}"
    connect = f"{base_url}{verification_path}"

    said = []
    if register_path:
        fields = register_fields or {"client_name": "<your name>", "grant_types": [GRANT_TYPE, "refresh_token"], "token_endpoint_auth_method": "none"}
        said.append(f"Register once: `POST {base_url}{register_path}` with JSON `{fields}`. Keep the `client_id`.")

    said.append(
        f"`POST {device}` as a form: `client_id={{{{client_id}}}}`, `scope={scope}`, `resource={resource}`. "
        f"The answer has `device_code`, `user_code`, `verification_uri_complete`, `expires_in` and `interval`."
    )
    said.append(
        "Show the person `verification_uri_complete` as a link or QR code, and `user_code` beside it. "
        "The page shows the same code so they can compare. They type nothing. "
        "The link works once, for the first browser that opens it, and that browser must be theirs."
    )
    said.append(
        f"Meanwhile `POST {token}` as a form every `interval` seconds, never sooner: `grant_type={GRANT_TYPE}`, `device_code`, `client_id`. "
        "`authorization_pending`: keep waiting. `slow_down`: wait longer. `access_denied`: stop, the person said no. "
        "`expired_token`: start again only if the person wants to."
    )
    said.append(
        f"With the tokens, call `{resource}` with the access token as bearer in the `Authorization` header. "
        "The refresh token gets you a new pair and is replaced each time."
    )
    return said


def never_rules() -> list[str]:
    return [
        "Never open the link yourself, never answer the page behind it, and never sign in or make an account for the person.",
        "Keep `device_code` and every token out of the chat, out of addresses and out of logs. "
        "`verification_uri_complete` and `user_code` are the only things to show the person.",
    ]


def llms_txt_section(
    app_name: str,
    base_url: str,
    resource: str | None = None,
    scope: str = "read",
    register_path: str | None = "/oauth/register",
    device_path: str = "/oauth/device",
    token_path: str = "/oauth/token",
    verification_path: str = "/oauth/connect",
    register_fields: dict[str, Any] | None = None,
    extra_scope_help: str | None = None,
) -> str:
    """Return a markdown section suitable for an app's llms.txt."""
    base_url = base_url.rstrip("/")
    resource = resource or f"{base_url}/api"
    lines = [
        f"## How an assistant connects to {app_name}: the device flow first",
        "",
        "If you can send HTTP requests yourself, connect by the device flow (RFC 8628). "
        "It ends in one yes that the person gives on a page of this server. "
        "A yes sent by a program is refused.",
        "",
        *(f"{i}. {step}" for i, step in enumerate(steps(
            base_url=base_url,
            device_path=device_path,
            token_path=token_path,
            register_path=register_path,
            verification_path=verification_path,
            resource=resource,
            scope=scope,
            register_fields=register_fields,
        ), 1)),
        "",
        *(f"- {rule}" for rule in never_rules()),
    ]
    if extra_scope_help:
        lines += ["", f"- {extra_scope_help}"]
    return "\n".join(lines)


def hint(
    base_url: str,
    resource: str | None = None,
    scope: str = "read",
    device_path: str = "/oauth/device",
    token_path: str = "/oauth/token",
    register_path: str | None = "/oauth/register",
    note: str = "Device-flow hint for this application.",
) -> dict[str, Any]:
    """Return a JSON-serializable hint for a 401 response body."""
    base_url = base_url.rstrip("/")
    resource = resource or f"{base_url}/api"
    return {
        "note": note,
        "preferred_grant": GRANT_TYPE,
        "device_authorization_endpoint": f"{base_url}{device_path}",
        "registration_endpoint": f"{base_url}{register_path}" if register_path else None,
        "token_endpoint": f"{base_url}{token_path}",
        "resource": resource,
        "scope": scope,
        "show_the_person": ["verification_uri_complete", "user_code"],
        "never": never_rules(),
    }
