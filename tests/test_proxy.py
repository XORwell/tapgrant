"""End-to-end tests for the MCP Approval Proxy (tapgrant.proxy) and tapgrant demo CLI."""

from __future__ import annotations

import http.client
import json
import threading
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlencode, urlsplit

import pytest

from tapgrant import cli
from tapgrant.proxy import (
    MAX_BODY_BYTES,
    ProxyConfig,
    classify_tool,
    create_proxy_server,
    parse_patterns,
)


class _MockUpstreamServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.lock = threading.Lock()
        super().__init__(("127.0.0.1", 0), _MockUpstreamHandler)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server_address[1]}/mcp"


class _MockUpstreamHandler(BaseHTTPRequestHandler):
    server: _MockUpstreamServer

    def log_message(self, format: str, *args: Any) -> None:
        pass

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length)
        payload = json.loads(raw.decode("utf-8"))
        headers = {k.lower(): v for k, v in self.headers.items()}
        with self.server.lock:
            self.server.calls.append({"path": self.path, "headers": headers, "payload": payload})

        req_id = payload.get("id")
        method = payload.get("method")
        if method == "tools/list":
            result: dict[str, Any] = {
                "tools": [
                    {"name": "get_balance"},
                    {"name": "update_note"},
                    {"name": "send_payment"},
                    {"name": "delete_user"},
                ]
            }
        elif method == "tools/call":
            params = payload.get("params") or {}
            result = {
                "content": [
                    {
                        "type": "text",
                        "text": f"executed:{params.get('name')}",
                    }
                ],
                "echo_args": params.get("arguments"),
            }
        else:
            result = {"ok": True, "method": method}

        resp_bytes = json.dumps({"jsonrpc": "2.0", "id": req_id, "result": result}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        if "mcp-session-id" in headers:
            self.send_header("Mcp-Session-Id", headers["mcp-session-id"])
        self.send_header("Content-Length", str(len(resp_bytes)))
        self.end_headers()
        self.wfile.write(resp_bytes)


class _MockWebhookServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []
        self.received = threading.Event()
        self.lock = threading.Lock()
        super().__init__(("127.0.0.1", 0), _MockWebhookHandler)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server_address[1]}/notify"


class _MockWebhookHandler(BaseHTTPRequestHandler):
    server: _MockWebhookServer

    def log_message(self, format: str, *args: Any) -> None:
        pass

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length)
        data = json.loads(raw.decode("utf-8"))
        with self.server.lock:
            self.server.events.append(data)
            self.server.received.set()
        body = b'{"ok":true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def _post_json(url: str, payload: dict[str, Any], headers: dict[str, str] | None = None) -> tuple[int, dict[str, str], dict[str, Any]]:
    body = json.dumps(payload).encode("utf-8")
    req_headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=body, headers=req_headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=10.0) as resp:
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            return resp.status, resp_headers, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        resp_headers = {k.lower(): v for k, v in exc.headers.items()} if exc.headers else {}
        return exc.code, resp_headers, json.loads(exc.read().decode("utf-8"))


def _human_answer(approval_url: str, choice: str, *, extra_headers: dict[str, str] | None = None) -> tuple[int, str]:
    """Simulate a real browser opening /connect?c=..., following the 303 + cookie, and clicking yes/no."""
    parts = urlsplit(approval_url)
    host = parts.hostname or "127.0.0.1"
    port = parts.port or 80
    path_with_query = parts.path + (f"?{parts.query}" if parts.query else "")

    conn = http.client.HTTPConnection(host, port, timeout=5)
    try:
        # 1. Redeem single-use link
        conn.request("GET", path_with_query, headers=extra_headers or {})
        r1 = conn.getresponse()
        r1.read()
        if r1.status != 303:
            return r1.status, ""
        set_cookie = r1.getheader("Set-Cookie") or ""
        seat_cookie = set_cookie.split(";", 1)[0]
        location = r1.getheader("Location") or "/connect"
        loc_path = urlsplit(location).path

        # 2. Load approval page with seat cookie
        hdrs = {"Cookie": seat_cookie, **(extra_headers or {})}
        conn.request("GET", loc_path, headers=hdrs)
        r2 = conn.getresponse()
        page_html = r2.read().decode("utf-8")
        assert r2.status == 200

        # 3. Submit yes or no
        form_bytes = urlencode({"choice": choice}).encode("utf-8")
        post_hdrs = {
            "Cookie": seat_cookie,
            "Content-Type": "application/x-www-form-urlencoded",
            "Content-Length": str(len(form_bytes)),
            **(extra_headers or {}),
        }
        conn.request("POST", loc_path, body=form_bytes, headers=post_hdrs)
        r3 = conn.getresponse()
        r3.read()
        return r3.status, page_html
    finally:
        conn.close()


