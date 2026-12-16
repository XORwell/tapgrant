"""Core tests for tapgrant."""

import pytest

from tapgrant import Effect, MemoryStore, Policy, core, guide, page


@pytest.fixture
def store():
    return MemoryStore()


@pytest.fixture
def policy():
    return Policy.single_use_link()


def test_start_creates_session(store, policy):
    device_code, link_secret, response = core.start(
        store, policy, client_id="cli_1", scope="read", resource="https://example.com/api", verification_uri="https://example.com/connect"
    )
    assert device_code.startswith("tgd_")
    assert link_secret.startswith("tgv_")
    assert response["user_code"].count("-") == 1
    assert response["verification_uri_complete"].startswith("https://example.com/connect?c=tgv_")
    assert response["expires_in"] == 600
    assert response["interval"] == 5


def test_start_link_only_omits_user_code(store):
    policy = Policy.link_only()
    _device_code, link_secret, response = core.start(
        store, policy, client_id="cli_1", scope="read", resource="https://example.com/api", verification_uri="https://example.com/connect"
    )
    assert "user_code" not in response
    assert link_secret.startswith("tgv_")


def test_start_type_in_returns_user_code(store):
    policy = Policy.type_in_code()
    _device_code, _, response = core.start(
        store, policy, client_id="cli_1", scope="read", resource="https://example.com/api", verification_uri="https://example.com/connect"
    )
    assert "user_code" in response
    assert response["user_code"].count("-") == 1


def test_poll_returns_pending(store, policy):
    device_code, _, _ = core.start(store, policy, client_id="cli_1", scope="read", resource="https://example.com/api", verification_uri="https://example.com/connect")
    result = core.poll(store, device_code, "cli_1")
    assert isinstance(result, core.Pending)


def test_poll_returns_slow_down(store, policy):
    device_code, _, _ = core.start(store, policy, client_id="cli_1", scope="read", resource="https://example.com/api", verification_uri="https://example.com/connect")
    core.poll(store, device_code, "cli_1", now=0)
    result = core.poll(store, device_code, "cli_1", now=2)
    assert isinstance(result, core.SlowDown)
    assert result.interval == 10


def test_open_link_returns_seat(store, policy):
    _device_code, link_secret, _ = core.start(store, policy, client_id="cli_1", scope="read", resource="https://example.com/api", verification_uri="https://example.com/connect", now=0)
    seat = core.open_link(store, policy, link_secret, now=10)
    assert seat is not None
    assert seat.startswith("tgs_")


def test_open_link_single_use(store, policy):
    _device_code, link_secret, _ = core.start(store, policy, client_id="cli_1", scope="read", resource="https://example.com/api", verification_uri="https://example.com/connect", now=0)
    seat1 = core.open_link(store, policy, link_secret, now=10)
    assert seat1 is not None
    seat2 = core.open_link(store, policy, link_secret, now=20)
    assert seat2 is None


def test_approve_allows_poll(store, policy):
    device_code, _, _ = core.start(store, policy, client_id="cli_1", scope="read", resource="https://example.com/api", verification_uri="https://example.com/connect", now=0)
    _, _link_secret, _ = core.start(store, policy, client_id="cli_1", scope="read", resource="https://example.com/api", verification_uri="https://example.com/connect", now=0)
    # Wir brauchen die Session; hole sie über device_code
    session = store.get_by_device_hash(core._hash(device_code))
    core.approve(store, session, payload={"foo": "bar"}, now=10)
    result = core.poll(store, device_code, "cli_1", now=20)
    assert isinstance(result, core.Approved)
    assert result.payload["foo"] == "bar"


def test_deny(store, policy):
    device_code, _, _ = core.start(store, policy, client_id="cli_1", scope="read", resource="https://example.com/api", verification_uri="https://example.com/connect", now=0)
    session = store.get_by_device_hash(core._hash(device_code))
    core.deny(store, session, now=10)
    result = core.poll(store, device_code, "cli_1", now=20)
    assert isinstance(result, core.Denied)


