"""Zero-dependency HTTP JSON-RPC 2.0 / MCP Approval Proxy for tapgrant.

Intercepts incoming MCP JSON-RPC ``tools/call`` requests, classifies each tool
by reversibility rank (``I`` Irreversible, ``C`` Changeable, ``R`` Readable),
forwards safe tools transparently to ``--upstream``, and pauses high-stakes
tools for 1-tap human approval via tapgrant's single-use link / QR flow.
"""

from __future__ import annotations

import fnmatch
import json
import math
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Sequence
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

from . import core, page, qr
from ._spec import ENDPOINTS, PROTOCOL_VERSION, SECURITY_HEADERS, RevRank
from .http import Response, TapGrant
from .models import (
    Approved,
    Denied,
    DeviceSession,
    DeviceState,
    Effect,
    Expired,
    Pending,
    Policy,
    SlowDown,
)
from .store import DeviceStore
from .stores import MemoryStore, SQLiteStore

MAX_BODY_BYTES = 1024 * 1024  # 1 MiB
WEBHOOK_TIMEOUT_S = 5.0
UPSTREAM_TIMEOUT_S = 30.0
_FORWARD_REQ_HEADERS = ("authorization", "mcp-session-id", "accept", "content-type")
_FORWARD_RESP_HEADERS = ("content-type", "mcp-session-id")
_JSON_SEC_HEADERS = {
    "Cache-Control": SECURITY_HEADERS["Cache-Control"],
    "Pragma": SECURITY_HEADERS["Pragma"],
    "X-Content-Type-Options": SECURITY_HEADERS["X-Content-Type-Options"],
}


def parse_patterns(values: Sequence[str] | str | None) -> tuple[str, ...]:
    """Parse repeatable or comma-separated glob patterns into a normalized tuple."""
    if values is None:
        return ()
    raw_items = [values] if isinstance(values, str) else list(values)
    patterns: list[str] = []
    for item in raw_items:
        for part in item.split(","):
            cleaned = part.strip()
            if cleaned:
                patterns.append(cleaned)
    return tuple(patterns)


def classify_tool(
    name: str,
    step_up_patterns: Sequence[str],
    changeable_patterns: Sequence[str] = (),
) -> RevRank:
    """Classify an MCP tool name into a reversibility rank (I, C, or R).

    Irreversible (``I``) patterns are checked first so overlapping globs fail safe.
    """
    for pattern in step_up_patterns:
        if fnmatch.fnmatch(name, pattern):
            return "I"
    for pattern in changeable_patterns:
        if fnmatch.fnmatch(name, pattern):
            return "C"
    return "R"


def _validate_http_url(url: str, field_name: str) -> str:
    parsed = urlsplit(url.strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"{field_name} must be a valid http:// or https:// URL: {url!r}")
    return url.strip()


def _truncate(text: str, max_len: int) -> str:
    if len(text) <= max_len:
        return text
    return text[: max(0, max_len - 1)] + "…"


def _format_arguments(arguments: Any, max_len: int = 240) -> str:
    if arguments is None:
        return ""
    try:
        rendered = json.dumps(arguments, ensure_ascii=False, sort_keys=True)
    except (TypeError, ValueError):
        rendered = str(arguments)
    return _truncate(rendered, max_len)


def _jsonrpc_error_response(
    req_id: Any,
    code: int,
    message: str,
    *,
    data: dict[str, Any] | None = None,
    http_status: int = 200,
) -> Response:
    err: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return Response(
        status=http_status,
        body={"jsonrpc": "2.0", "id": req_id, "error": err},
        headers=dict(_JSON_SEC_HEADERS),
    )