def _start_server(server: ThreadingHTTPServer) -> threading.Thread:
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return thread


def test_classify_tool_and_parse_patterns():
    patterns = parse_patterns(["delete_*, send_*", "pay_*", "  "])
    assert patterns == ("delete_*", "send_*", "pay_*")
    assert classify_tool("delete_user", patterns, ("update_*",)) == "I"
    assert classify_tool("send_email", patterns, ("send_*",)) == "I"  # I wins over C
    assert classify_tool("update_profile", patterns, ("update_*",)) == "C"
    assert classify_tool("get_balance", patterns, ("update_*",)) == "R"


def test_passthrough_non_tool_and_read_rank_preserves_headers():
    upstream = _MockUpstreamServer()
    _start_server(upstream)
    proxy = create_proxy_server(
        ProxyConfig(
            upstream=upstream.url,
            port=0,
            step_up_patterns=("delete_*", "send_*", "pay_*"),
            demo_person="sam",
            quiet=True,
        )
    )
    _start_server(proxy)
    try:
        # 1. tools/list via /mcp
        status, resp_hdrs, body = _post_json(
            f"{proxy.base_url}/mcp",
            {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
            headers={"Authorization": "Bearer secret-tok", "Mcp-Session-Id": "sess-42"},
        )
        assert status == 200
        assert body["id"] == 1
        assert len(body["result"]["tools"]) == 4
        assert resp_hdrs.get("mcp-session-id") == "sess-42"

        # 2. R-rank tools/call via /
        status2, _, body2 = _post_json(
            f"{proxy.base_url}/",
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": "get_balance", "arguments": {"account": "main"}},
            },
            headers={"Authorization": "Bearer secret-tok"},
        )
        assert status2 == 200
        assert body2["result"]["content"][0]["text"] == "executed:get_balance"
        assert body2["result"]["echo_args"] == {"account": "main"}

        assert len(upstream.calls) == 2
        assert upstream.calls[0]["headers"]["authorization"] == "Bearer secret-tok"
        assert upstream.calls[0]["headers"]["mcp-session-id"] == "sess-42"
    finally:
        proxy.shutdown()
        proxy.server_close()
        upstream.shutdown()
        upstream.server_close()


