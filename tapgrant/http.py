"""HTTP handlers and optional FastAPI router for tapgrant."""

from __future__ import annotations

import hmac
import json
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qs, quote, urlsplit

from . import core, page
from ._spec import (
    DEFAULT_COOKIE_NAME,
    DEFAULT_MAX_CODE_ATTEMPTS,
    DEFAULT_QUERY_PARAM,
    ERROR_STATUS_CODES,
    GRANT_PURPOSES,
    SECURITY_HEADERS,
)
from .ask import AskError, AskSpec
from .events import EventSink, create_event, emit_event
from .models import (
    Approved,
    Denied,
    DeviceSession,
    DeviceState,
    Effect,
    Expired,
    GrantPurpose,
    InvalidGrant,
    Policy,
    SlowDown,
)
from .store import DeviceStore, StoreFullError

MAX_CLIENT_ID_LEN = 256
MAX_SCOPE_LEN = 1024
MAX_RESOURCE_LEN = 2048
MAX_USER_CODE_ATTEMPTS = DEFAULT_MAX_CODE_ATTEMPTS
CODE_FAILURE_WINDOW_S = 300
MAX_TRACKED_CODE_FAILURES = 10_000
EXPIRE_SWEEP_INTERVAL_S = 60

_JSON_HEADERS = {
    "Cache-Control": SECURITY_HEADERS["Cache-Control"],
    "Pragma": SECURITY_HEADERS["Pragma"],
    "X-Content-Type-Options": SECURITY_HEADERS["X-Content-Type-Options"],
}
_HTML_HEADERS = {
    "Cache-Control": SECURITY_HEADERS["Cache-Control"],
    "Referrer-Policy": SECURITY_HEADERS["Referrer-Policy"],
    "X-Frame-Options": SECURITY_HEADERS["X-Frame-Options"],
    "X-Content-Type-Options": SECURITY_HEADERS["X-Content-Type-Options"],
    "Content-Security-Policy": SECURITY_HEADERS["Content-Security-Policy"],
}
_PLAIN_HEADERS = {
    "Cache-Control": SECURITY_HEADERS["Cache-Control"],
    "Referrer-Policy": SECURITY_HEADERS["Referrer-Policy"],
    "X-Content-Type-Options": SECURITY_HEADERS["X-Content-Type-Options"],
}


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
    """Plug-and-play device authorization component.

    Optional audit sinks run inline. Sink exceptions propagate to the request
    caller; already-persisted session or decision state is not rolled back.
    """

    def __init__(
        self,
        store: DeviceStore,
        policy: Policy,
        verification_uri: str,
        on_approved: ApprovedFn,
        get_person: PersonFn,
        render_page: PageFn | None = None,
        cookie_name: str = DEFAULT_COOKIE_NAME,
        cookie_max_age: int | None = None,
        max_code_attempts: int = MAX_USER_CODE_ATTEMPTS,
        cookie_secure: bool = True,
        login_url: str | None = None,
        event_sink: EventSink | None = None,
    ) -> None:
        self.store = store
        self.policy = policy
        self.verification_uri = verification_uri.rstrip("/")
        self.on_approved = on_approved
        self.get_person = get_person
        self.render_page = render_page or page.default_page
        self.code_mode = self.policy.code_mode
        self.cookie_name = cookie_name
        self.cookie_max_age = policy.expires_in if cookie_max_age is None else cookie_max_age
        self.max_code_attempts = max(1, max_code_attempts)
        self.cookie_secure = cookie_secure
        self.login_url = login_url or None
        self.event_sink = event_sink
        self._state_lock = threading.Lock()
        self._in_flight: set[str] = set()
        self._code_failures: dict[str, list[float]] = {}
        self._last_expire: float = 0.0

    def _correlation_id(self, session: DeviceSession, *, persist: bool = True) -> str:
        """Return and persist the session UUID used to correlate audit events."""
        correlation_id = session.meta.get("correlation_id")
        if not isinstance(correlation_id, str):
            correlation_id = str(uuid.uuid4())
            session.meta["correlation_id"] = correlation_id
            if persist:
                updated = self.store.update(session)
                if updated is False:
                    raise RuntimeError("could not persist audit correlation id")
        return correlation_id

    @staticmethod
    def _event_attributes(session: DeviceSession) -> dict[str, str]:
        digest = session.meta.get("action_digest")
        return {"action_digest": digest} if isinstance(digest, str) else {}

    def _emit(
        self,
        event_type: str,
        session: DeviceSession,
        *,
        persist_correlation: bool = True,
        **attributes: Any,
    ) -> None:
        if self.event_sink is None:
            return
        emit_event(
            create_event(
                event_type,
                correlation_id=self._correlation_id(session, persist=persist_correlation),
                attributes=attributes,
            ),
            self.event_sink,
        )

    def _cookie(self, value: str = "", max_age: int | None = None) -> str:
        secure_attr = "; Secure" if self.cookie_secure else ""
        if not value:
            return f"{self.cookie_name}=; Path=/; Max-Age=0; HttpOnly{secure_attr}; SameSite=Lax"
        age = max_age if max_age is not None else self.cookie_max_age
        return f"{self.cookie_name}={value}; Path=/; Max-Age={age}; HttpOnly{secure_attr}; SameSite=Lax"

    def _held_seat(self, headers: dict[str, str]) -> str:
        raw = ""
        for k, v in headers.items():
            if k.lower() == "cookie":
                raw = v
                break
        if not raw:
            return ""
        found = [
            value
            for part in raw.split(";")
            for name, _, value in [part.strip().partition("=")]
            if name == self.cookie_name
        ]
        return found[0] if len(found) == 1 and len(found[0]) <= 128 else ""

    def _json_error(self, error: str, description: str, status: int = 400) -> Response:
        return Response(
            status=status,
            body={"error": error, "error_description": description},
            headers=dict(_JSON_HEADERS),
        )

    def _content_type(self, headers: dict[str, str]) -> str:
        for k, v in headers.items():
            if k.lower() == "content-type":
                return v.lower()
        return ""

    def _parse_body(
        self,
        body: bytes | str | dict[str, list[str]],
        headers: dict[str, str] | None = None,
    ) -> tuple[dict[str, list[str]], dict[str, Any] | None]:
        if isinstance(body, dict):
            return body, None
        text = body.decode("utf-8") if isinstance(body, bytes) else body
        if headers and "application/json" in self._content_type(headers):
            if not text.strip():
                return {}, {}
            parsed = json.loads(text)
            if not isinstance(parsed, dict):
                raise ValueError("JSON body must be an object")
            form: dict[str, list[str]] = {}
            for k, v in parsed.items():
                if isinstance(v, str):
                    form[k] = [v]
                elif isinstance(v, (int, float)) and not isinstance(v, bool):
                    form[k] = [str(v)]
            return form, parsed
        return parse_qs(text, keep_blank_values=True), None

    def _form(self, body: bytes | str | dict[str, list[str]]) -> dict[str, list[str]]:
        form, _ = self._parse_body(body)
        return form

    def _one(self, form: dict[str, list[str]], key: str) -> str:
        values = form.get(key, [])
        return values[0] if len(values) == 1 else ""

    def _maybe_expire(self) -> None:
        now_mono = time.monotonic()
        with self._state_lock:
            if self.event_sink is None and now_mono - self._last_expire < EXPIRE_SWEEP_INTERVAL_S:
                return
            self._last_expire = now_mono
        now = core._now()
        expire_with_sessions = getattr(self.store, "expire_old_with_sessions", None)
        if self.event_sink is not None and callable(expire_with_sessions):
            for session in expire_with_sessions(now):
                if session.state != DeviceState.DENIED:
                    self._emit(
                        "approval_expired",
                        session,
                        persist_correlation=False,
                        **self._event_attributes(session),
                    )
        else:
            self.store.expire_old(now)

    def _is_person_code_locked(self, person_id: str) -> bool:
        cutoff = time.monotonic() - CODE_FAILURE_WINDOW_S
        with self._state_lock:
            recent = [t for t in self._code_failures.get(person_id, []) if t > cutoff]
            if recent:
                self._code_failures[person_id] = recent
            else:
                self._code_failures.pop(person_id, None)
            return len(recent) >= self.max_code_attempts

    def _record_person_code_failure(self, person_id: str) -> bool:
        now_mono = time.monotonic()
        cutoff = now_mono - CODE_FAILURE_WINDOW_S
        with self._state_lock:
            if len(self._code_failures) >= MAX_TRACKED_CODE_FAILURES and person_id not in self._code_failures:
                stale = [k for k, ts in self._code_failures.items() if not any(t > cutoff for t in ts)]
                for k in stale:
                    del self._code_failures[k]
                if len(self._code_failures) >= MAX_TRACKED_CODE_FAILURES:
                    self._code_failures.pop(next(iter(self._code_failures)), None)
            recent = [t for t in self._code_failures.get(person_id, []) if t > cutoff]
            recent.append(now_mono)
            self._code_failures[person_id] = recent
            return len(recent) >= self.max_code_attempts

    def _record_session_code_failure(self, session: DeviceSession) -> bool:
        """Increment failed user_code attempts on a seated session; returns True if locked out."""
        with core._store_tx(self.store):
            current = self.store.get_by_device_hash(session.device_hash)
            if current is None or current.state != DeviceState.WAITING:
                return True
            attempts = int(current.meta.get("code_attempts", 0)) + 1
            if attempts >= self.max_code_attempts:
                core.deny(self.store, current)
                return True
            current.meta["code_attempts"] = attempts
            self.store.update(current)
            return False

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
            try:
                form, raw_json = self._parse_body(body or {}, headers)
            except (UnicodeDecodeError, ValueError):
                return self._json_error("invalid_request", "malformed request body", 400)
            return self._device(form, raw_json=raw_json)

        if path == "/oauth/token" and method == "POST":
            try:
                form, _ = self._parse_body(body or {}, headers)
            except (UnicodeDecodeError, ValueError):
                return self._json_error("invalid_request", "malformed request body", 400)
            return self._token(form)

        if path == "/oauth/connect":
            if method == "GET":
                return self._connect_get(query, headers)
            if method == "POST":
                try:
                    form = self._form(body or {})
                except UnicodeDecodeError:
                    return Response(status=400, body="invalid utf-8 body", headers=dict(_PLAIN_HEADERS), content_type="text/plain")
                return self._connect_post(form, headers)

        return Response(status=404, body="not found", headers=dict(_PLAIN_HEADERS), content_type="text/plain")

    def _device(
        self,
        form: dict[str, list[str]],
        *,
        raw_json: dict[str, Any] | None = None,
    ) -> Response:
        client_id = self._one(form, "client_id")
        scope = self._one(form, "scope") or "read"
        resource = self._one(form, "resource")
        if not client_id:
            return self._json_error("invalid_request", "client_id is required", 400)
        if not resource:
            return self._json_error("invalid_request", "resource is required", 400)
        if len(client_id) > MAX_CLIENT_ID_LEN or not client_id.isprintable():
            return self._json_error("invalid_request", "invalid client_id", 400)
        if len(scope) > MAX_SCOPE_LEN or not scope.isprintable():
            return self._json_error("invalid_scope", "invalid scope", 400)
        if len(resource) > MAX_RESOURCE_LEN or not resource.isprintable():
            return self._json_error("invalid_target", "invalid resource", 400)

        raw_purpose = self._one(form, "purpose")
        purpose: GrantPurpose = raw_purpose if raw_purpose in GRANT_PURPOSES else "connect"  # type: ignore[assignment]
        summary = self._one(form, "summary") or None

        effects: list[Effect] | None = None
        if raw_json is not None and "effects" in raw_json:
            raw_effects = raw_json["effects"]
            if isinstance(raw_effects, list):
                effects = [Effect.from_dict(item) for item in raw_effects if isinstance(item, dict)]
            elif raw_effects is not None:
                return self._json_error("invalid_request", "effects must be a list", 400)
        elif "effects" in form:
            raw_effects_str = self._one(form, "effects")
            if raw_effects_str:
                try:
                    parsed_effects = json.loads(raw_effects_str)
                except ValueError:
                    return self._json_error("invalid_request", "effects must be valid JSON", 400)
                if not isinstance(parsed_effects, list):
                    return self._json_error("invalid_request", "effects must be a JSON list", 400)
                effects = [Effect.from_dict(item) for item in parsed_effects if isinstance(item, dict)]

        ask: AskSpec | None = None
        raw_ask: Any = raw_json.get("ask") if raw_json is not None else None
        if raw_ask is None and "ask" in form:
            try:
                raw_ask = json.loads(self._one(form, "ask"))
            except ValueError:
                return self._json_error("invalid_request", "ask must be valid JSON", 400)
        if raw_ask is not None:
            try:
                ask = AskSpec.from_dict(raw_ask)
            except AskError as err:
                return self._json_error("invalid_request", str(err), 400)

        self._maybe_expire()
        try:
            device_code, _, response = core.start(
                self.store,
                self.policy,
                client_id=client_id,
                scope=scope,
                resource=resource,
                verification_uri=self.verification_uri,
                effects=effects,
                purpose=purpose,
                summary=summary,
                ask=ask,
            )
        except StoreFullError:
            return self._json_error("slow_down", "too many active device sessions", 429)

        if self.event_sink is not None:
            session = self.store.get_by_device_hash(core._hash(device_code))
            if session is not None:
                self._emit("session_created", session, purpose=purpose)
                self._emit("approval_requested", session, purpose=purpose)

        if self.code_mode == "none":
            response.pop("user_code", None)
        return Response(status=200, body=response, headers=dict(_JSON_HEADERS))

    def _login_redirect_location(self) -> str:
        assert self.login_url is not None
        next_path = urlsplit(self.verification_uri).path or "/oauth/connect"
        encoded_next = quote(next_path, safe="")
        if "{next}" in self.login_url:
            return self.login_url.replace("{next}", encoded_next)
        sep = "&" if "?" in self.login_url else "?"
        return f"{self.login_url}{sep}next={encoded_next}"

    def _needs_login_response(self) -> Response:
        if self.login_url:
            return Response(
                status=303,
                body="",
                headers={
                    "Location": self._login_redirect_location(),
                    **_PLAIN_HEADERS,
                },
                content_type="text/plain",
            )
        return Response(
            status=403,
            body=page.needs_login_page(self.verification_uri),
            headers=dict(_HTML_HEADERS),
            content_type="text/html",
        )

    def _connect_get(self, query: dict[str, list[str]], headers: dict[str, str]) -> Response:
        if DEFAULT_QUERY_PARAM in query:
            link_secrets = query.get(DEFAULT_QUERY_PARAM, [])
            if len(link_secrets) != 1:
                return Response(status=410, body="gone", headers=dict(_PLAIN_HEADERS), content_type="text/plain")
            seat = core.open_link(self.store, self.policy, link_secrets[0])
            if seat is None:
                return Response(status=410, body="gone", headers=dict(_PLAIN_HEADERS), content_type="text/plain")
            return Response(
                status=303,
                body="",
                headers={
                    "Location": self.verification_uri,
                    "Set-Cookie": self._cookie(seat),
                    "Referrer-Policy": "no-referrer",
                    "Cache-Control": "no-store",
                },
                content_type="text/plain",
            )

        seat = self._held_seat(headers)
        session = core.get_seated(self.store, seat) if seat else None
        if session is None:
            if self.policy.code_mode == "type_in" and self.policy.link_mode == "none":
                person = self.get_person(headers)
                if person is None:
                    return self._needs_login_response()
                person_id, person_data = person
                placeholder = DeviceSession(device_hash="", link_hash=None, user_code="", client_id="", scope="", resource="")
                html = self.render_page(placeholder, person_id, person_data, "type_in")
                return Response(status=200, body=html, headers=dict(_HTML_HEADERS), content_type="text/html")
            return Response(
                status=200,
                body=page.open_link_page(self.verification_uri),
                headers=dict(_HTML_HEADERS),
                content_type="text/html",
            )

        person = self.get_person(headers)
        if person is None:
            return self._needs_login_response()

        person_id, person_data = person
        html = self.render_page(session, person_id, person_data, self.code_mode)
        self._emit("approval_viewed", session)
        return Response(
            status=200,
            body=html,
            headers=dict(_HTML_HEADERS),
            content_type="text/html",
        )

    def _connect_post(self, form: dict[str, list[str]], headers: dict[str, str]) -> Response:
        type_in_unlinked = self.policy.code_mode == "type_in" and self.policy.link_mode == "none"

        if type_in_unlinked:
            person = self.get_person(headers)
            if person is None:
                return Response(status=403, body="login required", headers=dict(_PLAIN_HEADERS), content_type="text/plain")
            person_id, _person_data = person
            choice = self._one(form, "choice")
            if choice not in ("yes", "no", "answer"):
                return Response(status=400, body="choice must be yes or no", headers=dict(_PLAIN_HEADERS), content_type="text/plain")
            if self._is_person_code_locked(person_id):
                return Response(
                    status=429,
                    body="too many failed user code attempts",
                    headers=dict(_PLAIN_HEADERS),
                    content_type="text/plain",
                )
            entered = core.normalize_user_code(self._one(form, "user_code"))
            lookup = getattr(self.store, "get_by_user_code", None)
            session = lookup(entered) if (entered and callable(lookup)) else None
            now_ts = core._now()
            if (
                session is None
                or session.state != DeviceState.WAITING
                or session.until <= now_ts
                or not hmac.compare_digest(entered, core.normalize_user_code(session.user_code))
            ):
                locked = self._record_person_code_failure(person_id)
                if locked:
                    return Response(
                        status=429,
                        body="too many failed user code attempts",
                        headers=dict(_PLAIN_HEADERS),
                        content_type="text/plain",
                    )
                return Response(status=400, body="user code does not match", headers=dict(_PLAIN_HEADERS), content_type="text/plain")
        else:
            seat = self._held_seat(headers)
            session = core.get_seated(self.store, seat) if seat else None
            if session is None:
                return Response(status=409, body="session expired", headers=dict(_PLAIN_HEADERS), content_type="text/plain")

            person = self.get_person(headers)
            if person is None:
                return Response(status=403, body="login required", headers=dict(_PLAIN_HEADERS), content_type="text/plain")
            person_id, _person_data = person

            choice = self._one(form, "choice")
            if choice not in ("yes", "no", "answer"):
                return Response(status=400, body="choice must be yes or no", headers=dict(_PLAIN_HEADERS), content_type="text/plain")

            if self.code_mode == "type_in":
                entered = core.normalize_user_code(self._one(form, "user_code"))
                expected = core.normalize_user_code(session.user_code)
                if not entered or not hmac.compare_digest(entered, expected):
                    locked = self._record_session_code_failure(session)
                    if locked:
                        denied_session = self.store.get_by_device_hash(session.device_hash)
                        if denied_session is not None and denied_session.state == DeviceState.DENIED:
                            self._emit(
                                "approval_denied",
                                denied_session,
                                **self._event_attributes(denied_session),
                            )
                        return Response(
                            status=429,
                            body="too many failed user code attempts",
                            headers={**_PLAIN_HEADERS, "Set-Cookie": self._cookie("")},
                            content_type="text/plain",
                        )
                    return Response(status=400, body="user code does not match", headers=dict(_PLAIN_HEADERS), content_type="text/plain")

        ask_spec = session.ask
        if (ask_spec is None) == (choice == "answer"):
            return Response(status=400, body="choice does not match request kind", headers=dict(_PLAIN_HEADERS), content_type="text/plain")
        raw_answer: dict[str, Any] | None = None
        if ask_spec is not None and choice == "answer":
            raw_answer = {"text": self._one(form, "text")} if ask_spec.free_text else {"selected": form.get("selected", [])}
            try:
                ask_spec.validate_answer(raw_answer)
            except AskError as err:
                return Response(status=400, body=str(err), headers=dict(_PLAIN_HEADERS), content_type="text/plain")

        device_hash = session.device_hash
        with self._state_lock:
            if device_hash in self._in_flight:
                return Response(status=409, body="session expired", headers=dict(_PLAIN_HEADERS), content_type="text/plain")
            self._in_flight.add(device_hash)

        try:
            if choice == "no":
                if not core.deny(self.store, session):
                    return Response(
                        status=409,
                        body="session expired",
                        headers={**_PLAIN_HEADERS, "Set-Cookie": self._cookie("")},
                        content_type="text/plain",
                    )
                self._emit("approval_denied", session, **self._event_attributes(session))
                return Response(
                    status=200,
                    body=page.denied_page(),
                    headers={**_HTML_HEADERS, "Set-Cookie": self._cookie("")},
                    content_type="text/html",
                )

            # Re-check session is still waiting before invoking on_approved side effects.
            current = self.store.get_by_device_hash(device_hash)
            if current is None or current.state != DeviceState.WAITING or current.until <= core._now():
                return Response(
                    status=409,
                    body="session expired",
                    headers={**_PLAIN_HEADERS, "Set-Cookie": self._cookie("")},
                    content_type="text/plain",
                )

            current.meta["person_id"] = person_id
            if raw_answer is not None:
                applied = core.answer(self.store, current, raw_answer)
            else:
                payload = self.on_approved(current)
                applied = core.approve(self.store, current, payload={"person_id": person_id, **(payload or {})})
            if not applied:
                return Response(
                    status=409,
                    body="session expired",
                    headers={**_PLAIN_HEADERS, "Set-Cookie": self._cookie("")},
                    content_type="text/plain",
                )
            self._emit("approval_granted", current, **self._event_attributes(current))
            html = page.approved_page(current)
            return Response(
                status=200,
                body=html,
                headers={**_HTML_HEADERS, "Set-Cookie": self._cookie("")},
                content_type="text/html",
            )
        finally:
            with self._state_lock:
                self._in_flight.discard(device_hash)

    def _token(self, form: dict[str, list[str]]) -> Response:
        device_code = self._one(form, "device_code")
        client_id = self._one(form, "client_id")
        if not device_code or not client_id:
            return self._json_error("invalid_request", "device_code and client_id are required", 400)

        audit_session = None
        if self.event_sink is not None:
            candidate = self.store.get_by_device_hash(core._hash(device_code))
            if candidate is not None and hmac.compare_digest(candidate.client_id, client_id):
                self._correlation_id(candidate)
                audit_session = candidate

        result = core.poll(self.store, device_code, client_id)
        if audit_session is not None:
            if isinstance(result, Approved):
                self._emit(
                    "authorization_consumed",
                    audit_session,
                    result="consumed",
                    **self._event_attributes(audit_session),
                )
            elif isinstance(result, Expired):
                self._emit("approval_expired", audit_session, **self._event_attributes(audit_session))
                self._emit(
                    "authorization_consumed",
                    audit_session,
                    result="rejected",
                    **self._event_attributes(audit_session),
                )
            elif isinstance(result, Denied):
                self._emit(
                    "authorization_consumed",
                    audit_session,
                    result="rejected",
                    **self._event_attributes(audit_session),
                )
        if isinstance(result, Approved) and result.session.ask is not None:
            return Response(
                status=200,
                body={
                    "status": "answered",
                    "state": "answered",
                    "answer": (result.payload or {}).get("answer"),
                    "answered_at": result.session.answered_at,
                },
                headers=dict(_JSON_HEADERS),
            )
        if isinstance(result, Approved):
            return Response(
                status=200,
                body={"status": "approved", **(result.payload or {})},
                headers=dict(_JSON_HEADERS),
            )
        if isinstance(result, Denied):
            return self._json_error("access_denied", "the person said no", ERROR_STATUS_CODES["access_denied"])
        if isinstance(result, Expired):
            return self._json_error("expired_token", "device code expired", ERROR_STATUS_CODES["expired_token"])
        if isinstance(result, InvalidGrant):
            return self._json_error("invalid_grant", "device code is invalid", ERROR_STATUS_CODES["invalid_grant"])
        if isinstance(result, SlowDown):
            return self._json_error("slow_down", f"ask every {result.interval} seconds", ERROR_STATUS_CODES["slow_down"])
        return self._json_error("authorization_pending", "the person has not answered yet", ERROR_STATUS_CODES["authorization_pending"])

    @property
    def router(self):
        try:
            from fastapi import APIRouter, Request
            from fastapi import Response as FastAPIResponse
        except ImportError as e:  # pragma: no cover
            raise ImportError("fastapi is required for TapGrant.router; install tapgrant[fastapi]") from e

        r = APIRouter()

        def _to_fastapi(resp: Response) -> FastAPIResponse:
            return FastAPIResponse(
                content=resp.to_bytes(),
                status_code=resp.status,
                headers=resp.headers,
                media_type=resp.content_type,
            )

        async def _read_parsed(request: Request) -> tuple[dict[str, list[str]], dict[str, Any] | None] | None:
            raw = await request.body()
            try:
                return self._parse_body(raw, dict(request.headers))
            except (UnicodeDecodeError, ValueError):
                return None

        async def _read_form(request: Request) -> dict[str, list[str]] | None:
            raw = await request.body()
            try:
                return self._form(raw)
            except UnicodeDecodeError:
                return None

        async def device_endpoint(request):
            parsed = await _read_parsed(request)
            if parsed is None:
                return _to_fastapi(self._json_error("invalid_request", "malformed request body", 400))
            form, raw_json = parsed
            return _to_fastapi(self._device(form, raw_json=raw_json))

        async def connect_get(request):
            query: dict[str, list[str]] = {}
            for k, v in request.query_params.multi_items():
                query.setdefault(k, []).append(v)
            return _to_fastapi(self._connect_get(query, dict(request.headers)))

        async def connect_post(request):
            form = await _read_form(request)
            if form is None:
                return _to_fastapi(Response(status=400, body="invalid utf-8 body", headers=dict(_PLAIN_HEADERS), content_type="text/plain"))
            return _to_fastapi(self._connect_post(form, dict(request.headers)))

        async def token_endpoint(request):
            parsed = await _read_parsed(request)
            if parsed is None:
                return _to_fastapi(self._json_error("invalid_request", "malformed request body", 400))
            form, _ = parsed
            return _to_fastapi(self._token(form))

        for endpoint in (device_endpoint, connect_get, connect_post, token_endpoint):
            endpoint.__annotations__ = {"request": Request}

        r.add_api_route("/device", device_endpoint, methods=["POST"])
        r.add_api_route("/connect", connect_get, methods=["GET"])
        r.add_api_route("/connect", connect_post, methods=["POST"])
        r.add_api_route("/token", token_endpoint, methods=["POST"])

        return r
