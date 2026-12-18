"""Protocol spec, codegen sync, conformance suite, and HTTP sidecar tests."""

from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import pytest

from tapgrant import (
    ActionDescriptor,
    ActionMismatch,
    Approved,
    AskError,
    AskSpec,
    Denied,
    Expired,
    InvalidGrant,
    MemoryStore,
    Pending,
    Policy,
    SlowDown,
    SQLiteStore,
    _spec,
    core,
)
from tapgrant.cli import SidecarConfig, create_server

ROOT = Path(__file__).resolve().parent.parent
PROTOCOL_PATH = ROOT / "spec" / "protocol.json"
CONFORMANCE_PATH = ROOT / "spec" / "conformance.json"
CODEGEN_SCRIPT = ROOT / "scripts" / "codegen.py"

CONFORMANCE_DATA: dict[str, Any] = json.loads(CONFORMANCE_PATH.read_text(encoding="utf-8"))
PROTOCOL_DATA: dict[str, Any] = json.loads(PROTOCOL_PATH.read_text(encoding="utf-8"))


def _make_store(kind: str, tmp_path: Path):
    if kind == "memory":
        return MemoryStore(), None
    if kind == "sqlite":
        conn = sqlite3.connect(tmp_path / "conformance.db", check_same_thread=False)
        return SQLiteStore(conn), conn
    raise AssertionError(f"unknown store kind: {kind}")