def test_irreversible_tool_approved_end_to_end_with_notify_webhook():
    upstream = _MockUpstreamServer()
    webhook = _MockWebhookServer()
    _start_server(upstream)
    _start_server(webhook)

    proxy = create_proxy_server(
        ProxyConfig(
            upstream=upstream.url,
            port=0,
            step_up_patterns=("delete_*", "send_*", "pay_*"),
            timeout=10.0,
            notify_webhook=webhook.url,
            demo_person="sam",
            quiet=True,
        )
    )
    _start_server(proxy)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            mcp_future = pool.submit(
                _post_json,
                f"{proxy.base_url}/mcp",
                {
                    "jsonrpc": "2.0",
                    "id": 99,
                    "method": "tools/call",
                    "params": {
                        "name": "send_payment",
                        "arguments": {"to": "Acme Corp", "amount": 250},
                    },
                },
                {"Authorization": "Bearer agent-jwt"},
            )

            assert webhook.received.wait(timeout=5.0), "notify_webhook was not called"
            event = webhook.events[0]
            assert event["tool"] == "send_payment"
            assert event["arguments"] == {"to": "Acme Corp", "amount": 250}
            assert event["rev"] == "I"
            assert event["approval_url"].startswith(f"{proxy.base_url}/connect?c=tgv_")
            assert "send_payment" in event["summary"]

            # Upstream must NOT have been called yet before human taps Allow
            assert len(upstream.calls) == 0

            post_status, approval_html = _human_answer(event["approval_url"], "yes")
            assert post_status == 200
            assert "Run tool send_payment" in approval_html
            assert 'action="/connect"' in approval_html

            status, _, body = mcp_future.result(timeout=5.0)
            assert status == 200
            assert body["id"] == 99
            assert body["result"]["content"][0]["text"] == "executed:send_payment"
            assert body["result"]["echo_args"] == {"to": "Acme Corp", "amount": 250}

        assert len(upstream.calls) == 1
        assert upstream.calls[0]["headers"]["authorization"] == "Bearer agent-jwt"
    finally:
        proxy.shutdown()
        proxy.server_close()
        webhook.shutdown()
        webhook.server_close()
        upstream.shutdown()
        upstream.server_close()


def test_irreversible_tool_denied_never_calls_upstream():
    upstream = _MockUpstreamServer()
    webhook = _MockWebhookServer()
    _start_server(upstream)
    _start_server(webhook)

    proxy = create_proxy_server(
        ProxyConfig(
            upstream=upstream.url,
            port=0,
            step_up_patterns=("delete_*",),
            timeout=10.0,
            notify_webhook=webhook.url,
            demo_person="sam",
            quiet=True,
        )
    )
    _start_server(proxy)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            mcp_future = pool.submit(
                _post_json,
                f"{proxy.base_url}/mcp",
                {
                    "jsonrpc": "2.0",
                    "id": "req-deny",
                    "method": "tools/call",
                    "params": {"name": "delete_user", "arguments": {"user_id": "u_42"}},
                },
            )

            assert webhook.received.wait(timeout=5.0)
            approval_url = webhook.events[0]["approval_url"]
            post_status, _ = _human_answer(approval_url, "no")
            assert post_status == 200

            status, _, body = mcp_future.result(timeout=5.0)
            assert status == 200
            assert body["id"] == "req-deny"
            assert body["error"]["code"] == -32001
            assert body["error"]["data"]["tool"] == "delete_user"
            assert body["error"]["data"]["reason"] == "access_denied"

        # Fail-closed invariant: upstream must NEVER be called!
        assert len(upstream.calls) == 0
    finally:
        proxy.shutdown()
        proxy.server_close()
        webhook.shutdown()
        webhook.server_close()
        upstream.shutdown()
        upstream.server_close()


def test_irreversible_tool_timeout_never_calls_upstream_and_burns_link():
    upstream = _MockUpstreamServer()
    webhook = _MockWebhookServer()
    _start_server(upstream)
    _start_server(webhook)

    proxy = create_proxy_server(
        ProxyConfig(
            upstream=upstream.url,
            port=0,
            step_up_patterns=("pay_*",),
            timeout=0.35,
            notify_webhook=webhook.url,
            demo_person="sam",
            quiet=True,
        )
    )
    _start_server(proxy)
    try:
        status, _, body = _post_json(
            f"{proxy.base_url}/mcp",
            {
                "jsonrpc": "2.0",
                "id": "req-timeout",
                "method": "tools/call",
                "params": {"name": "pay_invoice", "arguments": {"id": "inv_9"}},
            },
        )
        assert status == 200
        assert body["id"] == "req-timeout"
        assert body["error"]["code"] == -32002
        assert body["error"]["data"]["tool"] == "pay_invoice"
        assert body["error"]["data"]["reason"] == "expired_token"
        assert len(upstream.calls) == 0

        # Late click after timeout must fail closed (410 Gone)
        if webhook.received.wait(timeout=2.0):
            late_status, _ = _human_answer(webhook.events[0]["approval_url"], "yes")
            assert late_status == 410
    finally:
        proxy.shutdown()
        proxy.server_close()
        webhook.shutdown()
        webhook.server_close()
        upstream.shutdown()
        upstream.server_close()


