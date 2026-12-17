import pytest

from tapgrant import create_delegation, validate_delegation

AUTHORITY = {"operation": ["read", "write"], "resource": "invoice-7"}
SCOPE = {"operation": "read", "resource": "invoice-7"}
ACTION = {"operation": "read", "resource": "invoice-7", "client_id": "billing"}


def grant(**overrides):
    values = {
        "delegation_id": "grant-1",
        "delegator_id": "user-1",
        "delegate_id": "user-2",
        "scope": SCOPE,
        "authority": AUTHORITY,
        "expires_at": 200,
        "now": 100,
    }
    values.update(overrides)
    return create_delegation(**values)


def test_authorizes_with_actual_approver_attribution():
    result = validate_delegation(grant(), approver_id="user-2", action=ACTION, now=199)
    assert result.authorized
    assert result.actual_approver_id == "user-2"
    assert result.delegator_id == "user-1"
    assert result.delegation_chain == ("grant-1",)


@pytest.mark.parametrize(
    ("overrides", "reason"),
    [
        ({"now": 200}, "expired"),
        ({"approver_id": "user-3"}, "approver_mismatch"),
        ({"action": {"operation": "write", "resource": "invoice-7"}}, "scope_mismatch"),
        ({"action": {"operation": "read"}}, "missing_attribute"),
        ({"action": {"operation": "read", "resource": "invoice-7", "extra": "x"}}, "invalid_action"),
    ],
)
def test_validation_fails_closed_at_boundaries(overrides, reason):
    args = {"approver_id": "user-2", "action": ACTION, "now": 199}
    args.update(overrides)
    result = validate_delegation(grant(), **args)
    assert not result.authorized
    assert result.reason == reason
    assert result.actual_approver_id is None


def test_root_must_fit_existing_authority_and_rejects_wildcards():
    with pytest.raises(ValueError, match="exceeds"):
        grant(scope={"operation": "admin", "resource": "invoice-7"})
    with pytest.raises(ValueError, match="scope"):
        grant(scope={"operation": "*"})
    with pytest.raises(ValueError, match="authority"):
        grant(authority=None)


def test_money_attributes_reject_negative_amounts_and_malformed_currency():
    with pytest.raises(ValueError, match="scope"):
        grant(
            scope={"amount_minor": -1},
            authority={"amount_minor": [-1, 0]},
        )
    with pytest.raises(ValueError, match="scope"):
        grant(
            scope={"currency": "eur"},
            authority={"currency": ["eur"]},
        )

    monetary = grant(
        scope={"amount_minor": 1000, "currency": "EUR"},
        authority={"amount_minor": [0, 1000], "currency": "EUR"},
    )
    result = validate_delegation(
        monetary,
        approver_id="user-2",
        action={"amount_minor": -1, "currency": "EUR"},
        now=120,
    )
    assert not result.authorized
    assert result.reason == "invalid_action"


def test_child_delegation_is_narrower_and_inherits_revocation():
    parent = grant()
    child = create_delegation(
        delegation_id="grant-2",
        delegator_id="user-2",
        delegate_id="user-3",
        scope={"operation": "read", "resource": "invoice-7"},
        expires_at=180,
        now=110,
        parent=parent,
    )
    result = validate_delegation(
        child,
        approver_id="user-3",
        action=ACTION,
        now=120,
        revoked_ids={"grant-1"},
    )
    assert child.depth == 2
    assert result.reason == "revoked"

    with pytest.raises(ValueError, match="parent authority"):
        create_delegation(
            delegation_id="grant-3",
            delegator_id="user-2",
            delegate_id="user-3",
            scope={"operation": "read"},
            expires_at=180,
            now=110,
            parent=parent,
        )


def test_depth_and_expiry_cannot_be_extended():
    parent = grant(expires_at=150)
    with pytest.raises(ValueError, match="parent authority"):
        create_delegation(
            delegation_id="grant-2",
            delegator_id="user-2",
            delegate_id="user-3",
            scope=SCOPE,
            expires_at=151,
            now=110,
            parent=parent,
        )
    with pytest.raises(ValueError, match="parent"):
        create_delegation(
            delegation_id="grant-2",
            delegator_id="user-2",
            delegate_id="user-3",
            scope=SCOPE,
            expires_at=140,
            now=110,
            parent=parent,
            max_depth=1,
        )


def test_revocation_callback_failure_and_boolean_type_confusion_fail_closed():
    delegation = grant()
    assert validate_delegation(
        delegation,
        approver_id="user-2",
        action=ACTION,
        now=120,
        is_revoked=lambda _: (_ for _ in ()).throw(RuntimeError()),
    ).reason == "revocation_check_failed"
    assert validate_delegation(
        delegation,
        approver_id="user-2",
        action={"operation": True, "resource": "invoice-7"},
        now=120,
    ).reason == "scope_mismatch"