def test_codegen_is_in_sync() -> None:
    """Generated Python and TypeScript specs must match spec/protocol.json."""
    proc = subprocess.run(
        [sys.executable, str(CODEGEN_SCRIPT), "--check"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"codegen --check failed:\n{proc.stdout}\n{proc.stderr}"


def test_protocol_spec_matches_runtime() -> None:
    assert _spec.PROTOCOL_VERSION == PROTOCOL_DATA["version"]
    assert core.USER_CODE_ALPHABET == PROTOCOL_DATA["user_code"]["alphabet"]
    for name, expected in PROTOCOL_DATA["policies"].items():
        pol = Policy.from_name(name)
        assert pol.link_mode == expected["link_mode"]
        assert pol.code_mode == expected["code_mode"]
        assert pol.bind_browser == expected["bind_browser"]
        assert pol.expires_in == expected["expires_in"]
        assert pol.interval == expected["interval"]
        assert pol.slower_interval_step == expected["slower_interval_step"]


def test_conformance_normalization_vectors() -> None:
    vectors = CONFORMANCE_DATA["normalization_vectors"]
    assert len(vectors) >= 1
    for vector in vectors:
        expected = vector["expected"]
        for raw in vector["inputs"]:
            assert core.normalize_user_code(raw) == expected


def test_conformance_action_vectors() -> None:
    """Action descriptor canonicalization must be byte-identical across languages."""
    from tapgrant.action import ActionDescriptor, action_digest

    vectors = CONFORMANCE_DATA["action_vectors"]
    assert len(vectors) >= 1
    for vector in vectors:
        descriptor = ActionDescriptor.from_dict(vector["descriptor"])
        assert descriptor.canonical() == vector["canonical"]
        assert action_digest(vector["canonical"]) == vector["digest"]
        assert descriptor.digest() == vector["digest"]
        # Round-trip through the canonical form must not change the digest.
        reparsed = ActionDescriptor.from_dict(json.loads(vector["canonical"]))
        assert reparsed.digest() == vector["digest"]


def test_conformance_receipt_vectors() -> None:
    """Receipt canonicalization must be byte-identical across languages."""
    from tapgrant.receipt import Receipt

    vectors = CONFORMANCE_DATA["receipt_vectors"]
    assert len(vectors) >= 1
    for vector in vectors:
        receipt = Receipt.from_dict(vector["receipt"])
        assert receipt.canonical() == vector["canonical"]
        assert receipt.digest() == vector["digest"]
        reparsed = Receipt.from_dict(json.loads(vector["canonical"]))
        assert reparsed.digest() == vector["digest"]


def test_conformance_preview_vectors() -> None:
    """Preview rendering must be byte-identical across languages."""
    from tapgrant.page import _escape
    from tapgrant.preview import ApprovalPreview, render_preview_html

    vectors = CONFORMANCE_DATA["preview_vectors"]
    assert len(vectors) >= 1
    for vector in vectors:
        preview = ApprovalPreview.from_dict(vector["preview"])
        assert render_preview_html(preview, _escape) == vector["expected_html"]


@pytest.mark.parametrize("store_kind", ["memory", "sqlite"])
@pytest.mark.parametrize(
    "scenario",
    CONFORMANCE_DATA["scenarios"],
    ids=[s["id"] for s in CONFORMANCE_DATA["scenarios"]],
)
def test_conformance_scenario(store_kind: str, scenario: dict[str, Any], tmp_path: Path) -> None:
    _run_scenario(store_kind, scenario, tmp_path)


@pytest.mark.parametrize("store_kind", ["memory", "sqlite"])
@pytest.mark.parametrize(
    "scenario",
    CONFORMANCE_DATA["action_scenarios"],
    ids=[s["id"] for s in CONFORMANCE_DATA["action_scenarios"]],
)
def test_conformance_action_scenario(store_kind: str, scenario: dict[str, Any], tmp_path: Path) -> None:
    _run_scenario(store_kind, scenario, tmp_path)


def _run_scenario(store_kind: str, scenario: dict[str, Any], tmp_path: Path) -> None:
    store, conn = _make_store(store_kind, tmp_path)
    policy = Policy.from_name(scenario["policy"])
    state: dict[str, Any] = {
        "device_code": "",
        "link_secret": "",
        "user_code": "",
        "seat": "",
        "session": None,
    }

    try:
        for idx, step in enumerate(scenario["steps"]):
            op = step["op"]
            args = step.get("args", {})
            expect = step.get("expect", {})
            ctx = f"{scenario['id']}[{store_kind}] step {idx} ({op})"

            if op == "start":
                raw_action = args.get("action")
                if expect.get("error"):
                    with pytest.raises(AskError):
                        core.start(
                            store,
                            policy,
                            client_id=args["client_id"],
                            scope=args["scope"],
                            resource=args["resource"],
                            verification_uri=args["verification_uri"],
                            now=args.get("now"),
                            ask=AskSpec.from_dict(args["ask"]),
                        )
                    continue
                device_code, link_secret, response = core.start(
                    store,
                    policy,
                    client_id=args["client_id"],
                    scope=args["scope"],
                    resource=args["resource"],
                    verification_uri=args["verification_uri"],
                    now=args.get("now"),
                    purpose=args.get("purpose", "connect"),
                    summary=args.get("summary"),
                    action=ActionDescriptor.from_dict(raw_action) if raw_action else None,
                    ask=AskSpec.from_dict(args["ask"]) if "ask" in args else None,
                )
                if "kind" in expect:
                    assert response.get("kind") == expect["kind"], ctx
                state["device_code"] = device_code
                state["link_secret"] = link_secret
                state["user_code"] = response.get("user_code", "")
                state["session"] = store.get_by_device_hash(core._hash(device_code))

                if "has_action_digest" in expect:
                    assert ("action_digest" in response) is expect["has_action_digest"], ctx

                if "has_device_code" in expect:
                    assert bool(device_code) is expect["has_device_code"], ctx
                if "has_link_secret" in expect:
                    assert bool(link_secret) is expect["has_link_secret"], ctx
                if "has_verification_uri_complete" in expect:
                    assert ("verification_uri_complete" in response) is expect["has_verification_uri_complete"], ctx
                if "has_user_code" in expect:
                    assert ("user_code" in response) is expect["has_user_code"], ctx
                if "expires_in" in expect:
                    assert response["expires_in"] == expect["expires_in"], ctx
                if "interval" in expect:
                    assert response["interval"] == expect["interval"], ctx
                if "purpose" in expect:
                    assert response["purpose"] == expect["purpose"], ctx

            elif op == "open_link":
                secret = args.get("link_secret", state["link_secret"])
                seat = core.open_link(store, policy, secret, now=args.get("now"))
                assert (seat is not None) is expect["ok"], ctx
                if seat is not None:
                    state["seat"] = seat

            elif op == "verify_seat":
                seat = args.get("seat", state["seat"])
                found = core.get_seated(store, seat, now=args.get("now"))
                assert (found is not None) is expect["ok"], ctx

            elif op == "lookup_user_code":
                raw_code = state["user_code"]
                variant = args.get("variant", "raw")
                if variant == "lower_space":
                    query_code = raw_code.lower().replace("-", " ")
                elif variant == "no_dash":
                    query_code = raw_code.replace("-", "")
                else:
                    query_code = args.get("user_code", raw_code)
                found = store.get_by_user_code(query_code)
                assert (found is not None) is expect["found"], ctx
                if found is not None:
                    assert found.device_hash == core._hash(state["device_code"]), ctx

            elif op == "approve":
                session = store.get_by_device_hash(core._hash(state["device_code"])) or state["session"]
                assert session is not None, ctx
                ok = core.approve(store, session, payload=args.get("payload"), now=args.get("now"))
                assert ok is expect["ok"], ctx

            elif op == "answer":
                session = store.get_by_device_hash(core._hash(state["device_code"])) or state["session"]
                assert session is not None, ctx
                if expect.get("error"):
                    with pytest.raises(AskError):
                        core.answer(store, session, args["answer"], now=args.get("now"))
                else:
                    ok = core.answer(store, session, args["answer"], now=args.get("now"))
                    assert ok is expect["ok"], ctx

            elif op == "deny":
                session = store.get_by_device_hash(core._hash(state["device_code"])) or state["session"]
                assert session is not None, ctx
                ok = core.deny(store, session, now=args.get("now"))
                assert ok is expect["ok"], ctx

            elif op == "consume":
                dc = args.get("device_code", state["device_code"])
                raw_action = args.get("action")
                res = core.consume(
                    store,
                    dc,
                    args["client_id"],
                    action=raw_action,
                    now=args.get("now"),
                )
                expected_kind = expect["result"]
                if expected_kind == "approved":
                    assert isinstance(res, Approved), f"{ctx}: got {res!r}"
                    if "payload" in expect:
                        assert res.payload == expect["payload"], ctx
                elif expected_kind == "action_mismatch":
                    assert isinstance(res, ActionMismatch), f"{ctx}: got {res!r}"
                elif expected_kind == "invalid_grant":
                    assert isinstance(res, InvalidGrant), f"{ctx}: got {res!r}"
                elif expected_kind == "expired":
                    assert isinstance(res, Expired), f"{ctx}: got {res!r}"
                elif expected_kind == "denied":
                    assert isinstance(res, Denied), f"{ctx}: got {res!r}"
                else:
                    raise AssertionError(f"unknown expected consume result: {expected_kind!r}")

            elif op == "poll":
                dc = args.get("device_code", state["device_code"])
                res = core.poll(store, dc, args["client_id"], now=args.get("now"))
                expected_kind = expect["result"]
                if expected_kind == "pending":
                    assert isinstance(res, Pending), f"{ctx}: got {res!r}"
                elif expected_kind == "slow_down":
                    assert isinstance(res, SlowDown), f"{ctx}: got {res!r}"
                    if "interval" in expect:
                        assert res.interval == expect["interval"], ctx
                elif expected_kind == "approved":
                    assert isinstance(res, Approved), f"{ctx}: got {res!r}"
                    if "payload" in expect:
                        assert res.payload == expect["payload"], ctx
                elif expected_kind == "denied":
                    assert isinstance(res, Denied), f"{ctx}: got {res!r}"
                elif expected_kind == "expired":
                    assert isinstance(res, Expired), f"{ctx}: got {res!r}"
                elif expected_kind == "invalid_grant":
                    assert isinstance(res, InvalidGrant), f"{ctx}: got {res!r}"
                else:
                    raise AssertionError(f"unknown expected poll result: {expected_kind!r}")

            elif op == "normalize_user_code":
                assert core.normalize_user_code(args["input"]) == expect["output"], ctx

            else:
                raise AssertionError(f"unknown conformance op: {op!r}")
    finally:
        if conn is not None:
            conn.close()


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


def _http_request(
    url: str,
    *,
    method: str = "GET",
    form: dict[str, str] | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    data = urllib.parse.urlencode(form).encode("utf-8") if form is not None else None
    req_headers = dict(headers or {})
    if data is not None:
        req_headers.setdefault("Content-Type", "application/x-www-form-urlencoded")
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    opener = urllib.request.build_opener(_NoRedirectHandler())
    try:
        with opener.open(req, timeout=5) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read()
    except urllib.error.HTTPError as err:
        return err.code, {k.lower(): v for k, v in err.headers.items()}, err.read()


def _start_sidecar(config: SidecarConfig):
    server = create_server(config)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread


@pytest.mark.parametrize("db_mode", ["memory", "sqlite"])
def test_sidecar_full_http_flow(db_mode: str, tmp_path: Path) -> None:
    db = ":memory:" if db_mode == "memory" else str(tmp_path / "sidecar.db")
    server, thread = _start_sidecar(SidecarConfig(host="127.0.0.1", port=0, db=db, quiet=True))
    try:
        base = server.base_url

        # 1. Health check
        status, headers, body = _http_request(f"{base}/healthz")
        assert status == 200
        assert headers["cache-control"] == "no-store"
        assert headers["x-content-type-options"] == "nosniff"
        assert json.loads(body) == {"ok": True, "version": _spec.PROTOCOL_VERSION}

        # 2. Start device flow
        status, headers, body = _http_request(
            f"{base}/device",
            method="POST",
            form={"client_id": "cli_sidecar", "scope": "read", "resource": "https://api.example/v1"},
        )
        assert status == 200
        assert headers["cache-control"] == "no-store"
        started = json.loads(body)
        device_code = started["device_code"]
        verify_url = started["verification_uri_complete"]
        assert started["user_code"].count("-") == 1
        assert verify_url.startswith(f"{base}/connect?c=")

        # 3. Poll while pending
        status, _, body = _http_request(
            f"{base}/token",
            method="POST",
            form={"device_code": device_code, "client_id": "cli_sidecar"},
        )
        assert status == 202
        assert json.loads(body)["error"] == "authorization_pending"

        # 4. Open single-use verification link -> 303 + seat cookie (non-Secure on HTTP localhost)
        status, headers, _ = _http_request(verify_url)
        assert status == 303
        assert headers["location"] == f"{base}/connect"
        set_cookie = headers["set-cookie"]
        assert "tapgrant_seat=" in set_cookie
        assert "HttpOnly" in set_cookie
        assert "; Secure" not in set_cookie
        seat_cookie = set_cookie.split(";", 1)[0]

        # Link replay fails with 410
        status_replay, _, _ = _http_request(verify_url)
        assert status_replay == 410

        # 5. GET /connect requires identity header -> 403 without, 200 with
        status_unauth, _, _ = _http_request(f"{base}/connect", headers={"Cookie": seat_cookie})
        assert status_unauth == 403

        status_page, headers_page, body_page = _http_request(
            f"{base}/connect",
            headers={"Cookie": seat_cookie, "X-Tapgrant-Person": "alice"},
        )
        assert status_page == 200
        assert headers_page["x-frame-options"] == "DENY"
        html = body_page.decode("utf-8")
        assert started["user_code"] in html
        assert 'action="/connect"' in html

        # 6. Approve via POST /connect
        status_approve, _, _ = _http_request(
            f"{base}/connect",
            method="POST",
            headers={"Cookie": seat_cookie, "X-Tapgrant-Person": "alice"},
            form={"choice": "yes"},
        )
        assert status_approve == 200

        # 7. Poll receives approved token once, then invalid_grant
        status_tok, _, body_tok = _http_request(
            f"{base}/token",
            method="POST",
            form={"device_code": device_code, "client_id": "cli_sidecar"},
        )
        assert status_tok == 200
        tok = json.loads(body_tok)
        assert tok["status"] == "approved"
        assert tok["approved"] is True
        assert tok["person_id"] == "alice"
        assert tok["scope"] == "read"
        assert tok["access_token"].startswith("tga_")

        status_again, _, body_again = _http_request(
            f"{base}/token",
            method="POST",
            form={"device_code": device_code, "client_id": "cli_sidecar"},
        )
        assert status_again == 400
        assert json.loads(body_again)["error"] == "invalid_grant"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_sidecar_approve_webhook_and_prefix() -> None:
    received: list[dict[str, Any]] = []

    class _WebhookHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            received.append(json.loads(raw))
            resp = json.dumps({"access_token": "hook_tok_999", "issuer": "mock"}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(resp)))
            self.end_headers()
            self.wfile.write(resp)

    hook_server = HTTPServer(("127.0.0.1", 0), _WebhookHandler)
    hook_thread = threading.Thread(target=hook_server.serve_forever, daemon=True)
    hook_thread.start()
    hook_url = f"http://127.0.0.1:{hook_server.server_address[1]}/mint"

    server, thread = _start_sidecar(
        SidecarConfig(
            host="127.0.0.1",
            port=0,
            prefix="/oauth",
            db=":memory:",
            policy="link_only",
            approve_webhook=hook_url,
            demo_person="demo_user",
            quiet=True,
        )
    )
    try:
        base = server.base_url
        status, _, body = _http_request(
            f"{base}/oauth/device",
            method="POST",
            form={"client_id": "cli_hook", "scope": "write", "resource": "https://api.example/v1"},
        )
        assert status == 200
        started = json.loads(body)
        assert "user_code" not in started

        status, headers, _ = _http_request(started["verification_uri_complete"])
        assert status == 303
        seat_cookie = headers["set-cookie"].split(";", 1)[0]

        status, _, _ = _http_request(
            f"{base}/oauth/connect",
            method="POST",
            headers={"Cookie": seat_cookie},
            form={"choice": "yes"},
        )
        assert status == 200
        assert len(received) == 1
        assert received[0]["client_id"] == "cli_hook"
        assert received[0]["scope"] == "write"

        status, _, body = _http_request(
            f"{base}/oauth/token",
            method="POST",
            form={"device_code": started["device_code"], "client_id": "cli_hook"},
        )
        assert status == 200
        tok = json.loads(body)
        assert tok["access_token"] == "hook_tok_999"
        assert tok["issuer"] == "mock"
        assert tok["person_id"] == "demo_user"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        hook_server.shutdown()
        hook_server.server_close()
        hook_thread.join(timeout=5)
