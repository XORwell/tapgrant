"""Focused tests for the declarative policy evaluator."""

from tapgrant.policy_engine import Decision, evaluate_policy

CORRELATION_ID = "b1c2a3d4-e5f6-4789-8abc-0123456789ab"

ACTION = {
    "action_id": "act_1",
    "action_type": "payment",
    "operation": "send",
    "client_id": "client",
    "resource": "payments",
    "agent_id": "agent",
    "parameters": {"amount_minor": 5000, "currency": "EUR"},
    "effects": ["transfer"],
}


def test_ordered_first_match_and_explainable_trace():
    policy = {
        "rules": [
            {"id": "block", "when": {"action_type": "payment"}, "decision": "DENY"},
            {"id": "allow", "when": {}, "decision": "ALLOW"},
        ]
    }

    result = evaluate_policy(ACTION, policy)

    assert result.decision is Decision.DENY
    assert result.rule_id == "block"
    assert result.trace == ("block:matched",)


def test_threshold_equality_requires_step_up_and_below_threshold_allows():
    policy = {
        "rules": [
            {
                "id": "large-eur-transfer",
                "when": {
                    "amount_minor": {"gte": 5000},
                    "currency": "EUR",
                    "rci_class": "I",
                },
                "decision": "REQUIRE_STEP_UP",
                "reason": "irreversible high-value transfer",
            },
            {"id": "routine", "when": {}, "decision": "ALLOW"},
        ]
    }

    equal = evaluate_policy(ACTION, policy, context={"rci_class": "I"})
    below = evaluate_policy(
        {**ACTION, "parameters": {"amount_minor": 4999, "currency": "EUR"}},
        policy,
        context={"rci_class": "I"},
    )

    assert equal.decision is Decision.REQUIRE_STEP_UP
    assert equal.reason == "irreversible high-value transfer"
    assert below.decision is Decision.ALLOW


def test_all_decisions_supported():
    for decision in ("ALLOW", "REQUIRE_APPROVAL", "REQUIRE_STEP_UP", "DENY"):
        result = evaluate_policy(ACTION, {"rules": [{"id": "r", "when": {}, "decision": decision}]})
        assert result.decision.value == decision


def test_policy_evaluations_emit_correlated_events_without_affecting_decisions():
    events = []
    result = evaluate_policy(
        ACTION,
        {"rules": [{"id": "allow", "when": {}, "decision": "ALLOW"}]},
        event_sink=events.append,
        correlation_id=CORRELATION_ID,
        policy_id="production",
    )
    assert result.decision is Decision.ALLOW
    assert events[0].event_type == "policy_evaluated"
    assert events[0].correlation_id == CORRELATION_ID
    assert events[0].attributes == {
        "decision": "ALLOW",
        "rule_id": "allow",
        "policy_id": "production",
    }

    def failed_sink(_event):
        raise OSError("sink unavailable")

    assert evaluate_policy(
        ACTION,
        {"rules": [{"id": "deny", "when": {}, "decision": "DENY"}]},
        event_sink=failed_sink,
    ).decision is Decision.DENY


def test_missing_or_unknown_classification_falls_back_to_approval():
    policy = {
        "rules": [
            {"id": "irreversible", "when": {"rci_class": "I"}, "decision": "ALLOW"},
        ]
    }

    missing = evaluate_policy(ACTION, policy)
    unknown = evaluate_policy(ACTION, policy, context={"rci_class": "unknown"})
    malformed = evaluate_policy(ACTION, policy, context={"rci_class": []})
    unknown_attribute = evaluate_policy(
        ACTION,
        {"rules": [{"id": "bad-attr", "when": {"mystery": True}, "decision": "ALLOW"}]},
    )

    assert missing.decision is Decision.REQUIRE_APPROVAL
    assert missing.trace == ("irreversible:not_matched", "default:require_approval")
    assert unknown.decision is Decision.REQUIRE_APPROVAL
    assert malformed.decision is Decision.REQUIRE_APPROVAL
    assert unknown_attribute.decision is Decision.DENY


def test_malformed_rule_fails_closed_even_after_an_earlier_match():
    policy = {
        "rules": [
            {"id": "allow-all", "when": {}, "decision": "ALLOW"},
            {"id": "bad", "when": {"amount_minor": {"eval": "1"}}, "decision": "DENY"},
        ]
    }

    result = evaluate_policy(ACTION, policy)

    assert result.decision is Decision.DENY
    assert result.rule_id is None
    assert result.trace == ("invalid_policy",)


def test_effect_predicate_and_context_validation():
    result = evaluate_policy(
        ACTION,
        {"rules": [{"id": "transfer", "when": {"effects": {"contains": "transfer"}}, "decision": "DENY"}]},
    )
    invalid_context = evaluate_policy(ACTION, {"rules": []}, context={"untrusted_extra": True})

    assert result.decision is Decision.DENY
    assert invalid_context.decision is Decision.DENY


def test_execution_limits_fail_closed_or_leave_attributes_unmatched():
    oversized_policy = {"rules": [{"id": str(i), "when": {}, "decision": "ALLOW"} for i in range(257)]}
    effects_policy = {
        "rules": [
            {"id": "effect", "when": {"effects": {"contains": "transfer"}}, "decision": "ALLOW"},
        ]
    }

    assert evaluate_policy(ACTION, oversized_policy).decision is Decision.DENY
    result = evaluate_policy({**ACTION, "effects": ["transfer"] * 257}, effects_policy)
    assert result.decision is Decision.REQUIRE_APPROVAL
