"""HTTP handlers and optional FastAPI router for tapgrant."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Callable
from urllib.parse import parse_qs, urlsplit

from . import core, page
from .models import Approved, Denied, DeviceSession, DeviceState, Expired, InvalidGrant, Pending, Policy, SlowDown
from .store import DeviceStore


@dataclass
class Response:
    status: int
    body: bytes | str | dict[str, Any]
    headers: dict[str, str]
    content_type: str = "application/json"

    def to_bytes(self) -> bytes:
        if isinstance(self.body, bytes):
            return self.body
        if isinstance(self.body, dict):
            return json.dumps(self.body, ensure_ascii=False).encode("utf-8")
        return self.body.encode("utf-8") if isinstance(self.body, str) else b""


PersonFn = Callable[[dict[str, str]], tuple[str, dict[str, Any]] | None]
ApprovedFn = Callable[[DeviceSession], dict[str, Any] | None]
PageFn = Callable[[DeviceSession, str | None, dict[str, Any], str], str]


class TapGrant:
    """Plug-and-play device authorization component."""

    def __init__(
        self,
        store: DeviceStore,
        policy: Policy,
        verification_uri: str,
        on_approved: ApprovedFn,
        get_person: PersonFn,
        render_page: PageFn | None = None,
        cookie_name: str = "tapgrant_seat",
        cookie_max_age: int = 600,
    ) -> None:
        self.store = store
        self.policy = policy
        self.verification_uri = verification_uri.rstrip("/")
        self.on_approved = on_approved
        self.get_person = get_person
        self.render_page = render_page or page.default_page
        self.code_mode = self.policy.code_mode
        self.cookie_name = cookie_name
        self.cookie_max_age = cookie_max_age

    def _cookie(self, value: str = "", max_age: int | None = None) -> str:
        if not value:
            return f"{self.cookie_name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"
        age = max_age if max_age is not None else self.cookie_max_age
        return f"{self.cookie_name}={value}; Path=/; Max-Age={age}; HttpOnly; Secure; SameSite=Lax"

    def _held_seat(self, headers: dict[str, str]) -> str:
        raw = headers.get("Cookie", "")
        for part in raw.split(";"):
            name, _, value = part.strip().partition("=")
            if name == self.cookie_name and len(value) < 100:
                return value
        return ""

    def _json_error(self, error: str, description: str, status: int = 400) -> Response:
        return Response(status=status, body={"error": error, "error_description": description}, headers={})

    def _form(self, body: bytes | str | dict[str, list[str]]) -> dict[str, list[str]]:
        if isinstance(body, dict):
            return body
        if isinstance(body, bytes):
            body = body.decode("utf-8")
        return parse_qs(body, keep_blank_values=True)

    def _one(self, form: dict[str, list[str]], key: str) -> str:
        values = form.get(key, [])
        return values[0] if len(values) == 1 else ""

    def serve(
        self,
        method: str,
        path: str,
        query: dict[str, list[str]],
        headers: dict[str, str],
        body: bytes | str | dict[str, list[str]] | None = None,
    ) -> Response:
        path = urlsplit(path).path

        if path == "/oauth/device" and method == "POST":
            return self._device(self._form(body or {}))

        if path == "/oauth/token" and method == "POST":
            return self._token(self._form(body or {}))

        if path == "/oauth/connect":
            if method == "GET":
                return self._connect_get(query, headers)
            if method == "POST":
                return self._connect_post(self._form(body or {}), headers)

        return Response(status=404, body="not found", headers={}, content_type="text/plain")

    def _device(self, form: dict[str, list[str]]) -> Response:
        client_id = self._one(form, "client_id")
        scope = self._one(form, "scope") or "read"
        resource = self._one(form, "resource")
        if not client_id:
            return self._json_error("invalid_request", "client_id is required", 400)
        if not resource:
            return self._json_error("invalid_request", "resource is required", 400)

        _, _, response = core.start(
            self.store,
            self.policy,
            client_id=client_id,
            scope=scope,
            resource=resource,
            verification_uri=self.verification_uri,
        )
        if self.code_mode == "none":
            response.pop("user_code", None)
        return Response(status=200, body=response, headers={"Cache-Control": "no-store"})

    def _connect_get(self, query: dict[str, list[str]], headers: dict[str, str]) -> Response:
        link_secrets = query.get("c", [])
        if len(link_secrets) == 1:
            seat = core.open_link(self.store, self.policy, link_secrets[0])
            if seat is None:
                return Response(status=410, body="gone", headers={}, content_type="text/plain")
            return Response(
                status=303,
                body="",
                headers={
                    "Location": self.verification_uri,
                    "Set-Cookie": self._cookie(seat),
                    "Referrer-Policy": "no-referrer",
                },
                content_type="text/plain",
            )

        seat = self._held_seat(headers)
        session = core.get_seated(self.store, seat) if seat else None
        if session is None:
            if self.policy.code_mode == "type_in" and self.policy.link_mode == "none":
                # Type-in mode without a link: show the form directly.
                html = page.default_page(
                    DeviceSession(device_hash="", link_hash=None, user_code="", client_id="", scope="", resource=""),
                    None, {}, code_mode="type_in"
                )
                return Response(status=200, body=html, headers={}, content_type="text/html")
            return Response(
                status=200,
                body=page.open_link_page(self.verification_uri),
                headers={},
                content_type="text/html",
            )

        person = self.get_person(headers)
        if person is None:
            return Response(
                status=403,
                body=page.needs_login_page(self.verification_uri),
                headers={},
                content_type="text/html",
            )

        person_id, person_data = person
        html = self.render_page(session, person_id, person_data, self.code_mode)
        return Response(
            status=200,
            body=html,
            headers={"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline';"},
            content_type="text/html",
        )

    def _connect_post(self, form: dict[str, list[str]], headers: dict[str, str]) -> Response:
        seat = self._held_seat(headers)
        session = core.get_seated(self.store, seat) if seat else None
        if session is None:
            return Response(status=409, body="session expired", headers={}, content_type="text/plain")

        person = self.get_person(headers)
        if person is None:
            return Response(status=403, body="login required", headers={}, content_type="text/plain")

        if self.code_mode == "type_in":
            entered = self._one(form, "user_code").upper().replace(" ", "")
            expected = session.user_code.upper().replace("-", "")
            if entered != expected:
                return Response(status=400, body="user code does not match", headers={}, content_type="text/plain")

        choice = self._one(form, "choice")
        if choice not in ("yes", "no"):
            return Response(status=400, body="choice must be yes or no", headers={}, content_type="text/plain")

        if choice == "no":
            core.deny(self.store, session)
            return Response(
                status=200,
                body=page.denied_page(),
                headers={"Set-Cookie": self._cookie("")},
                content_type="text/html",
            )

        person_id, person_data = person
        payload = self.on_approved(session)
        core.approve(self.store, session, payload={"person_id": person_id, **(payload or {})})
        html = page.approved_page(session)
        return Response(
            status=200,
            body=html,
            headers={"Set-Cookie": self._cookie("")},
            content_type="text/html",
        )

    def _token(self, form: dict[str, list[str]]) -> Response:
        device_code = self._one(form, "device_code")
        client_id = self._one(form, "client_id")
        if not device_code or not client_id:
            return self._json_error("invalid_request", "device_code and client_id are required", 400)

        result = core.poll(self.store, device_code, client_id)
        if isinstance(result, Approved):
            return Response(status=200, body={"status": "approved", **(result.payload or {})}, headers={"Cache-Control": "no-store"})
        if isinstance(result, Denied):
            return self._json_error("access_denied", "the person said no", 400)
        if isinstance(result, Expired):
            return self._json_error("expired_token", "device code expired", 400)
        if isinstance(result, InvalidGrant):
            return self._json_error("invalid_grant", "device code is invalid", 400)
        if isinstance(result, SlowDown):
            return self._json_error("slow_down", f"ask every {result.interval} seconds", 429)
        return self._json_error("authorization_pending", "the person has not answered yet", 202)

    @property
    def router(self):
        try:
            from fastapi import APIRouter, Form, Request, Response as FastAPIResponse
        except ImportError as e:  # pragma: no cover
            raise ImportError("fastapi is required for TapGrant.router; install tapgrant[fastapi]") from e

        r = APIRouter()

        @r.post("/device")
        async def device_endpoint(
            client_id: str = Form(...),
            scope: str = Form("read"),
            resource: str = Form(...),
        ):
            _, _, response = core.start(
                self.store, self.policy, client_id, scope, resource, self.verification_uri
            )
            return response

        @r.get("/connect")
        async def connect_get(request: Request, c: str | None = None):
            query = {"c": [c]} if c else {}
            resp = self._connect_get(query, dict(request.headers))
            return FastAPIResponse(
                content=resp.to_bytes(),
                status_code=resp.status,
                headers=resp.headers,
                media_type=resp.content_type,
            )

        @r.post("/connect")
        async def connect_post(request: Request):
            form_data = await request.form()
            body = {k: [str(v)] for k, v in form_data.multi_items()}
            resp = self._connect_post(body, dict(request.headers))
            return FastAPIResponse(
                content=resp.to_bytes(),
                status_code=resp.status,
                headers=resp.headers,
                media_type=resp.content_type,
            )

        @r.post("/token")
        async def token_endpoint(
            device_code: str = Form(...),
            client_id: str = Form(...),
        ):
            result = core.poll(self.store, device_code, client_id)
            if isinstance(result, Approved):
                return {"status": "approved", **(result.payload or {})}
            if isinstance(result, Denied):
                from fastapi import HTTPException
                raise HTTPException(status_code=400, detail={"error": "access_denied", "error_description": "the person said no"})
            if isinstance(result, Expired):
                from fastapi import HTTPException
                raise HTTPException(status_code=400, detail={"error": "expired_token", "error_description": "device code expired"})
            if isinstance(result, InvalidGrant):
                from fastapi import HTTPException
                raise HTTPException(status_code=400, detail={"error": "invalid_grant", "error_description": "device code is invalid"})
            if isinstance(result, SlowDown):
                from fastapi import HTTPException
                raise HTTPException(status_code=429, detail={"error": "slow_down", "error_description": f"ask every {result.interval} seconds"})
            from fastapi import HTTPException
            raise HTTPException(status_code=202, detail={"error": "authorization_pending", "error_description": "the person has not answered yet"})

        return r
