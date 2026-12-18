"""Small declarative policy evaluator for structured action descriptors.

Rules are evaluated in list order and the first matching rule wins. Missing
attributes never match a predicate; if no rule matches, evaluation requires
approval. The ``context`` argument is for classifications supplied by the
application, not inferred from untrusted action effects. Policies are data
only and support a bounded set of predicates; they are never evaluated as code. Evaluation is bounded to 256 rules, 32 conditions per rule,
256 values per ``in`` predicate, 256 effects, and 4096-character policy/action
strings (128-character app classifications).
"""

from __future__ import annotations

from collections.abc import Mapping
from contextlib import suppress
from dataclasses import dataclass
from enum import StrEnum
from typing import Any

from .events import EventSink, create_event, emit_event


class Decision(StrEnum):
    ALLOW = "ALLOW"
    REQUIRE_APPROVAL = "REQUIRE_APPROVAL"
    REQUIRE_STEP_UP = "REQUIRE_STEP_UP"
    DENY = "DENY"


@dataclass(frozen=True)
class PolicyDecision:
    decision: Decision
    rule_id: str | None
    reason: str
    trace: tuple[str, ...]


_ATTRIBUTES = frozenset(
    {
        "action_type",
        "operation",
        "client_id",
        "resource",
        "agent_id",
        "target",
        "effects",
        "amount_minor",
        "currency",
        "rci_class",
        "data_sensitivity",
        "external_disclosure",
        "authorization_lifetime",
        "required_approval_method",
    }
)
_CONTEXT_ATTRIBUTES = frozenset(
    {
        "rci_class",
        "data_sensitivity",
        "external_disclosure",
        "authorization_lifetime",
        "required_approval_method",
    }
)
_MAX_RULES = 256
_MAX_CONDITIONS = 32
_MAX_VALUES = 256
_MAX_STRING_LENGTH = 4096
_MAX_CONTEXT_STRING_LENGTH = 128


def _is_scalar(value: Any) -> bool:
    return (
        value is None
        or isinstance(value, str) and len(value) <= _MAX_STRING_LENGTH
        or isinstance(value, bool)
        or _is_safe_int(value)
    )


def _is_safe_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and abs(value) <= 9_007_199_254_740_991


def _same(left: Any, right: Any) -> bool:
    # Python considers True == 1; policy values retain JSON type distinctions.
    return type(left) is type(right) and left == right


def _valid_condition(attribute: str, condition: Any) -> bool:
    if _is_scalar(condition):
        return True
    if not isinstance(condition, Mapping) or len(condition) != 1:
        return False
    operator, expected = next(iter(condition.items()))
    if operator == "in":
        return (
            isinstance(expected, list)
            and 0 < len(expected) <= _MAX_VALUES
            and all(_is_scalar(value) for value in expected)
        )
    if operator in {"gt", "gte", "lt", "lte"}:
        return attribute == "amount_minor" and _is_safe_int(expected)
    if operator == "contains":
        return (
            attribute == "effects"
            and isinstance(expected, str)
            and len(expected) <= _MAX_STRING_LENGTH
        )
    return False


def _valid_policy(policy: Any) -> bool:
    if not isinstance(policy, Mapping) or set(policy) != {"rules"}:
        return False
    rules = policy["rules"]
    if not isinstance(rules, list) or len(rules) > _MAX_RULES:
        return False
    ids: set[str] = set()
    for rule in rules:
        if not isinstance(rule, Mapping) or not {"id", "when", "decision"} <= set(rule):
            return False
        if set(rule) - {"id", "when", "decision", "reason"}:
            return False
        rule_id = rule["id"]
        when = rule["when"]
        if (
            not isinstance(rule_id, str)
            or not rule_id
            or len(rule_id) > 128
            or rule_id in ids
            or not isinstance(when, Mapping)
            or len(when) > _MAX_CONDITIONS
            or not isinstance(rule["decision"], str)
            or rule["decision"] not in Decision._value2member_map_
            or (
                "reason" in rule
                and (
                    not isinstance(rule["reason"], str)
                    or len(rule["reason"]) > 1024
                )
            )
        ):
            return False
        ids.add(rule_id)
        if any(
            not isinstance(attribute, str)
            or attribute not in _ATTRIBUTES
            or not _valid_condition(attribute, condition)
            for attribute, condition in when.items()
        ):
            return False
    return True


