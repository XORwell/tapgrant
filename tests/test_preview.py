"""Unit tests for structured approval previews (P0-02)."""

from __future__ import annotations

import pytest

from tapgrant import (
    ActionDescriptor,
    ApprovalPreview,
    Attachment,
    FieldChange,
    MemoryStore,
    Policy,
    PreviewError,
    core,
    format_amount,
)
from tapgrant.page import _escape, default_page
from tapgrant.preview import REDACTED, render_preview_html

XSS = '<script>alert("x")</script>'


def make_preview(**overrides) -> ApprovalPreview:
    base = {
        'title': "E-Mail senden",
        'target': "user@example.com",
        'amount_minor': 5000,
        'currency': "EUR",
        'external_disclosure': True,
        'consequences': ["Wird gesendet"],
        'changes': [FieldChange(field="status", change="modified", before="draft", after="sent")],
        'attachments': [Attachment(name="cv.pdf", content_type="application/pdf", size_bytes=1024)],
        'declared': {"agent_note": "alles ok"},
    }
    base.update(overrides)
    return ApprovalPreview(**base)


class TestValidation:
    def test_title_required(self):
        with pytest.raises(PreviewError, match="title"):
            ApprovalPreview.from_dict({"version": 1})

    def test_version_rejected(self):
        with pytest.raises(PreviewError, match="version"):
            ApprovalPreview.from_dict({**make_preview().to_dict(), "version": 9})

    def test_amount_currency_pairing(self):
        with pytest.raises(PreviewError, match="together"):
            ApprovalPreview.from_dict({"title": "x", "amount_minor": 100})

    def test_currency_format(self):
        with pytest.raises(PreviewError, match="ISO 4217"):
            ApprovalPreview.from_dict({"title": "x", "amount_minor": 100, "currency": "EURO"})

    def test_amount_rejects_float(self):
        with pytest.raises(PreviewError, match="integer"):
            ApprovalPreview.from_dict({"title": "x", "amount_minor": 4.99, "currency": "EUR"})

    def test_invalid_change_kind(self):
        with pytest.raises(PreviewError, match="change kind"):
            ApprovalPreview.from_dict({"title": "x", "changes": [{"field": "a", "change": "tweaked"}]})

    def test_format_amount_no_floats(self):
        assert format_amount(5000, "EUR") == "50,00 EUR"
        assert format_amount(5, "EUR") == "0,05 EUR"
        assert format_amount(-1234, "USD") == "-12,34 USD"
        assert format_amount(0, "EUR") == "0,00 EUR"


class TestCappingAndTruncation:
    def test_changes_capped_with_omission_count(self):
        preview = ApprovalPreview(
            title="x",
            changes=[FieldChange(field=f"f{i}", change="added", after="v") for i in range(60)],
        ).capped()
        assert len(preview.changes) == 50
        assert preview.truncated["changes"] == 10
        html = render_preview_html(preview, _escape)
        assert "+10 weitere" in html

    def test_declared_capped_deterministically(self):
        preview = ApprovalPreview(title="x", declared={f"k{i:02d}": "v" for i in range(30)}).capped()
        assert len(preview.declared) == 20
        assert preview.truncated["declared"] == 10
        assert list(preview.declared) == sorted(preview.declared)

    def test_existing_truncation_counts_accumulate(self):
        preview = ApprovalPreview.from_dict(
            {
                "title": "x",
                "truncated": {"changes": 5},
                "changes": [{"field": f"f{i}", "change": "added", "after": "v"} for i in range(55)],
            }
        )
        assert preview.truncated["changes"] == 10  # 5 pre-existing + 5 newly omitted


class TestRedaction:
    def test_redact_target_and_declared(self):
        preview = make_preview().redact(["target", "declared:agent_note"])
        assert preview.target == REDACTED
        assert preview.declared["agent_note"] == REDACTED
        html = render_preview_html(preview, _escape)
        assert "user@example.com" not in html
        assert "alles ok" not in html

    def test_redact_amount(self):
        preview = make_preview().redact(["amount"])
        assert preview.amount_minor is None
        assert preview.currency is None
        assert "50,00" not in render_preview_html(preview, _escape)

    def test_redaction_is_server_side_copy(self):
        original = make_preview()
        original.redact(["target"])
        assert original.target == "user@example.com"


