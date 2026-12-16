"""Standalone zero-dependency HTTP sidecar for tapgrant.

Run with:
    tapgrant serve --host 127.0.0.1 --port 8080 --db :memory:

Environment variables (CLI flags override env vars):
    TAPGRANT_HOST             Bind address (default: 127.0.0.1)
    TAPGRANT_PORT             Listen port (default: 8080)
    TAPGRANT_BASE_URL         Public base URL (default: http://<host>:<port>)
    TAPGRANT_PREFIX           Optional route prefix, e.g. /oauth (default: "")
    TAPGRANT_DB               SQLite path or ":memory:" (default: tapgrant.db)
    TAPGRANT_POLICY           Policy preset name (default: compare_code)
    TAPGRANT_COOKIE_SECURE    "true"/"false" (default: true iff base_url is https)
    TAPGRANT_APPROVE_WEBHOOK  Optional HTTP URL called on approval to mint tokens
    TAPGRANT_LOGIN_URL        Optional login URL to 303-redirect logged-out browsers (supports {next})
    TAPGRANT_PERSON_HEADER    Header carrying authenticated person ID (default: X-Tapgrant-Person)
    TAPGRANT_DEMO_PERSON      Optional fallback person ID for local testing/demos
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import signal
import socket
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

from . import page, qr
from ._spec import ENDPOINTS, POLICIES, PROTOCOL_VERSION, SECURITY_HEADERS
from .http import Response, TapGrant
from .models import DeviceSession, Effect, Policy
from .proxy import ProxyConfig, create_proxy_server, parse_patterns
from .store import DeviceStore
from .stores import MemoryStore, SQLiteStore

MAX_BODY_BYTES = 64 * 1024
WEBHOOK_TIMEOUT_S = 5.0


def _parse_bool(raw: str) -> bool:
    val = raw.strip().lower()
    if val in ("1", "true", "yes", "on"):
        return True
    if val in ("0", "false", "no", "off"):
        return False
    raise ValueError(f"invalid boolean value: {raw!r}")


def _normalize_prefix(prefix: str) -> str:
    cleaned = prefix.strip()
    if not cleaned or cleaned == "/":
        return ""
    if not cleaned.startswith("/"):
        cleaned = "/" + cleaned
    return cleaned.rstrip("/")


@dataclass
class SidecarConfig:
    host: str = "127.0.0.1"
    port: int = 8080
    base_url: str | None = None
    prefix: str = ""
    db: str = "tapgrant.db"
    policy: str = "compare_code"
    cookie_secure: bool | None = None
    approve_webhook: str | None = None
    login_url: str | None = None
    person_header: str = "X-Tapgrant-Person"
    demo_person: str | None = None
    quiet: bool = False

    def resolved_prefix(self) -> str:
        return _normalize_prefix(self.prefix)

    def resolved_base_url(self, bound_port: int | None = None) -> str:
        port = bound_port if bound_port is not None else self.port
        if self.base_url:
            return self.base_url.rstrip("/").replace("{port}", str(port))
        return f"http://{self.host}:{port}"

    def resolved_cookie_secure(self, bound_port: int | None = None) -> bool:
        if self.cookie_secure is not None:
            return self.cookie_secure
        return self.resolved_base_url(bound_port).lower().startswith("https://")


def _call_approve_webhook(url: str, session: DeviceSession) -> dict[str, Any]:
    body = json.dumps(
        {
            "device_hash": session.device_hash,
            "person_id": session.meta.get("person_id"),
            "client_id": session.client_id,
            "scope": session.scope,
            "resource": session.resource,
            "purpose": session.purpose,
            "summary": session.summary,
            "effects": [effect.to_dict() for effect in session.effects],
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=WEBHOOK_TIMEOUT_S) as resp:
        raw = resp.read().decode("utf-8")
    data = json.loads(raw) if raw.strip() else {}
    if not isinstance(data, dict):
        raise TypeError("approve webhook must return a JSON object")
    return data


def _open_store(db: str) -> tuple[DeviceStore, sqlite3.Connection | None]:
    if db == ":memory:":
        return MemoryStore(), None
    db_path = Path(db)
    if db_path.parent and str(db_path.parent) not in ("", "."):
        db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path, check_same_thread=False)
    return SQLiteStore(conn), conn


def build_tapgrant(
    config: SidecarConfig,
    *,
    bound_port: int | None = None,
) -> tuple[TapGrant, sqlite3.Connection | None]:
    store, conn = _open_store(config.db)
    policy = Policy.from_name(config.policy)
    prefix = config.resolved_prefix()
    base_url = config.resolved_base_url(bound_port)
    connect_path = f"{prefix}{ENDPOINTS['connect']['path']}"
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
        if config.approve_webhook:
            extra = _call_approve_webhook(config.approve_webhook, session)
            return {"approved": True, "scope": session.scope, **extra}
        return {
            "approved": True,
            "access_token": f"tga_{secrets.token_urlsafe(32)}",
            "token_type": "Bearer",
            "scope": session.scope,
            "resource": session.resource,
        }

    def render_page(session: DeviceSession, person_id: str | None, person_data: dict[str, Any], code_mode: str) -> str:
        html = page.default_page(session, person_id, person_data, code_mode)
        if connect_path != "/oauth/connect":
            html = html.replace('action="/oauth/connect"', f'action="{connect_path}"', 1)
        return html

    tg = TapGrant(
        store=store,
        policy=policy,
        verification_uri=verification_uri,
        on_approved=on_approved,
        get_person=get_person,
        render_page=render_page,
        cookie_secure=cookie_secure,
        login_url=config.login_url,
    )
    return tg, conn


class TapGrantSidecarServer(ThreadingHTTPServer):
    """ThreadingHTTPServer holding TapGrant state and optional SQLite connection."""

    allow_reuse_address = True

    def __init__(self, config: SidecarConfig) -> None:
        self.config = config
        self._db_conn: sqlite3.Connection | None = None
        self.tapgrant: TapGrant | None = None
        self.prefix = config.resolved_prefix()
        super().__init__((config.host, config.port), _SidecarHandler)
        bound_port = int(self.server_address[1])
        self.tapgrant, self._db_conn = build_tapgrant(config, bound_port=bound_port)

    @property
    def base_url(self) -> str:
        return self.config.resolved_base_url(int(self.server_address[1]))

    def server_close(self) -> None:
        super().server_close()
        if self._db_conn is not None:
            self._db_conn.close()
            self._db_conn = None


class _SidecarHandler(BaseHTTPRequestHandler):
    server: TapGrantSidecarServer

    def log_message(self, format: str, *args: Any) -> None:
        if not self.server.config.quiet:
            super().log_message(format, *args)

    def _send_response(self, resp: Response) -> None:
        payload = resp.to_bytes()
        self.send_response(resp.status)
        self.send_header("Content-Type", f"{resp.content_type}; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        for k, v in resp.headers.items():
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
                Response(
                    status=400,
                    body={"error": "invalid_request", "error_description": "invalid Content-Length"},
                    headers={"Cache-Control": SECURITY_HEADERS["Cache-Control"], "Pragma": SECURITY_HEADERS["Pragma"]},
                )
            )
            return None
        if length < 0 or length > MAX_BODY_BYTES:
            self._send_response(
                Response(
                    status=413,
                    body={"error": "invalid_request", "error_description": "request body too large"},
                    headers={"Cache-Control": SECURITY_HEADERS["Cache-Control"], "Pragma": SECURITY_HEADERS["Pragma"]},
                )
            )
            return None
        return self.rfile.read(length) if length > 0 else b""

    def _dispatch(self, method: str) -> None:
        split = urlsplit(self.path)
        req_path = split.path
        health_path = ENDPOINTS["health"]["path"]

        if req_path == health_path and method in ("GET", "HEAD"):
            self._send_response(
                Response(
                    status=200,
                    body={"ok": True, "version": PROTOCOL_VERSION},
                    headers={
                        "Cache-Control": SECURITY_HEADERS["Cache-Control"],
                        "Pragma": SECURITY_HEADERS["Pragma"],
                        "X-Content-Type-Options": SECURITY_HEADERS["X-Content-Type-Options"],
                    },
                )
            )
            return

        prefix = self.server.prefix
        route_map = {
            f"{prefix}{ENDPOINTS['device']['path']}": "/oauth/device",
            f"{prefix}{ENDPOINTS['connect']['path']}": "/oauth/connect",
            f"{prefix}{ENDPOINTS['token']['path']}": "/oauth/token",
        }
        internal_path = route_map.get(req_path)
        if internal_path is None:
            self._send_response(
                Response(
                    status=404,
                    body={"error": "not_found", "error_description": "endpoint not found"},
                    headers={
                        "Cache-Control": SECURITY_HEADERS["Cache-Control"],
                        "X-Content-Type-Options": SECURITY_HEADERS["X-Content-Type-Options"],
                    },
                )
            )
            return

        body = b""
        if method == "POST":
            maybe_body = self._read_body()
            if maybe_body is None:
                return
            body = maybe_body

        query = parse_qs(split.query, keep_blank_values=True)
        headers = {k: v for k, v in self.headers.items()}
        assert self.server.tapgrant is not None

        try:
            resp = self.server.tapgrant.serve(method, internal_path, query, headers, body)
        except (urllib.error.URLError, ValueError, TypeError) as exc:
            self._send_response(
                Response(
                    status=502,
                    body={"error": "server_error", "error_description": f"approval webhook failed: {exc}"},
                    headers={"Cache-Control": SECURITY_HEADERS["Cache-Control"]},
                )
            )
            return
        self._send_response(resp)

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_HEAD(self) -> None:
        self._dispatch("HEAD")

    def do_POST(self) -> None:
        self._dispatch("POST")


def create_server(config: SidecarConfig) -> TapGrantSidecarServer:
    """Create a configured ThreadingHTTPServer ready for serve_forever()."""
    return TapGrantSidecarServer(config)


def _config_from_args(args: argparse.Namespace) -> SidecarConfig:
    env = os.environ
    host = args.host if args.host is not None else env.get("TAPGRANT_HOST", "127.0.0.1")
    port = args.port if args.port is not None else int(env.get("TAPGRANT_PORT", "8080"))
    base_url = args.base_url if args.base_url is not None else env.get("TAPGRANT_BASE_URL")
    prefix = args.prefix if args.prefix is not None else env.get("TAPGRANT_PREFIX", "")
    db = args.db if args.db is not None else env.get("TAPGRANT_DB", "tapgrant.db")
    policy = args.policy if args.policy is not None else env.get("TAPGRANT_POLICY", "compare_code")
    approve_webhook = (
        args.approve_webhook if args.approve_webhook is not None else env.get("TAPGRANT_APPROVE_WEBHOOK")
    )
    login_url = args.login_url if args.login_url is not None else env.get("TAPGRANT_LOGIN_URL")
    person_header = (
        args.person_header if args.person_header is not None else env.get("TAPGRANT_PERSON_HEADER", "X-Tapgrant-Person")
    )
    demo_person = args.demo_person if args.demo_person is not None else env.get("TAPGRANT_DEMO_PERSON")

    cookie_secure: bool | None = args.cookie_secure
    if cookie_secure is None and "TAPGRANT_COOKIE_SECURE" in env and env["TAPGRANT_COOKIE_SECURE"].strip():
        cookie_secure = _parse_bool(env["TAPGRANT_COOKIE_SECURE"])

    return SidecarConfig(
        host=host,
        port=port,
        base_url=base_url or None,
        prefix=prefix,
        db=db,
        policy=policy,
        cookie_secure=cookie_secure,
        approve_webhook=approve_webhook or None,
        login_url=login_url or None,
        person_header=person_header,
        demo_person=demo_person or None,
        quiet=args.quiet,
    )


def detect_lan_ip() -> str:
    """Detect the host's preferred LAN IPv4 address using a non-sending UDP socket."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        ip = str(sock.getsockname()[0])
        return ip or "127.0.0.1"
    except OSError:
        return "127.0.0.1"
    finally:
        sock.close()


