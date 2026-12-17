"""Unit tests for verifiable approval receipts (P0-03)."""

from __future__ import annotations

import pytest

from tapgrant import (
    ActionDescriptor,
    HmacSha256Provider,
    MemoryStore,
    Policy,
    Receipt,
    ReceiptError,
    approver_reference_for,
    core,
    issue_receipt,
    verify_receipt,
)

TEST_KEY = bytes(range(32))  # synthetic test key, never used elsewhere


def make_session(store, *, bound: bool = True):
    action = (
        ActionDescriptor(
            action_id="act_1",
            action_type="email",
            operation="send",
            client_id="cli_1",
            resource="https://example.com/api",
            agent_id="agent-007",
            created_at=1000,
        )
        if bound
        else None
    )
    device_code, _link_secret, _ = core.start(
        store,
        Policy.step_up(),
        client_id="cli_1",
        scope="send",
        resource="https://example.com/api",
        verification_uri="https://example.com/connect",
        now=1000,
        action=action,
    )
    return store.get_by_device_hash(core._hash(device_code))


class TestReceiptValidation:
    def test_missing_required(self):
        with pytest.raises(ReceiptError, match="missing required"):
            Receipt.from_dict({"decision": "approved"})

    def test_invalid_decision(self):
        with pytest.raises(ReceiptError, match="decision"):
            Receipt.from_dict(
                {
                    "receipt_id": "r",
                    "decision": "maybe",
                    "client_reference": "c",
                    "resource": "r",
                    "approval_timestamp": 1,
                }
            )

    def test_unsupported_version(self):
        r = issue_receipt(make_session(MemoryStore()), "approved", now=1015)
        with pytest.raises(ReceiptError, match="version"):
            Receipt.from_dict({**r.to_dict(), "version": 2})

    def test_signature_pairing(self):
        r = issue_receipt(make_session(MemoryStore()), "approved", now=1015)
        data = r.to_dict()
        data["signature"] = "ab" * 32
        with pytest.raises(ReceiptError, match="together"):
            Receipt.from_dict(data)

    def test_non_integer_timestamp(self):
        r = issue_receipt(make_session(MemoryStore()), "approved", now=1015)
        with pytest.raises(ReceiptError, match="integer"):
            Receipt.from_dict({**r.to_dict(), "approval_timestamp": 1.5})

    def test_short_hmac_key_rejected(self):
        with pytest.raises(ReceiptError, match="16 bytes"):
            HmacSha256Provider(b"short")


class TestIssuance:
    def test_all_decisions(self):
        for decision in ("approved", "denied", "cancelled"):
            receipt = issue_receipt(make_session(MemoryStore()), decision, now=1015)
            assert receipt.decision == decision
            assert receipt.verify()

    def test_bound_session_links_action(self):
        receipt = issue_receipt(make_session(MemoryStore()), "approved", now=1015)
        assert receipt.action_id == "act_1"
        assert receipt.action_digest is not None
        assert receipt.agent_reference == "agent-007"
        assert receipt.expiration_timestamp is not None

    def test_unbound_session_omits_action_fields(self):
        receipt = issue_receipt(make_session(MemoryStore(), bound=False), "denied", now=1015)
        assert receipt.action_id is None
        assert receipt.action_digest is None

    def test_no_raw_personal_data(self):
        receipt = issue_receipt(
            make_session(MemoryStore()),
            "approved",
            approver_reference=approver_reference_for("person_1"),
            now=1015,
        )
        blob = receipt.canonical()
        assert "person_1" not in blob
        assert receipt.approver_reference is not None
        assert receipt.approver_reference.startswith("sha256:")

    def test_approver_reference_is_opaque_and_stable(self):
        ref = approver_reference_for("person_1")
        assert ref == approver_reference_for("person_1")
        assert ref != approver_reference_for("person_2")
        assert "person_1" not in ref


class TestSigning:
    def test_sign_verify_roundtrip(self):
        provider = HmacSha256Provider(TEST_KEY)
        receipt = issue_receipt(make_session(MemoryStore()), "approved", now=1015)
        signed = receipt.sign(provider)
        assert signed.signature_algorithm == "HS256"
        assert signed.verify(provider)
        assert verify_receipt(signed.to_dict(), provider)

    def test_tampered_receipt_fails_verification(self):
        provider = HmacSha256Provider(TEST_KEY)
        signed = issue_receipt(make_session(MemoryStore()), "approved", now=1015).sign(provider)
        tampered = Receipt.from_dict({**signed.to_dict(), "resource": "https://evil.example"})
        assert not tampered.verify(provider)

    def test_wrong_key_fails(self):
        signer = HmacSha256Provider(TEST_KEY)
        other = HmacSha256Provider(bytes(reversed(range(32))))
        signed = issue_receipt(make_session(MemoryStore()), "approved", now=1015).sign(signer)
        assert not signed.verify(other)

    def test_unsigned_receipt_rejects_provider_and_signed_requires_one(self):
        provider = HmacSha256Provider(TEST_KEY)
        unsigned = issue_receipt(make_session(MemoryStore()), "approved", now=1015)
        assert unsigned.verify()
        assert not unsigned.verify(provider)
        signed = unsigned.sign(provider)
        assert not signed.verify()  # signed receipt without provider does not verify

    def test_signature_excluded_from_canonical_form(self):
        provider = HmacSha256Provider(TEST_KEY)
        receipt = issue_receipt(make_session(MemoryStore()), "approved", now=1015)
        signed = receipt.sign(provider)
        assert signed.canonical() == receipt.canonical()

    def test_malformed_dict_does_not_verify(self):
        assert not verify_receipt({"decision": "nonsense"})
        assert not verify_receipt("not a dict")  # type: ignore[arg-type]
