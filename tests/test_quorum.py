from concurrent.futures import ThreadPoolExecutor

import pytest

from tapgrant import (
    MemoryQuorumStore,
    QuorumError,
    QuorumStoreFullError,
    cancel_quorum,
    cast_vote,
    create_quorum,
    get_quorum,
)


def new_quorum(store=None, **overrides):
    values = {
        "quorum_id": "q-1",
        "initiator": "requester",
        "approvers": ["a", "b", "c"],
        "required": 2,
        "deadline": 200,
        "now": 100,
    }
    values.update(overrides)
    quorum_id = values.pop("quorum_id")
    return create_quorum(store or MemoryQuorumStore(), quorum_id, **values)


def test_partial_votes_remain_pending_until_threshold():
    store = MemoryQuorumStore()
    assert new_quorum(store).status == "pending"

    partial = cast_vote(store, "q-1", "a", approve=True, now=101)
    assert partial.status == "pending"
    assert partial.approvals == ("a",)
    assert get_quorum(store, "q-1", now=102).status == "pending"

    approved = cast_vote(store, "q-1", "b", approve=True, now=102)
    assert approved.status == "approved"
    assert approved.approvals == ("a", "b")
    with pytest.raises(QuorumError, match="cannot vote"):
        cast_vote(store, "q-1", "c", approve=True, now=103)


def test_single_approver_threshold_is_supported():
    store = MemoryQuorumStore()
    new_quorum(store, approvers=["solo"], required=1)
    assert cast_vote(store, "q-1", "solo", approve=True, now=101).status == "approved"


def test_immediate_denial_is_terminal_even_after_partial_approval():
    store = MemoryQuorumStore()
    new_quorum(store)
    cast_vote(store, "q-1", "a", approve=True, now=101)
    denied = cast_vote(store, "q-1", "b", approve=False, now=102)
    assert denied.status == "denied"
    assert denied.denied_by == "b"
    assert denied.approvals == ("a",)
    with pytest.raises(QuorumError, match="cannot vote"):
        cast_vote(store, "q-1", "c", approve=True, now=103)


def test_deadline_is_exclusive_and_expiration_wins_at_boundary():
    store = MemoryQuorumStore()
    new_quorum(store)
    assert cast_vote(store, "q-1", "a", approve=True, now=199).status == "pending"
    assert get_quorum(store, "q-1", now=200).status == "expired"
    with pytest.raises(QuorumError, match="expired"):
        cast_vote(store, "q-1", "b", approve=False, now=200)


def test_distinct_eligible_voters_separation_and_cancel_rules():
    store = MemoryQuorumStore()
    with pytest.raises(QuorumError, match="distinct"):
        new_quorum(store, approvers=["a", "a"])

    new_quorum(store, approvers=["requester", "a", "b"], required=2, separation_of_duties=True)
    with pytest.raises(QuorumError, match="initiator"):
        cast_vote(store, "q-1", "requester", approve=True, now=101)
    cast_vote(store, "q-1", "a", approve=True, now=101)
    with pytest.raises(QuorumError, match="already voted"):
        cast_vote(store, "q-1", "a", approve=True, now=101)
    assert cast_vote(store, "q-1", "b", approve=True, now=101).status == "approved"

    new_quorum(store, quorum_id="q-2")
    with pytest.raises(QuorumError, match="only the initiator"):
        cancel_quorum(store, "q-2", "other", now=101)
    assert cancel_quorum(store, "q-2", "requester", now=101).status == "cancelled"


@pytest.mark.parametrize(
    "overrides",
    [
        {"required": 0},
        {"required": 4},
        {"deadline": 100},
        {"approvers": []},
        {"approvers": ["a", ""]},
    ],
)
def test_invalid_quorum_configuration_fails_closed(overrides):
    with pytest.raises(QuorumError):
        new_quorum(**overrides)


def test_store_is_bounded_and_duplicate_ids_are_rejected():
    store = MemoryQuorumStore(max_quorums=1)
    new_quorum(store)
    with pytest.raises(QuorumError, match="already exists"):
        new_quorum(store)
    with pytest.raises(QuorumStoreFullError):
        new_quorum(store, quorum_id="q-2")


def test_timestamps_are_safe_integers_and_booleans_are_not_timestamps():
    store = MemoryQuorumStore()
    with pytest.raises(QuorumError, match="safe integer"):
        new_quorum(store, deadline=9_007_199_254_740_992)
    with pytest.raises(QuorumError, match="safe integer"):
        get_quorum(store, "missing", now=True)


def test_concurrent_votes_cannot_overcount_or_approve_early():
    store = MemoryQuorumStore()
    new_quorum(store, approvers=[f"a{i}" for i in range(12)], required=4)

    def submit(voter):
        try:
            return cast_vote(store, "q-1", voter, approve=True, now=101)
        except QuorumError:
            return None

    with ThreadPoolExecutor(max_workers=12) as pool:
        results = list(pool.map(submit, [f"a{i}" for i in range(12)]))
    final = get_quorum(store, "q-1", now=101)
    assert final.status == "approved"
    assert len(final.approvals) == 4
    assert sum(result is not None for result in results) == 4


def test_concurrent_duplicate_voter_is_counted_once():
    store = MemoryQuorumStore()
    new_quorum(store, approvers=["a", "b"], required=2)

    def submit():
        try:
            return cast_vote(store, "q-1", "a", approve=True, now=101)
        except QuorumError:
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: submit(), range(2)))
    assert sum(result is not None for result in results) == 1
    assert get_quorum(store, "q-1", now=101).approvals == ("a",)