@dataclass
class ProxyConfig:
    upstream: str
    host: str = "127.0.0.1"
    port: int = 8081
    base_url: str | None = None
    step_up_patterns: tuple[str, ...] = ()
    changeable_patterns: tuple[str, ...] = ()
    approve_changeable: bool = False
    timeout: float = 300.0
    policy: str = "step_up"
    notify_webhook: str | None = None
    person_header: str = "X-Tapgrant-Person"
    demo_person: str | None = None
    db: str = ":memory:"
    cookie_secure: bool | None = None
    quiet: bool = False
    upstream_timeout: float = UPSTREAM_TIMEOUT_S

    def __post_init__(self) -> None:
        self.upstream = _validate_http_url(self.upstream, "upstream")
        if self.notify_webhook:
            self.notify_webhook = _validate_http_url(self.notify_webhook, "notify_webhook")
        if self.timeout <= 0:
            raise ValueError("timeout must be positive")
        if self.upstream_timeout <= 0:
            raise ValueError("upstream_timeout must be positive")
        # Validate policy preset eagerly
        Policy.from_name(self.policy)

    def resolved_base_url(self, bound_port: int | None = None) -> str:
        port = bound_port if bound_port is not None else self.port
        if self.base_url:
            return self.base_url.rstrip("/").replace("{port}", str(port))
        return f"http://{self.host}:{port}"

    def resolved_cookie_secure(self, bound_port: int | None = None) -> bool:
        if self.cookie_secure is not None:
            return self.cookie_secure
        return self.resolved_base_url(bound_port).lower().startswith("https://")


def _fire_notify_webhook(url: str, payload: dict[str, Any]) -> None:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=WEBHOOK_TIMEOUT_S) as resp:
            resp.read()
    except (urllib.error.URLError, TimeoutError, OSError):
        # Notification failures must never crash or bypass approval gating.
        pass


def _open_store(db: str) -> tuple[DeviceStore, sqlite3.Connection | None]:
    if db == ":memory:":
        return MemoryStore(), None
    db_path = Path(db)
    if db_path.parent and str(db_path.parent) not in ("", "."):
        db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path, check_same_thread=False)
    return SQLiteStore(conn), conn


class TapGrantProxyServer(ThreadingHTTPServer):
    """ThreadingHTTPServer serving both the MCP Approval Proxy and /connect UI."""

    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, config: ProxyConfig) -> None:
        self.config = config
        self._db_conn: sqlite3.Connection | None = None
        self._waiters_lock = threading.Lock()
        self._waiters: dict[str, threading.Event] = {}
        self._shutdown_event = threading.Event()
        super().__init__((config.host, config.port), _ProxyHandler)

        bound_port = int(self.server_address[1])
        store, conn = _open_store(config.db)
        self._db_conn = conn
        policy = Policy.from_name(config.policy)
        base_url = config.resolved_base_url(bound_port)
        connect_path = ENDPOINTS["connect"]["path"]
        verification_uri = f"{base_url}{connect_path}"
        cookie_secure = config.resolved_cookie_secure(bound_port)
        person_header_lower = config.person_header.lower()

        def get_person(headers: dict[str, str]) -> tuple[str, dict[str, Any]] | None:
            person_id = ""
            person_name = ""
            for k, v in headers.items():
                kl = k.lower()
                if kl == person_header_lower:
                    person_id = v.strip()
                elif kl == "x-tapgrant-person-name":
                    person_name = v.strip()
            if person_id:
                return person_id, {"name": person_name or person_id}
            if config.demo_person:
                return config.demo_person, {"name": config.demo_person}
            return None

        def on_approved(session: DeviceSession) -> dict[str, Any]:
            return {
                "approved": True,
                "scope": session.scope,
                "resource": session.resource,
            }

        def render_page(
            session: DeviceSession,
            person_id: str | None,
            person_data: dict[str, Any],
            code_mode: str,
        ) -> str:
            html = page.default_page(session, person_id, person_data, code_mode)
            if connect_path != "/oauth/connect":
                html = html.replace('action="/oauth/connect"', f'action="{connect_path}"', 1)
            return html

        self.tapgrant = TapGrant(
            store=store,
            policy=policy,
            verification_uri=verification_uri,
            on_approved=on_approved,
            get_person=get_person,
            render_page=render_page,
            cookie_secure=cookie_secure,
        )

    @property
    def base_url(self) -> str:
        return self.config.resolved_base_url(int(self.server_address[1]))

    def register_waiter(self, device_hash: str) -> threading.Event:
        ev = threading.Event()
        with self._waiters_lock:
            self._waiters[device_hash] = ev
        return ev

    def unregister_waiter(self, device_hash: str) -> None:
        with self._waiters_lock:
            self._waiters.pop(device_hash, None)

    def notify_waiters(self) -> None:
        with self._waiters_lock:
            items = list(self._waiters.items())
        for device_hash, ev in items:
            current = self.tapgrant.store.get_by_device_hash(device_hash)
            if current is None or current.state != DeviceState.WAITING:
                ev.set()

    def wait_for_decision(self, device_hash: str, ev: threading.Event, timeout: float) -> None:
        deadline = time.monotonic() + timeout
        while not self._shutdown_event.is_set():
            current = self.tapgrant.store.get_by_device_hash(device_hash)
            if current is None or current.state != DeviceState.WAITING:
                return
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            ev.wait(timeout=min(remaining, 0.5))
            ev.clear()

    def server_close(self) -> None:
        self._shutdown_event.set()
        with self._waiters_lock:
            for ev in self._waiters.values():
                ev.set()
        super().server_close()
        if self._db_conn is not None:
            self._db_conn.close()
            self._db_conn = None