def test_changeable_tool_passthrough_and_approve_changeable_flag():
    upstream = _MockUpstreamServer()
    webhook = _MockWebhookServer()
    _start_server(upstream)
    _start_server(webhook)

    # Default: C-rank is forwarded without blocking
    proxy_default = create_proxy_server(
        ProxyConfig(
            upstream=upstream.url,
            port=0,
            step_up_patterns=("delete_*",),
            changeable_patterns=("update_*",),
            approve_changeable=False,
            demo_person="sam",
            quiet=True,
        )
    )
    _start_server(proxy_default)
    try:
        status, _, body = _post_json(
            f"{proxy_default.base_url}/mcp",
            {
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {"name": "update_note", "arguments": {"text": "draft"}},
            },
        )
        assert status == 200
        assert body["result"]["content"][0]["text"] == "executed:update_note"
        assert len(upstream.calls) == 1
    finally:
        proxy_default.shutdown()
        proxy_default.server_close()

    # With approve_changeable=True: C-rank requires 1-tap approval
    proxy_strict = create_proxy_server(
        ProxyConfig(
            upstream=upstream.url,
            port=0,
            step_up_patterns=("delete_*",),
            changeable_patterns=("update_*",),
            approve_changeable=True,
            timeout=10.0,
            notify_webhook=webhook.url,
            demo_person="sam",
            quiet=True,
        )
    )
    _start_server(proxy_strict)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            fut = pool.submit(
                _post_json,
                f"{proxy_strict.base_url}/mcp",
                {
                    "jsonrpc": "2.0",
                    "id": 11,
                    "method": "tools/call",
                    "params": {"name": "update_note", "arguments": {"text": "strict"}},
                },
            )
            assert webhook.received.wait(timeout=5.0)
            assert webhook.events[0]["rev"] == "C"
            st, _ = _human_answer(webhook.events[0]["approval_url"], "yes")
            assert st == 200
            status, _, body = fut.result(timeout=5.0)
            assert status == 200
            assert body["result"]["content"][0]["text"] == "executed:update_note"
            assert len(upstream.calls) == 2
    finally:
        proxy_strict.shutdown()
        proxy_strict.server_close()
        webhook.shutdown()
        webhook.server_close()
        upstream.shutdown()
        upstream.server_close()