def _http_post_json(url: str, payload: dict[str, Any], timeout: float = 10.0) -> tuple[int, dict[str, Any]]:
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
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            data = json.loads(raw) if raw.strip() else {}
            return resp.status, data if isinstance(data, dict) else {}
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            data = json.loads(raw) if raw.strip() else {}
        except ValueError:
            data = {"error": "http_error", "error_description": raw}
        return exc.code, data if isinstance(data, dict) else {}


def run_demo(
    args: argparse.Namespace,
    *,
    on_ready: Callable[[dict[str, Any]], None] | None = None,
    interval_override: float | None = None,
) -> int:
    """Run an interactive local TapGrant approval demo."""
    if args.lan:
        lan_ip = detect_lan_ip()
        host = "0.0.0.0"
        base_url: str | None = f"http://{lan_ip}:{{port}}"
    else:
        host = args.host
        base_url = None

    config = SidecarConfig(
        host=host,
        port=args.port,
        base_url=base_url,
        db=":memory:",
        policy=args.policy,
        demo_person="sam",
        quiet=True,
    )
    server = create_server(config)
    bound_port = int(server.server_address[1])
    local_base = f"http://127.0.0.1:{bound_port}"
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()

    try:
        effects = [
            Effect(id="read", title="Read account balance", rev="R"),
            Effect(id="pay", title=args.action, rev="I"),
        ]
        client_id = "tapgrant-demo-agent"
        status, start_data = _http_post_json(
            f"{local_base}{ENDPOINTS['device']['path']}",
            {
                "client_id": client_id,
                "scope": "read pay",
                "resource": f"{server.base_url}/api",
                "purpose": "step_up",
                "summary": args.action,
                "effects": [e.to_dict() for e in effects],
            },
        )
        if status != 200 or "device_code" not in start_data:
            print(f"error: failed to start device session ({status}): {start_data}", file=sys.stderr)
            return 1

        approval_url = str(start_data.get("verification_uri_complete") or start_data["verification_uri"])
        user_code = start_data.get("user_code")
        interval = float(interval_override if interval_override is not None else start_data.get("interval", 5))
        device_code = str(start_data["device_code"])

        print(f"\ntapgrant demo — action: {args.action}", flush=True)
        print(f"Policy: {args.policy} | Server: {server.base_url}\n", flush=True)
        try:
            print(qr.render_terminal(approval_url), flush=True)
        except ValueError:
            pass
        print(f"\nOpen on your phone or browser:\n  {approval_url}", flush=True)
        if user_code:
            print(f"Compare code: {user_code}", flush=True)
        print("\nWaiting for 1-tap approval (Ctrl+C to cancel)...", flush=True)

        if not args.no_browser and not args.lan:
            with suppress(webbrowser.Error, OSError):
                webbrowser.open(approval_url)

        if on_ready is not None:
            on_ready(start_data)

        token_url = f"{local_base}{ENDPOINTS['token']['path']}"
        while True:
            time.sleep(interval)
            poll_status, poll_data = _http_post_json(
                token_url,
                {"device_code": device_code, "client_id": client_id},
            )
            if poll_status == 200:
                print("\nApproved! Token payload received:", flush=True)
                print(json.dumps(poll_data, indent=2, ensure_ascii=False), flush=True)
                return 0

            err = str(poll_data.get("error") or "")
            if poll_status == 202 or err == "authorization_pending":
                print(".", end="", flush=True)
                continue
            if poll_status == 429 or err == "slow_down":
                interval += 5.0
                print(" (slow_down)", end="", flush=True)
                continue
            if err == "access_denied":
                print("\nDenied by human.", flush=True)
                return 1
            if err == "expired_token":
                print("\nApproval request expired.", flush=True)
                return 1

            print(f"\nUnexpected response ({poll_status}): {poll_data}", file=sys.stderr, flush=True)
            return 1
    except KeyboardInterrupt:
        print("\nCancelled.", flush=True)
        return 1
    finally:
        server.shutdown()
        server.server_close()


