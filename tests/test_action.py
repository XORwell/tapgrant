"""Unit tests for exact action binding (P0-01)."""

from __future__ import annotations

import pytest

from tapgrant import (
    ActionBindingError,
    ActionDescriptor,
    ActionMismatch,
    Approved,
    Expired,
    InvalidGrant,
    MemoryStore,
    Policy,
    core,
    payload_sha256,
    verify_action,
)

VERIFICATION_URI = "https://example.com/connect"


def make_action(**overrides) -> ActionDescriptor:
    base = {
        "action_id": "act_1",
        "action_type": "email",
        "operation": "send",
        "client_id": "cli_1",
        "resource": "https://example.com/api",
        "target": "user@example.com",
        "parameters": {"subject": "Hello", "amount_minor": 5000, "currency": "EUR"},
        "effects": ["send"],
        "created_at": 1000,
        "expires_at": 5000,
    }
    base.update(overrides)
    return ActionDescriptor(**base)


def start_bound(store, **overrides):
    return core.start(
        store,
        Policy.step_up(),
        client_id="cli_1",
        scope="send",
        resource="https://example.com/api",
        verification_uri=VERIFICATION_URI,
        now=1000,
        action=make_action(**overrides),
    )


class TestDescriptorValidation:
    def test_missing_required_field(self):
        with pytest.raises(ActionBindingError, match="missing required"):
            ActionDescriptor.from_dict({"action_id": "x"})

    def test_unsupported_version(self):
        with pytest.raises(ActionBindingError, match="version"):
            ActionDescriptor.from_dict({**make_action().to_dict(), "version": 99})

    def test_unknown_field_rejected(self):
        with pytest.raises(ActionBindingError, match="unknown descriptor fields"):
            ActionDescriptor.from_dict({**make_action().to_dict(), "surprise": 1})

    def test_float_rejected(self):
        with pytest.raises(ActionBindingError, match="floats"):
            make_action(parameters={"amount": 4.99}).canonical()

    def test_bool_not_int_for_timestamps(self):
        with pytest.raises(ActionBindingError, match="created_at"):
            ActionDescriptor.from_dict({**make_action().to_dict(), "created_at": True})

    def test_lone_surrogate_rejected(self):
        with pytest.raises(ActionBindingError, match="surrogate"):
            make_action(parameters={"bad": "\ud800"}).canonical()

    def test_non_string_key_rejected(self):
        with pytest.raises(ActionBindingError, match="keys must be strings"):
            make_action(parameters={1: "x"}).canonical()  # type: ignore[dict-item]

    def test_parameters_must_be_object(self):
        with pytest.raises(ActionBindingError, match="parameters"):
            ActionDescriptor.from_dict({**make_action().to_dict(), "parameters": [1, 2]})

    def test_effects_must_be_strings(self):
        with pytest.raises(ActionBindingError, match="effects"):
            ActionDescriptor.from_dict({**make_action().to_dict(), "effects": [1]})


class TestCanonicalization:
    def test_key_order_and_whitespace(self):
        a = make_action(parameters={"b": 1, "a": 2})
        b = make_action(parameters={"a": 2, "b": 1})
        assert a.canonical() == b.canonical()
        assert a.digest() == b.digest()

    def test_field_mutation_changes_digest(self):
        original = make_action()
        for mutation in (
            {"target": "other@example.com"},
            {"operation": "delete"},
            {"parameters": {"subject": "Bye", "amount_minor": 5000, "currency": "EUR"}},
            {"payload_digest": payload_sha256(b"different")},
            {"resource": "https://example.com/other"},
        ):
            assert make_action(**mutation).digest() != original.digest(), mutation

    def test_payload_digest_helper(self):
        assert payload_sha256(b"") == "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

    def test_is_expired(self):
        assert not make_action().is_expired(4999)
        assert make_action().is_expired(5000)
        assert not make_action(expires_at=None).is_expired(999999999)


class TestStartBinding:
    def test_client_id_mismatch_rejected(self):
        store = MemoryStore()
        with pytest.raises(ValueError, match="client_id"):
            start_bound(store, client_id="cli_other")

    def test_resource_mismatch_rejected(self):
        store = MemoryStore()
        with pytest.raises(ValueError, match="resource"):
            start_bound(store, resource="https://example.com/other")

    def test_expired_descriptor_rejected(self):
        store = MemoryStore()
        with pytest.raises(ValueError, match="expired"):
            start_bound(store, expires_at=999)

    def test_response_includes_digest_and_session_stores_descriptor(self):
        store = MemoryStore()
        action = make_action()
        device_code, _, response = start_bound(store)
        assert response["action_digest"] == action.digest()
        session = store.get_by_device_hash(core._hash(device_code))
        assert session is not None
        assert session.meta["action_digest"] == action.digest()
        assert session.meta["action"]["action_id"] == "act_1"


