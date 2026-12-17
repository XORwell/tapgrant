"""Structured approval previews (P0-02).

A preview tells the human *exactly* what they approve. It strictly separates
**verified** fields (computed by the application: target, amounts, diffs,
attachments, consequences) from **declared** fields (free text supplied by
the agent, always rendered as unverified). All values are plain strings /
integers; rendering escapes everything and never emits executable HTML.

Consistency with the bound action (P0-01): when a session binds an action
descriptor, ``preview.action_digest`` must equal the descriptor digest —
``core.start`` enforces this and auto-fills the digest when omitted.

Sections are size-capped; overflow is dropped with an explicit omission
count rendered as a truncation note. Money uses integer minor units plus an
ISO 4217 currency code — no floats anywhere.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from .action import digests_match

PREVIEW_VERSION = 1

MAX_STRING = 500
MAX_CHANGES = 50
MAX_ATTACHMENTS = 20
MAX_CONSEQUENCES = 20
MAX_DECLARED = 20

CHANGE_KINDS = ("added", "modified", "removed")
REDACTED = "••• (redacted)"


class PreviewError(ValueError):
    """Raised when a preview is malformed or inconsistent with its action."""


def _cap_str(value: Any, max_len: int = MAX_STRING) -> str:
    text = str(value)
    return text if len(text) <= max_len else text[:max_len]


def _opt_int(value: Any, name: str) -> int | None:
    if value is None:
        return None
    if not isinstance(value, int) or isinstance(value, bool):
        raise PreviewError(f"{name} must be an integer or null")
    return value


@dataclass
class FieldChange:
    """One added/modified/removed field in a before/after comparison."""

    field: str
    change: str  # "added" | "modified" | "removed"
    before: str | None = None
    after: str | None = None

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {"field": self.field, "change": self.change}
        if self.before is not None:
            data["before"] = self.before
        if self.after is not None:
            data["after"] = self.after
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> FieldChange:
        change = data.get("change")
        if change not in CHANGE_KINDS:
            raise PreviewError(f"invalid change kind: {change!r}")
        return cls(
            field=_cap_str(data.get("field", ""), 200),
            change=change,
            before=_cap_str(data["before"]) if data.get("before") is not None else None,
            after=_cap_str(data["after"]) if data.get("after") is not None else None,
        )


@dataclass
class Attachment:
    """Document/attachment metadata (never the content itself)."""

    name: str
    content_type: str = ""
    size_bytes: int | None = None

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {"name": self.name, "content_type": self.content_type}
        if self.size_bytes is not None:
            data["size_bytes"] = self.size_bytes
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Attachment:
        return cls(
            name=_cap_str(data.get("name", ""), 200),
            content_type=_cap_str(data.get("content_type", ""), 100),
            size_bytes=_opt_int(data.get("size_bytes"), "size_bytes"),
        )


@dataclass
class ApprovalPreview:
    """Structured preview of the bound action shown on the approval page."""

    title: str
    target: str | None = None
    amount_minor: int | None = None
    currency: str | None = None
    external_disclosure: bool = False
    consequences: list[str] = field(default_factory=list)
    changes: list[FieldChange] = field(default_factory=list)
    attachments: list[Attachment] = field(default_factory=list)
    declared: dict[str, str] = field(default_factory=dict)
    action_digest: str | None = None
    truncated: dict[str, int] = field(default_factory=dict)
    version: int = PREVIEW_VERSION

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {"version": self.version, "title": self.title}
        if self.target is not None:
            data["target"] = self.target
        if self.amount_minor is not None:
            data["amount_minor"] = self.amount_minor
        if self.currency is not None:
            data["currency"] = self.currency
        if self.external_disclosure:
            data["external_disclosure"] = True
        if self.consequences:
            data["consequences"] = list(self.consequences)
        if self.changes:
            data["changes"] = [c.to_dict() for c in self.changes]
        if self.attachments:
            data["attachments"] = [a.to_dict() for a in self.attachments]
        if self.declared:
            data["declared"] = dict(self.declared)
        if self.action_digest is not None:
            data["action_digest"] = self.action_digest
        if self.truncated:
            data["truncated"] = dict(self.truncated)
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ApprovalPreview:
        if not isinstance(data, dict):
            raise PreviewError("preview must be an object")
        version = data.get("version", PREVIEW_VERSION)
        if version != PREVIEW_VERSION:
            raise PreviewError(f"unsupported preview version: {version!r}")
        if not data.get("title"):
            raise PreviewError("preview requires a title")
        amount_minor = _opt_int(data.get("amount_minor"), "amount_minor")
        currency = data.get("currency")
        if (amount_minor is None) != (currency is None):
            raise PreviewError("amount_minor and currency must appear together")
        if currency is not None and (not isinstance(currency, str) or len(currency) != 3):
            raise PreviewError("currency must be a 3-letter ISO 4217 code")
        truncated_raw = data.get("truncated") or {}
        if not isinstance(truncated_raw, dict):
            raise PreviewError("truncated must be an object")
        truncated = {str(k): int(v) for k, v in truncated_raw.items()}
        declared_raw = data.get("declared") or {}
        if not isinstance(declared_raw, dict):
            raise PreviewError("declared must be an object")
        preview = cls(
            title=_cap_str(data["title"], 200),
            target=_cap_str(data["target"]) if data.get("target") is not None else None,
            amount_minor=amount_minor,
            currency=str(currency) if currency is not None else None,
            external_disclosure=bool(data.get("external_disclosure", False)),
            consequences=[_cap_str(c) for c in (data.get("consequences") or [])],
            changes=[FieldChange.from_dict(c) for c in (data.get("changes") or [])],
            attachments=[Attachment.from_dict(a) for a in (data.get("attachments") or [])],
            declared={_cap_str(k, 100): _cap_str(v) for k, v in declared_raw.items()},
            action_digest=str(data["action_digest"]) if data.get("action_digest") is not None else None,
            truncated=truncated,
        )
        return preview.capped()

    def capped(self) -> ApprovalPreview:
        """Return a copy with section caps enforced and omissions recorded."""
        truncated = dict(self.truncated)
        preview = ApprovalPreview(**{**self.__dict__, "truncated": truncated})
        for name, items, cap in (
            ("changes", preview.changes, MAX_CHANGES),
            ("attachments", preview.attachments, MAX_ATTACHMENTS),
            ("consequences", preview.consequences, MAX_CONSEQUENCES),
        ):
            if len(items) > cap:
                truncated[name] = truncated.get(name, 0) + len(items) - cap
                setattr(preview, name, items[:cap])
        if len(preview.declared) > MAX_DECLARED:
            keys = sorted(preview.declared)[:MAX_DECLARED]
            truncated["declared"] = truncated.get("declared", 0) + len(preview.declared) - MAX_DECLARED
            preview.declared = {k: preview.declared[k] for k in keys}
        return preview

    def redact(self, fields: list[str]) -> ApprovalPreview:
        """Return a copy with the named fields redacted (server-side, before display).

        Recognized field names: ``target``, ``amount``, ``attachments``,
        ``changes``, ``declared:<key>``, ``consequences``.
        """
        preview = ApprovalPreview(**{**self.__dict__})
        for name in fields:
            if name == "target" and preview.target is not None:
                preview.target = REDACTED
            elif name == "amount":
                preview.amount_minor = None
                preview.currency = None
            elif name == "attachments":
                preview.attachments = []
                preview.truncated = {**preview.truncated, "attachments": preview.truncated.get("attachments", 0) or 1}
            elif name == "changes":
                preview.changes = []
                preview.truncated = {**preview.truncated, "changes": preview.truncated.get("changes", 0) or 1}
            elif name == "consequences":
                preview.consequences = []
            elif name.startswith("declared:") and name[9:] in preview.declared:
                preview.declared[name[9:]] = REDACTED
        return preview

    def check_binding(self, bound_action_digest: str | None) -> None:
        """Enforce preview/action consistency (called by ``core.start``)."""
        if self.action_digest is None:
            self.action_digest = bound_action_digest
            return
        if bound_action_digest is None:
            raise PreviewError("preview carries an action_digest but the session binds no action")
        if not digests_match(self.action_digest, bound_action_digest):
            raise PreviewError("preview action_digest does not match the bound action")


def format_amount(amount_minor: int, currency: str) -> str:
    """Format integer minor units as a German-locale amount (no floats)."""
    sign = "-" if amount_minor < 0 else ""
    major, minor = divmod(abs(amount_minor), 100)
    return f"{sign}{major},{minor:02d} {currency}"


def _e(escape, value: str) -> str:
    return escape(value)


def render_preview_html(preview: ApprovalPreview, escape) -> str:
    """Render the preview as a safe HTML fragment (byte-identical in TS).

    ``escape`` is the page module's HTML escaper. All dynamic values pass
    through it; the fragment contains no scripts, styles or event handlers.
    """
    parts: list[str] = ['<section class="preview" aria-label="Aktionsvorschau">']
    parts.append(f"<h2>{_e(escape, preview.title)}</h2>")

    # Verified section (application-computed).
    parts.append('<div class="verified">')
    if preview.target is not None:
        parts.append(f'<p class="target">Empfänger/Ziel: <strong>{_e(escape, preview.target)}</strong></p>')
    if preview.amount_minor is not None and preview.currency is not None:
        parts.append(
            f'<p class="amount">Betrag: <strong>{_e(escape, format_amount(preview.amount_minor, preview.currency))}</strong></p>'
        )
    if preview.external_disclosure:
        parts.append('<p class="disclosure"><strong>Diese Aktion gibt Daten nach außen weiter.</strong></p>')
    if preview.changes:
        parts.append('<table class="diff"><thead><tr><th>Feld</th><th>Vorher</th><th>Nachher</th></tr></thead><tbody>')
        for change in preview.changes:
            before = "—" if change.before is None else _e(escape, change.before)
            after = "—" if change.after is None else _e(escape, change.after)
            parts.append(
                f'<tr class="change-{change.change}"><td>{_e(escape, change.field)}</td>'
                f"<td>{before}</td><td>{after}</td>"
                f'<td><span class="badge badge-{change.change}">{change.change}</span></td></tr>'
            )
        parts.append("</tbody></table>")
    if preview.attachments:
        parts.append('<ul class="attachments">')
        for att in preview.attachments:
            size = f" ({att.size_bytes} B)" if att.size_bytes is not None else ""
            ctype = f" [{_e(escape, att.content_type)}]" if att.content_type else ""
            parts.append(f"<li>{_e(escape, att.name)}{ctype}{size}</li>")
        parts.append("</ul>")
    if preview.consequences:
        parts.append('<ul class="consequences">')
        for consequence in preview.consequences:
            parts.append(f"<li>{_e(escape, consequence)}</li>")
        parts.append("</ul>")
    parts.append("</div>")

    # Declared section (agent-provided, unverified).
    if preview.declared:
        parts.append('<details class="declared"><summary>Angaben des Agenten (nicht geprüft)</summary><dl>')
        for key in sorted(preview.declared):
            parts.append(f"<dt>{_e(escape, key)}</dt><dd>{_e(escape, preview.declared[key])}</dd>")
        parts.append("</dl></details>")

    # Explicit truncation notes.
    for section in sorted(preview.truncated):
        count = preview.truncated[section]
        if count > 0:
            parts.append(
                f'<p class="truncated">Aus Platzgründen ausgeblendet: {_e(escape, section)} (+{count} weitere)</p>'
            )
    parts.append("</section>")
    return "\n".join(parts)


__all__ = [
    "MAX_ATTACHMENTS",
    "MAX_CHANGES",
    "MAX_CONSEQUENCES",
    "MAX_DECLARED",
    "MAX_STRING",
    "PREVIEW_VERSION",
    "REDACTED",
    "ApprovalPreview",
    "Attachment",
    "FieldChange",
    "PreviewError",
    "format_amount",
    "render_preview_html",
]