class _ProxyHandler(BaseHTTPRequestHandler):
    server: TapGrantProxyServer

    def log_message(self, format: str, *args: Any) -> None:
        if not self.server.config.quiet:
            super().log_message(format, *args)

    def _send_response(self, resp: Response) -> None:
        payload = resp.to_bytes()
        self.send_response(resp.status)
        ct = resp.content_type
        if "charset=" not in ct.lower() and (ct.startswith("text/") or ct == "application/json"):
            ct = f"{ct}; charset=utf-8"
        self.send_header("Content-Type", ct)
        self.send_header("Content-Length", str(len(payload)))
        for k, v in resp.headers.items():
            if k.lower() in ("content-type", "content-length", "transfer-encoding"):
                continue
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(payload)

    def _read_body(self) -> bytes | None:
        raw_len = self.headers.get("Content-Length")
        if not raw_len:
            return b""
        try:
            length = int(raw_len)
        except ValueError:
            self._send_response(
                _jsonrpc_error_response(None, -32600, "Invalid Content-Length", http_status=400)
            )
            return None
        if length < 0 or length > MAX_BODY_BYTES:
            self._send_response(
                _jsonrpc_error_response(None, -32600, "Request body too large", http_status=413)
            )
            return None
        return self.rfile.read(length) if length > 0 else b""

    def _forward_to_upstream(self, raw_body: bytes, req_id: Any = None) -> Response:
        fwd_headers: dict[str, str] = {}
        for k, v in self.headers.items():
            if k.lower() in _FORWARD_REQ_HEADERS:
                fwd_headers[k] = v
        if not any(k.lower() == "content-type" for k in fwd_headers):
            fwd_headers["Content-Type"] = "application/json"

        req = urllib.request.Request(
            self.server.config.upstream,
            data=raw_body,
            headers=fwd_headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.server.config.upstream_timeout) as resp:
                resp_body = resp.read()
                resp_headers: dict[str, str] = {}
                content_type = resp.headers.get("Content-Type") or "application/json"
                for k, v in resp.headers.items():
                    if k.lower() in _FORWARD_RESP_HEADERS and k.lower() != "content-type":
                        resp_headers[k] = v
                return Response(
                    status=resp.status,
                    body=resp_body,
                    headers=resp_headers,
                    content_type=content_type,
                )
        except urllib.error.HTTPError as exc:
            err_body = exc.read()
            resp_headers = {}
            content_type = exc.headers.get("Content-Type") or "application/json" if exc.headers else "application/json"
            if exc.headers:
                for k, v in exc.headers.items():
                    if k.lower() in _FORWARD_RESP_HEADERS and k.lower() != "content-type":
                        resp_headers[k] = v
            return Response(
                status=exc.code,
                body=err_body,
                headers=resp_headers,
                content_type=content_type,
            )
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            return _jsonrpc_error_response(
                req_id,
                -32603,
                "Upstream MCP server unreachable",
                data={"detail": str(exc)},
                http_status=502,
            )

    def _require_approval(
        self,
        raw_body: bytes,
        req_id: Any,
        tool_name: str,
        arguments: Any,
        rank: RevRank,
    ) -> Response:
        cfg = self.server.config
        tg = self.server.tapgrant
        store = tg.store
        base_policy = tg.policy
        ttl_seconds = max(1, math.ceil(cfg.timeout))
        session_policy = Policy(
            link_mode=base_policy.link_mode,
            code_mode=base_policy.code_mode,
            bind_browser=base_policy.bind_browser,
            expires_in=ttl_seconds,
            interval=base_policy.interval,
            slower_interval_step=base_policy.slower_interval_step,
            device_code_prefix=base_policy.device_code_prefix,
            link_secret_prefix=base_policy.link_secret_prefix,
            seat_prefix=base_policy.seat_prefix,
        )

        arg_detail = _format_arguments(arguments)
        summary = f"Allow MCP tool {tool_name}"
        if arg_detail:
            summary = _truncate(f"{summary} with {arg_detail}", 280)
        effect = Effect(
            id=tool_name or "tool",
            title=f"Run tool {tool_name}",
            description=arg_detail,
            rev=rank,
        )

        client_id = "mcp-proxy"
        device_code, _link_secret, start_resp = core.start(
            store,
            session_policy,
            client_id=client_id,
            scope=f"tool:{tool_name}",
            resource=cfg.upstream,
            verification_uri=tg.verification_uri,
            effects=[effect],
            purpose="step_up",
            summary=summary,
        )
        device_hash = core._hash(device_code)
        approval_url = str(start_resp.get("verification_uri_complete") or start_resp["verification_uri"])
        user_code = start_resp.get("user_code")

        ev = self.server.register_waiter(device_hash)
        try:
            if not cfg.quiet:
                print(
                    f"\n[tapgrant proxy] Approval required ({rank}-rank): {tool_name}\n"
                    f"  Summary: {summary}\n"
                    f"  Approve: {approval_url}",
                    file=sys.stderr,
                    flush=True,
                )
                if user_code:
                    print(f"  Code:    {user_code}", file=sys.stderr, flush=True)
                try:
                    print(qr.render_terminal(approval_url), file=sys.stderr, flush=True)
                except ValueError:
                    pass

            if cfg.notify_webhook:
                notify_payload = {
                    "tool": tool_name,
                    "arguments": arguments,
                    "rev": rank,
                    "summary": summary,
                    "approval_url": approval_url,
                    "user_code": user_code,
                }
                threading.Thread(
                    target=_fire_notify_webhook,
                    args=(cfg.notify_webhook, notify_payload),
                    daemon=True,
                ).start()

            self.server.wait_for_decision(device_hash, ev, cfg.timeout)

            result = core.poll(store, device_code, client_id)
            if isinstance(result, Approved):
                return self._forward_to_upstream(raw_body, req_id=req_id)

            if isinstance(result, Denied):
                return _jsonrpc_error_response(
                    req_id,
                    -32001,
                    "Human denied tool execution",
                    data={"tool": tool_name, "reason": "access_denied"},
                )

            if isinstance(result, (Pending, SlowDown)):
                # Timed out before human decided: atomically invalidate session so late taps fail closed.
                session = store.get_by_device_hash(device_hash)
                if session is not None:
                    if core.deny(store, session):
                        store.delete(session)
                    else:
                        # A decision landed in the final instant — consume atomically once.
                        final_result = core.poll(store, device_code, client_id)
                        if isinstance(final_result, Approved):
                            return self._forward_to_upstream(raw_body, req_id=req_id)
                        if isinstance(final_result, Denied):
                            return _jsonrpc_error_response(
                                req_id,
                                -32001,
                                "Human denied tool execution",
                                data={"tool": tool_name, "reason": "access_denied"},
                            )

            if isinstance(result, Expired):
                pass

            return _jsonrpc_error_response(
                req_id,
                -32002,
                "Approval timed out",
                data={"tool": tool_name, "reason": "expired_token"},
            )
        finally:
            self.server.unregister_waiter(device_hash)

    def _handle_mcp(self) -> None:
        raw_body = self._read_body()
        if raw_body is None:
            return

        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            self._send_response(_jsonrpc_error_response(None, -32700, "Parse error", http_status=400))
            return

        if not isinstance(payload, dict) or payload.get("method") != "tools/call":
            req_id = payload.get("id") if isinstance(payload, dict) else None
            self._send_response(self._forward_to_upstream(raw_body, req_id=req_id))
            return

        req_id = payload.get("id")
        params = payload.get("params")
        if not isinstance(params, dict):
            self._send_response(self._forward_to_upstream(raw_body, req_id=req_id))
            return

        tool_name = str(params.get("name") or "")
        arguments = params.get("arguments")
        cfg = self.server.config
        rank = classify_tool(tool_name, cfg.step_up_patterns, cfg.changeable_patterns)

        if rank == "R":
            self._send_response(self._forward_to_upstream(raw_body, req_id=req_id))
            return

        if rank == "C" and not cfg.approve_changeable:
            if not cfg.quiet:
                print(
                    f"[tapgrant proxy] Forwarding C-rank tool {tool_name} ({_format_arguments(arguments, 120)})",
                    file=sys.stderr,
                    flush=True,
                )
            self._send_response(self._forward_to_upstream(raw_body, req_id=req_id))
            return

        resp = self._require_approval(raw_body, req_id, tool_name, arguments, rank)
        self._send_response(resp)

    def _dispatch(self, method: str) -> None:
        split = urlsplit(self.path)
        req_path = split.path

        if req_path == ENDPOINTS["health"]["path"] and method in ("GET", "HEAD"):
            self._send_response(
                Response(
                    status=200,
                    body={"ok": True, "version": PROTOCOL_VERSION, "mode": "mcp_proxy"},
                    headers=dict(_JSON_SEC_HEADERS),
                )
            )
            return

        if req_path == ENDPOINTS["connect"]["path"] and method in ("GET", "POST"):
            body = b""
            if method == "POST":
                maybe_body = self._read_body()
                if maybe_body is None:
                    return
                body = maybe_body
            query = parse_qs(split.query, keep_blank_values=True)
            headers = {k: v for k, v in self.headers.items()}
            try:
                resp = self.server.tapgrant.serve(method, "/oauth/connect", query, headers, body)
            finally:
                if method == "POST":
                    self.server.notify_waiters()
            self._send_response(resp)
            return

        if req_path in ("/mcp", "/") and method == "POST":
            self._handle_mcp()
            return

        self._send_response(
            Response(
                status=404,
                body={"error": "not_found", "error_description": "endpoint not found"},
                headers=dict(_JSON_SEC_HEADERS),
            )
        )

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_HEAD(self) -> None:
        self._dispatch("HEAD")

    def do_POST(self) -> None:
        self._dispatch("POST")


def create_proxy_server(config: ProxyConfig) -> TapGrantProxyServer:
    """Create a configured MCP Approval Proxy server ready for serve_forever()."""
    return TapGrantProxyServer(config)


__all__ = [
    "MAX_BODY_BYTES",
    "ProxyConfig",
    "TapGrantProxyServer",
    "classify_tool",
    "create_proxy_server",
    "parse_patterns",
]
