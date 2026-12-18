"""Request kind `ask`: a structured question to the human (options or free text).

An ask session reuses the normal device flow: the human's answer travels as the
approval payload, is returned exactly once to the device_code holder, and the
session is then closed. Answers are validated server-side against the spec
limits in ``spec/protocol.json``.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from ._spec import ASK_LIMITS


class AskError(ValueError):
    """Raised when an ask spec or an answer is invalid."""


def _text(value: Any, name: str, max_len: int, required: bool = True) -> str:
    if value is None or value == "":
        if required:
            raise AskError(f"{name} is required")
        return ""
    if not isinstance(value, str):
        raise AskError(f"{name} must be a string")
    if len(value) > max_len:
        raise AskError(f"{name} must be at most {max_len} characters")
    return value


@dataclass
class AskOption:
    id: str
    label: str


@dataclass
class AskSpec:
    question: str
    options: list[AskOption] = field(default_factory=list)
    multi_select: bool = False
    free_text: bool = False
    context: str = ""

    def __post_init__(self) -> None:
        _text(self.question, "question", ASK_LIMITS["question_max"])
        _text(self.context, "context", ASK_LIMITS["context_max"], required=False)
        if self.free_text == bool(self.options):
            raise AskError("provide either options or free_text, not both or neither")
        if self.free_text:
            if self.multi_select:
                raise AskError("multi_select requires options")
            return
        if not ASK_LIMITS["options_min"] <= len(self.options) <= ASK_LIMITS["options_max"]:
            raise AskError(f"options must contain {ASK_LIMITS['options_min']} to {ASK_LIMITS['options_max']} entries")
        ids: set[str] = set()
        for option in self.options:
            _text(option.id, "option id", ASK_LIMITS["option_id_max"])
            _text(option.label, "option label", ASK_LIMITS["option_label_max"])
            if option.id in ids:
                raise AskError("option ids must be unique")
            ids.add(option.id)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> AskSpec:
        if not isinstance(data, dict):
            raise AskError("ask must be an object")
        raw_options = data.get("options") or []
        if not isinstance(raw_options, list):
            raise AskError("options must be a list")
        options: list[AskOption] = []
        for item in raw_options:
            if isinstance(item, str):
                options.append(AskOption(id=item, label=item))
            elif isinstance(item, dict):
                options.append(AskOption(id=item.get("id"), label=item.get("label")))  # type: ignore[arg-type]
            else:
                raise AskError("each option must be a string or object")
        return cls(
            question=data.get("question"),  # type: ignore[arg-type]
            options=options,
            multi_select=data.get("multi_select") is True,
            free_text=data.get("free_text") is True,
            context=data.get("context") or "",
        )

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"question": self.question}
        if self.context:
            out["context"] = self.context
        if self.free_text:
            out["free_text"] = True
        else:
            out["options"] = [{"id": o.id, "label": o.label} for o in self.options]
            if self.multi_select:
                out["multi_select"] = True
        return out

    def validate_answer(self, raw: Any) -> dict[str, Any]:
        """Return the normalised answer or raise :class:`AskError`."""
        if not isinstance(raw, dict):
            raise AskError("answer must be an object")
        if self.free_text:
            text = raw.get("text")
            if not isinstance(text, str) or not text.strip():
                raise AskError("answer text is required")
            if len(text) > ASK_LIMITS["free_text_max"]:
                raise AskError(f"answer text must be at most {ASK_LIMITS['free_text_max']} characters")
            return {"text": text}
        selected = raw.get("selected")
        if not isinstance(selected, list) or not all(isinstance(s, str) for s in selected):
            raise AskError("selected must be a list of option ids")
        known = {o.id for o in self.options}
        if len(set(selected)) != len(selected) or any(s not in known for s in selected):
            raise AskError("selected contains unknown or duplicate option ids")
        if len(selected) < 1 or (len(selected) > 1 and not self.multi_select):
            raise AskError("invalid number of selected options")
        # Keep the declared option order so the answer is deterministic.
        return {"selected": [o.id for o in self.options if o.id in selected]}