def _attributes(action: Any, context: Any) -> dict[str, Any] | None:
    if not isinstance(context, Mapping) or set(context) - _CONTEXT_ATTRIBUTES:
        return None
    if isinstance(action, Mapping):
        source = action
    else:
        source = {
            name: getattr(action, name, None)
            for name in ("action_type", "operation", "client_id", "resource", "agent_id", "target", "effects", "parameters")
        }

    attributes: dict[str, Any] = {}
    for name in ("action_type", "operation", "client_id", "resource", "agent_id", "target", "effects"):
        value = source.get(name)
        if name == "effects":
            if (
                isinstance(value, list)
                and len(value) <= _MAX_VALUES
                and all(isinstance(effect, str) and len(effect) <= _MAX_STRING_LENGTH for effect in value)
            ):
                attributes[name] = value
        elif isinstance(value, str) and len(value) <= _MAX_STRING_LENGTH:
            attributes[name] = value
    parameters = source.get("parameters")
    if isinstance(parameters, Mapping):
        for name in ("amount_minor", "currency"):
            if name in parameters:
                attributes[name] = parameters[name]
    for name, value in context.items():
        if name == "rci_class" and (
            not isinstance(value, str) or value not in {"R", "C", "I"}
        ):
            continue
        if name == "external_disclosure" and not isinstance(value, bool):
            continue
        if name not in {"rci_class", "external_disclosure"} and (
            not isinstance(value, str) or len(value) > _MAX_CONTEXT_STRING_LENGTH
        ):
            continue
        attributes[name] = value
    return attributes


def _matches(attributes: Mapping[str, Any], when: Mapping[str, Any]) -> bool:
    for attribute, condition in when.items():
        if attribute not in attributes:
            return False
        actual = attributes[attribute]
        if _is_scalar(condition):
            if not _same(actual, condition):
                return False
            continue
        operator, expected = next(iter(condition.items()))
        if operator == "in":
            if not any(_same(actual, value) for value in expected):
                return False
        elif operator == "contains":
            if not isinstance(actual, (list, tuple)) or expected not in actual:
                return False
        else:
            if not _is_safe_int(actual):
                return False
            if not {
                "gt": actual > expected,
                "gte": actual >= expected,
                "lt": actual < expected,
                "lte": actual <= expected,
            }[operator]:
                return False
    return True


def evaluate_policy(
    action: Any,
    policy: Any,
    *,
    context: Mapping[str, Any] | None = None,
    event_sink: EventSink | None = None,
    correlation_id: str | None = None,
    policy_id: str | None = None,
) -> PolicyDecision:
    """Evaluate a policy; malformed policy/context fails closed to ``DENY``."""
    def audited(decision: PolicyDecision) -> PolicyDecision:
        if event_sink is not None:
            with suppress(Exception):
                attributes: dict[str, str] = {"decision": decision.decision.value}
                if decision.rule_id is not None:
                    attributes["rule_id"] = decision.rule_id
                if policy_id is not None:
                    attributes["policy_id"] = policy_id
                emit_event(
                    create_event(
                        "policy_evaluated",
                        correlation_id=correlation_id,
                        attributes=attributes,
                    ),
                    event_sink,
                )
        return decision

    if not _valid_policy(policy):
        return audited(PolicyDecision(Decision.DENY, None, "invalid policy", ("invalid_policy",)))
    attributes = _attributes(action, {} if context is None else context)
    if attributes is None:
        return audited(PolicyDecision(Decision.DENY, None, "invalid context", ("invalid_context",)))
    trace: list[str] = []
    for rule in policy["rules"]:
        rule_id = rule["id"]
        if _matches(attributes, rule["when"]):
            trace.append(f"{rule_id}:matched")
            return audited(
                PolicyDecision(
                    Decision(rule["decision"]),
                    rule_id,
                    rule.get("reason") or f"matched rule {rule_id}",
                    tuple(trace),
                )
            )
        trace.append(f"{rule_id}:not_matched")
    trace.append("default:require_approval")
    return audited(
        PolicyDecision(
            Decision.REQUIRE_APPROVAL,
            None,
            "no policy rule matched; approval required",
            tuple(trace),
        )
    )


__all__ = ["Decision", "PolicyDecision", "evaluate_policy"]