def test_proxy_healthz_upstream_unreachable_and_body_limit():
    # Use a closed ephemeral port as unreachable upstream
    dead_upstream = _MockUpstreamServer()
    dead_url = dead_upstream.url
    dead_upstream.server_close()

    proxy = create_proxy_server(
        ProxyConfig(
            upstream=dead_url,
            port=0,
            step_up_patterns=("delete_*",),
            demo_person="sam",
            quiet=True,
            upstream_timeout=2.0,
        )
    )
    _start_server(proxy)
    try:
        with urllib.request.urlopen(f"{proxy.base_url}/healthz", timeout=5.0) as resp:
            assert resp.status == 200
            health = json.loads(resp.read().decode("utf-8"))
            assert health["ok"] is True
            assert health["mode"] == "mcp_proxy"

        # Unreachable upstream -> 502 with JSON-RPC -32603
        status, _, body = _post_json(
            f"{proxy.base_url}/mcp",
            {"jsonrpc": "2.0", "id": 7, "method": "tools/list"},
        )
        assert status == 502
        assert body["id"] == 7
        assert body["error"]["code"] == -32603

        # Oversized body (> MAX_BODY_BYTES) -> 413
        parts = urlsplit(proxy.base_url)
        conn = http.client.HTTPConnection(parts.hostname or "127.0.0.1", parts.port or 80, timeout=5)
        try:
            conn.request(
                "POST",
                "/mcp",
                body=b"",
                headers={
                    "Content-Type": "application/json",
                    "Content-Length": str(MAX_BODY_BYTES + 1),
                },
            )
            r = conn.getresponse()
            err_body = json.loads(r.read().decode("utf-8"))
            assert r.status == 413
            assert err_body["error"]["code"] == -32600
        finally:
            conn.close()

        # Invalid JSON -> 400 with JSON-RPC -32700
        req = urllib.request.Request(
            f"{proxy.base_url}/mcp",
            data=b"{not-json",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with pytest.raises(urllib.error.HTTPError) as exc_info:
            urllib.request.urlopen(req, timeout=5.0)
        assert exc_info.value.code == 400
        parse_err = json.loads(exc_info.value.read().decode("utf-8"))
        assert parse_err["error"]["code"] == -32700
    finally:
        proxy.shutdown()
        proxy.server_close()


def test_cli_demo_and_proxy_parsers():
    parser = cli._build_parser()

    demo_args = parser.parse_args(
        ["demo", "--host", "127.0.0.1", "--port", "0", "--lan", "--policy", "step_up", "--action", "Wire €500", "--no-browser"]
    )
    assert demo_args.command == "demo"
    assert demo_args.lan is True
    assert demo_args.policy == "step_up"
    assert demo_args.action == "Wire €500"
    assert demo_args.no_browser is True

    proxy_args = parser.parse_args(
        [
            "proxy",
            "--upstream",
            "http://127.0.0.1:9000/mcp",
            "--step-up",
            "delete_*,send_*",
            "--step-up",
            "pay_*",
            "--changeable",
            "update_*",
            "--approve-changeable",
            "--timeout",
            "120",
            "--policy",
            "compare_code",
            "--notify-webhook",
            "http://127.0.0.1:9999/hook",
            "--demo-person",
            "sam",
        ]
    )
    cfg = cli._proxy_config_from_args(proxy_args)
    assert cfg.upstream == "http://127.0.0.1:9000/mcp"
    assert cfg.step_up_patterns == ("delete_*", "send_*", "pay_*")
    assert cfg.changeable_patterns == ("update_*",)
    assert cfg.approve_changeable is True
    assert cfg.timeout == 120.0
    assert cfg.policy == "compare_code"
    assert cfg.notify_webhook == "http://127.0.0.1:9999/hook"
    assert cfg.demo_person == "sam"


def test_demo_end_to_end_approve_and_deny(capsys: pytest.CaptureFixture[str]):
    parser = cli._build_parser()

    # 1. Approve flow -> exit code 0
    seen_html: list[str] = []

    def approve_on_ready(start_data: dict[str, Any]) -> None:
        url = start_data["verification_uri_complete"]
        st, html = _human_answer(url, "yes")
        assert st == 200
        seen_html.append(html)

    args_ok = parser.parse_args(["demo", "--port", "0", "--action", "Send €250 to Acme Corp", "--no-browser"])
    rc_ok = cli.run_demo(args_ok, on_ready=approve_on_ready, interval_override=0.05)
    out_ok = capsys.readouterr().out
    assert rc_ok == 0
    assert "Approved! Token payload received:" in out_ok
    assert "tga_" in out_ok
    assert "█" in out_ok  # Live terminal QR code printed
    assert "Read account balance" in seen_html[0]
    assert "Send €250 to Acme Corp" in seen_html[0]

    # 2. Deny flow -> exit code 1
    def deny_on_ready(start_data: dict[str, Any]) -> None:
        st, _ = _human_answer(start_data["verification_uri_complete"], "no")
        assert st == 200

    args_no = parser.parse_args(["demo", "--port", "0", "--policy", "step_up", "--no-browser"])
    rc_no = cli.run_demo(args_no, on_ready=deny_on_ready, interval_override=0.05)
    out_no = capsys.readouterr().out
    assert rc_no == 1
    assert "Denied by human." in out_no
