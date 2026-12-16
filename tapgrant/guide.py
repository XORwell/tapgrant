"""Helper to generate agent instructions for a tapgrant device flow."""

from __future__ import annotations

from typing import Any

from .models import GrantPurpose

GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code"

RANK_RULES = (
    "Standing access uses a connect grant (`purpose=connect`). Ask only for the rights you need now.",
    (
        "Irreversible effects (rank I: send, disclose, pay, publish) need a fresh step-up grant (`purpose=step_up`). "
        "Do not treat a standing token as consent for an irreversible action the person has not just approved."
    ),
    "Never open the verification link yourself. Show `verification_uri_complete` to the person and poll until they answer.",
)


def steps(
    base_url: str,
    device_path: str = "/oauth/device",
    token_path: str = "/oauth/token",
    register_path: str | None = "/oauth/register",
    verification_path: str = "/oauth/connect",
    resource: str | None = None,
    scope: str = "read",
    code_mode: str = "compare_only",
    register_fields: dict[str, Any] | None = None,
    purpose: GrantPurpose = "connect",
) -> list[str]:
    """Return the device-flow steps as plain text for an agent."""
    if resource is None:
        resource = f"{base_url.rstrip('/')}/api"
    base_url = base_url.rstrip("/")
    device = f"{base_url}{device_path}"
    token = f"{base_url}{token_path}"

    said = []
    if purpose == "connect" and register_path:
        fields = register_fields or {"client_name": "<your name>", "grant_types": [GRANT_TYPE, "refresh_token"], "token_endpoint_auth_method": "none"}
        said.append(f"Register once: `POST {base_url}{register_path}` with JSON `{fields}`. Keep the `client_id`.")

    response_fields = "`device_code`, `verification_uri_complete`, `expires_in` and `interval`"
    if code_mode != "none":
        response_fields += ", `user_code`"

    if purpose == "step_up":
        said.append(
            f"`POST {device}` as a form for a step-up grant: `client_id={{{{client_id}}}}`, `scope={scope}`, "
            f"`resource={resource}`, `purpose=step_up` (and name the irreversible effect). The answer has {response_fields}."
        )
        said.append(
            "Show the person `verification_uri_complete` as a single-use link or QR code. "
            "They open it in their own browser and approve this one irreversible action. "
            "The link works once, for the first browser that opens it, and that browser must be theirs."
        )
    else:
        said.append(
            f"`POST {device}` as a form: `client_id={{{{client_id}}}}`, `scope={scope}`, `resource={resource}`. "
            f"The answer has {response_fields}."
        )
        if code_mode == "none":
            said.append(
                "Show the person `verification_uri_complete` as a single-use link or QR code. "
                "They open it in their own browser, sign in if needed, and confirm. "
                "The link works once, for the first browser that opens it, and that browser must be theirs."
            )
        elif code_mode == "compare_only":
            said.append(
                "Show the person `verification_uri_complete` as a link or QR code, and `user_code` beside it. "
                "The page shows the same code so they can compare. They type nothing. "
                "The link works once, for the first browser that opens it, and that browser must be theirs."
            )
        else:  # type_in
            said.append(
                "Show the person `verification_uri_complete` as a link or QR code, and `user_code` beside it. "
                "They open the page and type the code. The link may be omitted; then they browse to the verification page and type the code directly."
            )

    said.append(
        f"Meanwhile `POST {token}` as a form every `interval` seconds, never sooner: `grant_type={GRANT_TYPE}`, `device_code`, `client_id`. "
        "`authorization_pending`: keep waiting. `slow_down`: wait longer. `access_denied`: stop, the person said no. "
        "`expired_token`: start again only if the person wants to."
    )
    if purpose == "step_up":
        said.append("After approval, retry the irreversible action. Do not reuse the step-up link.")
    else:
        said.append(
            f"With the tokens, call `{resource}` with the access token as bearer in the `Authorization` header. "
            "The refresh token gets you a new pair and is replaced each time."
        )
    return said


def never_rules(code_mode: str = "compare_only") -> list[str]:
    rules = [
        "Never open the link yourself, never answer the page behind it, and never sign in or make an account for the person.",
    ]
    if code_mode == "none":
        rules.append(
            "Keep `device_code` and every token out of the chat, out of addresses and out of logs. "
            "`verification_uri_complete` is the only thing to show the person."
        )
    else:
        rules.append(
            "Keep `device_code` and every token out of the chat, out of addresses and out of logs. "
            "`verification_uri_complete` and `user_code` are the only things to show the person."
        )
    return rules


def llms_txt_section(
    app_name: str,
    base_url: str,
    resource: str | None = None,
    scope: str = "read",
    code_mode: str = "compare_only",
    register_path: str | None = "/oauth/register",
    device_path: str = "/oauth/device",
    token_path: str = "/oauth/token",
    verification_path: str = "/oauth/connect",
    register_fields: dict[str, Any] | None = None,
    extra_scope_help: str | None = None,
    purpose: GrantPurpose = "connect",
) -> str:
    """Return a markdown section suitable for an app's llms.txt."""
    base_url = base_url.rstrip("/")
    resource = resource or f"{base_url}/api"
    heading = (
        f"## How an assistant gets a step-up yes from {app_name}"
        if purpose == "step_up"
        else f"## How an assistant connects to {app_name}: the device flow first"
    )
    intro = (
        "For an irreversible action (rank I), request a fresh step-up grant. "
        "A standing access token is not consent for that action."
        if purpose == "step_up"
        else (
            "If you can send HTTP requests yourself, connect by the device flow (RFC 8628). "
            "It ends in one yes that the person gives on a page of this server. "
            "A yes sent by a program is refused."
        )
    )
    lines = [
        heading,
        "",
        intro,
        "",
        *(f"{i}. {step}" for i, step in enumerate(steps(
            base_url=base_url,
            device_path=device_path,
            token_path=token_path,
            register_path=register_path,
            verification_path=verification_path,
            resource=resource,
            scope=scope,
            code_mode=code_mode,
            register_fields=register_fields,
            purpose=purpose,
        ), 1)),
        "",
        *(f"- {rule}" for rule in never_rules(code_mode=code_mode if purpose == "connect" else "none")),
        "",
        "### Grant ranks",
        "",
        *(f"- {rule}" for rule in RANK_RULES),
    ]
    if extra_scope_help:
        lines += ["", f"- {extra_scope_help}"]
    return "\n".join(lines)


def hint(
    base_url: str,
    resource: str | None = None,
    scope: str = "read",
    code_mode: str = "compare_only",
    device_path: str = "/oauth/device",
    token_path: str = "/oauth/token",
    register_path: str | None = "/oauth/register",
    note: str = "Device-flow hint for this application.",
    purpose: GrantPurpose = "connect",
) -> dict[str, Any]:
    """Return a JSON-serializable hint for a 401 response body."""
    base_url = base_url.rstrip("/")
    resource = resource or f"{base_url}/api"
    effective_mode = code_mode if purpose == "connect" else "none"
    return {
        "note": note,
        "preferred_grant": GRANT_TYPE,
        "purpose": purpose,
        "device_authorization_endpoint": f"{base_url}{device_path}",
        "registration_endpoint": f"{base_url}{register_path}" if register_path and purpose == "connect" else None,
        "token_endpoint": f"{base_url}{token_path}",
        "resource": resource,
        "scope": scope,
        "show_the_person": ["verification_uri_complete", *([] if effective_mode == "none" else ["user_code"])],
        "never": never_rules(code_mode=effective_mode),
        "ranks": list(RANK_RULES),
    }
