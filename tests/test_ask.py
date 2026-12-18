"""HTTP flow for the `ask` request kind."""

import json

from tapgrant import MemoryStore, Policy, TapGrant

ASK = {
    "question": "Where to deploy? <b>now</b>",
    "options": [{"id": "staging", "label": "Staging"}, {"id": "prod", "label": "Prod"}],
}


def _client(on_approved=None):
    return TapGrant(
        store=MemoryStore(),
        policy=Policy.compare_code(),
        verification_uri="https://example.test/oauth/connect",
        on_approved=on_approved or (lambda _s: {"access_token": "must-not-leak"}),
        get_person=lambda _h: ("person-1", {"name": "Alice"}),
    )


def _start(tg, ask):
    resp = tg.serve(
        "POST",
        "/oauth/device",
        {},
        {"Content-Type": "application/json"},
        json.dumps({"client_id": "c1", "scope": "ask", "resource": "https://api.test", "ask": ask}).encode(),
    )
    return resp


def _seat(tg, started):
    link = started["verification_uri_complete"].split("?c=", 1)[1]
    opened = tg.serve("GET", "/oauth/connect", {"c": [link]}, {})
    return {"Cookie": opened.headers["Set-Cookie"].split(";", 1)[0]}


def _token(tg, started):
    return tg.serve("POST", "/oauth/token", {}, {}, {"device_code": [started["device_code"]], "client_id": ["c1"]})


def test_ask_roundtrip_escapes_and_returns_answer_once():
    tg = _client()
    resp = _start(tg, ASK)
    assert resp.status == 200 and resp.body["kind"] == "ask"
    started = resp.body
    headers = _seat(tg, started)

    page = tg.serve("GET", "/oauth/connect", {}, headers)
    assert "&lt;b&gt;now&lt;/b&gt;" in page.body and "<b>now</b>" not in page.body
    assert 'name="selected"' in page.body

    done = tg.serve("POST", "/oauth/connect", {}, headers, {"choice": ["answer"], "selected": ["prod"]})
    assert done.status == 200

    first = _token(tg, started)
    assert first.status == 200
    assert first.body["state"] == "answered" and first.body["answer"] == {"selected": ["prod"]}
    assert "access_token" not in first.body and "person_id" not in first.body
    assert _token(tg, started).status == 400


def test_ask_rejects_bad_answer_and_mismatched_choice_leaving_session_waiting():
    tg = _client()
    started = _start(tg, ASK).body
    headers = _seat(tg, started)
    assert tg.serve("POST", "/oauth/connect", {}, headers, {"choice": ["answer"], "selected": ["nope"]}).status == 400
    assert tg.serve("POST", "/oauth/connect", {}, headers, {"choice": ["yes"]}).status == 400
    assert _token(tg, started).status == 202


def test_ask_free_text_limit_and_invalid_spec():
    tg = _client()
    started = _start(tg, {"question": "Subject?", "free_text": True}).body
    headers = _seat(tg, started)
    too_long = {"choice": ["answer"], "text": ["x" * 2001]}
    assert tg.serve("POST", "/oauth/connect", {}, headers, too_long).status == 400
    assert tg.serve("POST", "/oauth/connect", {}, headers, {"choice": ["answer"], "text": ["ok"]}).status == 200
    assert _token(tg, started).body["answer"] == {"text": "ok"}
    assert _start(tg, {"question": "Q", "options": [{"id": "a", "label": "A"}]}).status == 400


def test_plain_approval_rejects_answer_choice():
    tg = _client()
    started = tg.serve(
        "POST", "/oauth/device", {}, {}, {"client_id": ["c1"], "scope": ["read"], "resource": ["https://api.test"]}
    ).body
    headers = _seat(tg, started)
    assert tg.serve("POST", "/oauth/connect", {}, headers, {"choice": ["answer"]}).status == 400