class TestVerifyAndConsume:
    def _approved_session(self, store, now=1000):
        device_code, link_secret, _ = start_bound(store)
        seat = core.open_link(store, Policy.step_up(), link_secret, now=now + 10)
        assert seat is not None
        session = core.get_seated(store, seat, now=now + 10)
        assert session is not None
        assert core.approve(store, session, payload={"ticket": "t"}, now=now + 20)
        return device_code

    def test_verify_action_true_for_bound_action(self):
        store = MemoryStore()
        device_code, _, _ = start_bound(store)
        session = store.get_by_device_hash(core._hash(device_code))
        assert session is not None
        assert verify_action(session, make_action(), now=1500)
        assert not verify_action(session, make_action(target="x@y.z"), now=1500)

    def test_verify_action_false_for_unbound_session(self):
        store = MemoryStore()
        device_code, _, _ = core.start(
            store,
            Policy.step_up(),
            client_id="cli_1",
            scope="send",
            resource="https://example.com/api",
            verification_uri=VERIFICATION_URI,
            now=1000,
        )
        session = store.get_by_device_hash(core._hash(device_code))
        assert session is not None
        assert not verify_action(session, make_action(), now=1500)

    def test_consume_happy_path(self):
        store = MemoryStore()
        device_code = self._approved_session(store)
        res = core.consume(store, device_code, "cli_1", action=make_action(), now=1030)
        assert isinstance(res, Approved)
        assert res.payload == {"ticket": "t"}
        # Single use: second consumption fails.
        again = core.consume(store, device_code, "cli_1", action=make_action(), now=1031)
        assert isinstance(again, InvalidGrant)

    def test_consume_accepts_dict_action(self):
        store = MemoryStore()
        device_code = self._approved_session(store)
        res = core.consume(store, device_code, "cli_1", action=make_action().to_dict(), now=1030)
        assert isinstance(res, Approved)

    def test_consume_tampered_action_fails_closed(self):
        store = MemoryStore()
        device_code = self._approved_session(store)
        res = core.consume(
            store, device_code, "cli_1", action=make_action(target="attacker@evil.example"), now=1030
        )
        assert isinstance(res, ActionMismatch)
        assert res.actual_digest is not None
        assert res.expected_digest == make_action().digest()
        # Grant burned by the failed consumption.
        assert isinstance(core.poll(store, device_code, "cli_1", now=1031), InvalidGrant)

    def test_consume_missing_action_fails_closed(self):
        store = MemoryStore()
        device_code = self._approved_session(store)
        res = core.consume(store, device_code, "cli_1", now=1030)
        assert isinstance(res, ActionMismatch)
        assert res.actual_digest is None

    def test_consume_expired_descriptor(self):
        store = MemoryStore()
        device_code = self._approved_session(store)
        res = core.consume(store, device_code, "cli_1", action=make_action(), now=6000)
        # Session itself expired first (until = 1000 + 300).
        assert isinstance(res, Expired)

    def test_consume_denied_session(self):
        store = MemoryStore()
        device_code, link_secret, _ = start_bound(store)
        seat = core.open_link(store, Policy.step_up(), link_secret, now=1010)
        assert seat is not None
        session = core.get_seated(store, seat, now=1010)
        assert session is not None
        assert core.deny(store, session, now=1015)
        res = core.consume(store, device_code, "cli_1", action=make_action(), now=1020)
        assert type(res).__name__ == "Denied"

    def test_concurrent_consumption_single_winner(self):
        import threading

        store = MemoryStore()
        device_code = self._approved_session(store)
        results = []
        barrier = threading.Barrier(8)

        def worker():
            barrier.wait()
            results.append(core.consume(store, device_code, "cli_1", action=make_action(), now=1030))

        threads = [threading.Thread(target=worker) for _ in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        winners = [r for r in results if isinstance(r, Approved)]
        assert len(winners) == 1
        assert all(isinstance(r, InvalidGrant) for r in results if not isinstance(r, Approved))