class TestBindingConsistency:
    def _action(self) -> ActionDescriptor:
        return ActionDescriptor(
            action_id="a1",
            action_type="email",
            operation="send",
            client_id="cli_1",
            resource="https://example.com/api",
            created_at=1000,
        )

    def test_preview_digest_autofilled_from_action(self):
        store = MemoryStore()
        action = self._action()
        preview = make_preview()
        core.start(
            store,
            Policy.step_up(),
            client_id="cli_1",
            scope="send",
            resource="https://example.com/api",
            verification_uri="https://example.com/connect",
            now=1000,
            action=action,
            preview=preview,
        )
        assert preview.action_digest == action.digest()

    def test_mismatched_digest_rejected(self):
        store = MemoryStore()
        preview = make_preview(action_digest="0" * 64)
        with pytest.raises(PreviewError, match="does not match"):
            core.start(
                store,
                Policy.step_up(),
                client_id="cli_1",
                scope="send",
                resource="https://example.com/api",
                verification_uri="https://example.com/connect",
                now=1000,
                action=self._action(),
                preview=preview,
            )

    def test_digest_without_bound_action_rejected(self):
        store = MemoryStore()
        preview = make_preview(action_digest="0" * 64)
        with pytest.raises(PreviewError, match="binds no action"):
            core.start(
                store,
                Policy.step_up(),
                client_id="cli_1",
                scope="send",
                resource="https://example.com/api",
                verification_uri="https://example.com/connect",
                now=1000,
                preview=preview,
            )


class TestRenderingSafety:
    def test_xss_escaped_everywhere(self):
        preview = make_preview(
            title=XSS,
            target=XSS,
            consequences=[XSS],
            changes=[FieldChange(field=XSS, change="added", after=XSS)],
            attachments=[Attachment(name=XSS, content_type=XSS)],
            declared={XSS: XSS},
        )
        html = render_preview_html(preview, _escape)
        assert "<script>" not in html
        assert "&lt;script&gt;" in html

    def test_verified_declared_distinction(self):
        html = render_preview_html(make_preview(), _escape)
        assert '<div class="verified">' in html
        assert "Angaben des Agenten (nicht geprüft)" in html

    def test_page_integration(self):
        store = MemoryStore()
        device_code, _, _ = core.start(
            store,
            Policy.step_up(),
            client_id="cli_1",
            scope="send",
            resource="https://example.com/api",
            verification_uri="https://example.com/connect",
            now=1000,
            preview=make_preview(),
        )
        session = store.get_by_device_hash(core._hash(device_code))
        assert session is not None
        page = default_page(session, "p1", {"name": "Sam"}, code_mode="none")
        assert 'class="preview"' in page
        assert "E-Mail senden" in page

    def test_page_without_preview_unchanged(self):
        store = MemoryStore()
        device_code, _, _ = core.start(
            store,
            Policy.step_up(),
            client_id="cli_1",
            scope="send",
            resource="https://example.com/api",
            verification_uri="https://example.com/connect",
            now=1000,
        )
        session = store.get_by_device_hash(core._hash(device_code))
        assert session is not None
        page = default_page(session, "p1", {"name": "Sam"}, code_mode="none")
        assert 'class="preview"' not in page

    def test_malformed_stored_preview_renders_plain_page(self):
        store = MemoryStore()
        device_code, _, _ = core.start(
            store,
            Policy.step_up(),
            client_id="cli_1",
            scope="send",
            resource="https://example.com/api",
            verification_uri="https://example.com/connect",
            now=1000,
        )
        session = store.get_by_device_hash(core._hash(device_code))
        assert session is not None
        session.meta["preview"] = {"version": 99, "garbage": True}
        page = default_page(session, "p1", {"name": "Sam"}, code_mode="none")
        assert 'class="preview"' not in page  # fail safe, not broken