def _proxy_config_from_args(args: argparse.Namespace) -> ProxyConfig:
    env = os.environ
    upstream = args.upstream if args.upstream is not None else env.get("TAPGRANT_UPSTREAM")
    if not upstream:
        raise ValueError("--upstream (or TAPGRANT_UPSTREAM) is required")
    host = args.host if args.host is not None else env.get("TAPGRANT_HOST", "127.0.0.1")
    port = args.port if args.port is not None else int(env.get("TAPGRANT_PORT", "8081"))
    base_url = args.base_url if args.base_url is not None else env.get("TAPGRANT_BASE_URL")
    step_up_raw = args.step_up if args.step_up else ([env["TAPGRANT_STEP_UP"]] if env.get("TAPGRANT_STEP_UP") else [])
    changeable_raw = (
        args.changeable if args.changeable else ([env["TAPGRANT_CHANGEABLE"]] if env.get("TAPGRANT_CHANGEABLE") else [])
    )
    approve_changeable = args.approve_changeable
    if approve_changeable is None:
        raw_ac = env.get("TAPGRANT_APPROVE_CHANGEABLE", "").strip()
        approve_changeable = _parse_bool(raw_ac) if raw_ac else False
    timeout = args.timeout if args.timeout is not None else float(env.get("TAPGRANT_TIMEOUT", "300"))
    policy = args.policy if args.policy is not None else env.get("TAPGRANT_POLICY", "step_up")
    notify_webhook = (
        args.notify_webhook if args.notify_webhook is not None else env.get("TAPGRANT_NOTIFY_WEBHOOK")
    )
    person_header = (
        args.person_header if args.person_header is not None else env.get("TAPGRANT_PERSON_HEADER", "X-Tapgrant-Person")
    )
    demo_person = args.demo_person if args.demo_person is not None else env.get("TAPGRANT_DEMO_PERSON")
    db = args.db if args.db is not None else env.get("TAPGRANT_DB", ":memory:")

    cookie_secure: bool | None = args.cookie_secure
    if cookie_secure is None and "TAPGRANT_COOKIE_SECURE" in env and env["TAPGRANT_COOKIE_SECURE"].strip():
        cookie_secure = _parse_bool(env["TAPGRANT_COOKIE_SECURE"])

    return ProxyConfig(
        upstream=upstream,
        host=host,
        port=port,
        base_url=base_url or None,
        step_up_patterns=parse_patterns(step_up_raw),
        changeable_patterns=parse_patterns(changeable_raw),
        approve_changeable=approve_changeable,
        timeout=timeout,
        policy=policy,
        notify_webhook=notify_webhook or None,
        person_header=person_header,
        demo_person=demo_person or None,
        db=db,
        cookie_secure=cookie_secure,
        quiet=args.quiet,
    )


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="tapgrant", description="tapgrant CLI, demo, MCP approval proxy, and HTTP sidecar.")
    parser.add_argument("--version", action="version", version=f"tapgrant {PROTOCOL_VERSION}")
    sub = parser.add_subparsers(dest="command")

    serve_p = sub.add_parser("serve", help="Run the standalone tapgrant HTTP sidecar.")
    serve_p.add_argument("--host", default=None, help="Bind host (env: TAPGRANT_HOST, default: 127.0.0.1)")
    serve_p.add_argument("--port", type=int, default=None, help="Bind port (env: TAPGRANT_PORT, default: 8080)")
    serve_p.add_argument("--base-url", default=None, help="Public base URL (env: TAPGRANT_BASE_URL)")
    serve_p.add_argument("--prefix", default=None, help="Optional route prefix, e.g. /oauth (env: TAPGRANT_PREFIX)")
    serve_p.add_argument("--db", default=None, help='SQLite DB path or ":memory:" (env: TAPGRANT_DB)')
    serve_p.add_argument(
        "--policy",
        choices=sorted(POLICIES),
        default=None,
        help="Named policy preset (env: TAPGRANT_POLICY, default: compare_code)",
    )
    serve_p.add_argument(
        "--cookie-secure",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="Set Secure attribute on seat cookie (env: TAPGRANT_COOKIE_SECURE)",
    )
    serve_p.add_argument(
        "--approve-webhook",
        default=None,
        help="Optional webhook URL invoked on approval to mint tokens (env: TAPGRANT_APPROVE_WEBHOOK)",
    )
    serve_p.add_argument(
        "--login-url",
        default=None,
        help="Optional login URL to 303-redirect logged-out browsers; supports {next} placeholder (env: TAPGRANT_LOGIN_URL)",
    )
    serve_p.add_argument(
        "--person-header",
        default=None,
        help="Header carrying logged-in person ID (env: TAPGRANT_PERSON_HEADER, default: X-Tapgrant-Person)",
    )
    serve_p.add_argument(
        "--demo-person",
        default=None,
        help="Fallback person ID when no identity header is sent (env: TAPGRANT_DEMO_PERSON)",
    )
    serve_p.add_argument("--quiet", action="store_true", help="Suppress per-request access logs")

    demo_p = sub.add_parser("demo", help="Run an interactive 1-tap approval demo with live terminal QR code.")
    demo_p.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    demo_p.add_argument("--port", type=int, default=0, help="Bind port (default: 0 for auto-selected free port)")
    demo_p.add_argument("--lan", action="store_true", help="Bind 0.0.0.0 and advertise LAN IP for scanning on a real phone")
    demo_p.add_argument(
        "--policy",
        choices=sorted(POLICIES),
        default="compare_code",
        help="Named policy preset (default: compare_code)",
    )
    demo_p.add_argument("--action", default="Send €250 to Acme Corp", help="Irreversible action title to approve")
    demo_p.add_argument("--no-browser", action="store_true", help="Do not automatically open the approval URL in a browser")

    proxy_p = sub.add_parser("proxy", help="Run the zero-dependency MCP HTTP JSON-RPC 2.0 Approval Proxy.")
    proxy_p.add_argument(
        "--upstream",
        default=None,
        help="Upstream MCP HTTP endpoint URL (env: TAPGRANT_UPSTREAM, required)",
    )
    proxy_p.add_argument("--host", default=None, help="Bind host (env: TAPGRANT_HOST, default: 127.0.0.1)")
    proxy_p.add_argument("--port", type=int, default=None, help="Bind port (env: TAPGRANT_PORT, default: 8081)")
    proxy_p.add_argument("--base-url", default=None, help="Public base URL for human approval links (env: TAPGRANT_BASE_URL)")
    proxy_p.add_argument(
        "--step-up",
        action="append",
        default=None,
        help='Glob pattern(s) for I-rank tools requiring 1-tap approval, repeatable or comma-separated (env: TAPGRANT_STEP_UP)',
    )
    proxy_p.add_argument(
        "--changeable",
        action="append",
        default=None,
        help="Glob pattern(s) for C-rank tools, repeatable or comma-separated (env: TAPGRANT_CHANGEABLE)",
    )
    proxy_p.add_argument(
        "--approve-changeable",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="Also require 1-tap approval for C-rank tools (env: TAPGRANT_APPROVE_CHANGEABLE)",
    )
    proxy_p.add_argument(
        "--timeout",
        type=float,
        default=None,
        help="Seconds to wait for human approval before failing closed (env: TAPGRANT_TIMEOUT, default: 300)",
    )
    proxy_p.add_argument(
        "--policy",
        choices=sorted(POLICIES),
        default=None,
        help="Named policy preset (env: TAPGRANT_POLICY, default: step_up)",
    )
    proxy_p.add_argument(
        "--notify-webhook",
        default=None,
        help="Optional webhook URL notified when an approval is required (env: TAPGRANT_NOTIFY_WEBHOOK)",
    )
    proxy_p.add_argument(
        "--person-header",
        default=None,
        help="Header carrying logged-in person ID (env: TAPGRANT_PERSON_HEADER, default: X-Tapgrant-Person)",
    )
    proxy_p.add_argument(
        "--demo-person",
        default=None,
        help="Fallback person ID when no identity header is sent (env: TAPGRANT_DEMO_PERSON)",
    )
    proxy_p.add_argument("--db", default=None, help='SQLite DB path or ":memory:" (env: TAPGRANT_DB, default: :memory:)')
    proxy_p.add_argument(
        "--cookie-secure",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="Set Secure attribute on seat cookie (env: TAPGRANT_COOKIE_SECURE)",
    )
    proxy_p.add_argument("--quiet", action="store_true", help="Suppress terminal QR codes and per-request logs")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    if args.command == "demo":
        return run_demo(args)

    if args.command == "proxy":
        try:
            proxy_config = _proxy_config_from_args(args)
            proxy_server = create_proxy_server(proxy_config)
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2

        def _shutdown_proxy(_signum: int, _frame: Any) -> None:
            raise KeyboardInterrupt

        signal.signal(signal.SIGTERM, _shutdown_proxy)
        print(
            f"tapgrant MCP approval proxy v{PROTOCOL_VERSION} listening on {proxy_server.base_url}/mcp "
            f"-> {proxy_config.upstream} "
            f"(step_up={list(proxy_config.step_up_patterns)}, policy={proxy_config.policy})",
            flush=True,
        )
        try:
            proxy_server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            proxy_server.server_close()
        return 0

    if args.command != "serve":
        parser.print_help()
        return 0

    try:
        config = _config_from_args(args)
        server = create_server(config)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    def _shutdown(_signum: int, _frame: Any) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, _shutdown)
    prefix = config.resolved_prefix()
    print(
        f"tapgrant sidecar v{PROTOCOL_VERSION} listening on {server.base_url} "
        f"(policy={config.policy}, db={config.db}, prefix={prefix or '/'})",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