def test_expired(store, policy):
    device_code, _, _ = core.start(store, policy, client_id="cli_1", scope="read", resource="https://example.com/api", verification_uri="https://example.com/connect", now=0)
    result = core.poll(store, device_code, "cli_1", now=700)
    assert isinstance(result, core.Expired)
    # Second poll after deletion is invalid_grant
    assert isinstance(core.poll(store, device_code, "cli_1", now=705), core.InvalidGrant)


def test_wrong_client_id(store, policy):
    device_code, _, _ = core.start(store, policy, client_id="cli_1", scope="read", resource="https://example.com/api", verification_uri="https://example.com/connect", now=0)
    result = core.poll(store, device_code, "cli_2", now=10)
    assert isinstance(result, core.InvalidGrant)
    # Original client's session is still intact
    assert isinstance(core.poll(store, device_code, "cli_1", now=10), core.Pending)


def test_unknown_device_code(store, policy):
    assert isinstance(core.poll(store, "tgd_nonexistent", "cli_1", now=10), core.InvalidGrant)


def test_custom_prefixes(store):
    policy = Policy(
        link_mode="single_use",
        code_mode="compare_only",
        device_code_prefix="tpd_",
        link_secret_prefix="tpv_",
        seat_prefix="tpv_",
    )
    device_code, link_secret, response = core.start(
        store, policy, client_id="cli_1", scope="read", resource="https://example.com/api", verification_uri="https://example.com/connect", now=0
    )
    assert device_code.startswith("tpd_")
    assert link_secret.startswith("tpv_")
    assert response["verification_uri_complete"].startswith("https://example.com/connect?c=tpv_")
    seat = core.open_link(store, policy, link_secret, now=10)
    assert seat is not None and seat.startswith("tpv_")


def test_start_stores_effects_and_purpose(store):
    effects = [
        Effect(id="read", title="Read openings", rev="R"),
        Effect(id="sent", title="Mark as sent", description="Cannot be undone", rev="I"),
    ]
    device_code, _, response = core.start(
        store,
        Policy.compare_code(),
        client_id="cli_1",
        scope="read sent",
        resource="https://example.com/api",
        verification_uri="https://example.com/connect",
        effects=effects,
        purpose="connect",
        summary="Muse wants access",
    )
    assert response["purpose"] == "connect"
    session = store.get_by_device_hash(core._hash(device_code))
    assert session.purpose == "connect"
    assert session.summary == "Muse wants access"
    assert [e.id for e in session.effects] == ["read", "sent"]
    assert session.effects[1].rev == "I"


def test_policy_step_up_is_short_lived_link_only():
    policy = Policy.step_up()
    assert policy.code_mode == "none"
    assert policy.link_mode == "single_use"
    assert policy.expires_in == 300


def test_step_up_page_highlights_irreversible_effect(store):
    effects = [Effect(id="sent", title="Note this application as sent", rev="I")]
    device_code, _, response = core.start(
        store,
        Policy.step_up(),
        client_id="cli_1",
        scope="sent",
        resource="https://example.com/api",
        verification_uri="https://example.com/connect",
        effects=effects,
        purpose="step_up",
        summary="Mark the draft to Acme as sent?",
    )
    assert "user_code" not in response
    assert response["purpose"] == "step_up"
    assert response["expires_in"] == 300
    session = store.get_by_device_hash(core._hash(device_code))
    html = page.default_page(session, "p1", {"name": "Sam"}, code_mode="none")
    assert "Diese Aktion erlauben" in html
    assert "Note this application as sent" in html
    assert "irreversible" in html
    assert "Irreversible" in html


def test_guide_mentions_step_up_and_ranks():
    text = guide.llms_txt_section("MyApp", "https://example.com", purpose="step_up", code_mode="none")
    assert "step-up" in text.lower()
    assert "purpose=step_up" in text
    assert "rank I" in text
    hinted = guide.hint("https://example.com", purpose="step_up")
    assert hinted["purpose"] == "step_up"
    assert hinted["show_the_person"] == ["verification_uri_complete"]
    assert any("step-up" in line.lower() or "Irreversible" in line or "irreversible" in line for line in hinted["ranks"])
