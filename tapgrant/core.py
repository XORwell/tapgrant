"""Core device authorization logic."""

from __future__ import annotations

import hashlib
import hmac
import secrets
import threading
import time
from contextlib import AbstractContextManager
from typing import Any
from urllib.parse import urlencode

from ._spec import (
    DEFAULT_DEVICE_CODE_BYTES,
    DEFAULT_LINK_SECRET_BYTES,
    DEFAULT_QUERY_PARAM,
    DEFAULT_SEAT_BYTES,
    GRANT_PURPOSES,
    USER_CODE_ALPHABET,
    USER_CODE_GROUP_SIZE,
    USER_CODE_LENGTH,
    USER_CODE_SEPARATOR,
)
from .action import ActionDescriptor, digests_match
from .ask import AskError, AskSpec
from .models import (
    ActionMismatch,
    Approved,
    Denied,
    DeviceSession,
    DeviceState,
    Effect,
    Expired,
    GrantPurpose,
    InvalidGrant,
    Pending,
    Policy,
    PollResult,
    SlowDown,
)
from .preview import ApprovalPreview
from .store import DeviceStore

# In-process fallback lock for custom DeviceStore implementations that do not
# expose native atomic methods or transaction().
_FALLBACK_LOCK = threading.RLock()


def _hash(secret: str) -> str:
    return hashlib.sha256(secret.encode()).hexdigest()


def _now() -> int:
    return int(time.time())


def _random_token(prefix: str, length: int = 32) -> str:
    return prefix + secrets.token_urlsafe(length)


def normalize_user_code(code: str) -> str:
    """Normalize a user code by stripping whitespace and hyphens and uppercasing."""
    return code.strip().upper().replace(" ", "").replace("-", "")


def make_user_code() -> str:
    said = "".join(secrets.choice(USER_CODE_ALPHABET) for _ in range(USER_CODE_LENGTH))
    if USER_CODE_GROUP_SIZE > 0 and USER_CODE_GROUP_SIZE < USER_CODE_LENGTH:
        groups = [said[i : i + USER_CODE_GROUP_SIZE] for i in range(0, len(said), USER_CODE_GROUP_SIZE)]
        return USER_CODE_SEPARATOR.join(groups)
    return said


def _store_tx(store: DeviceStore) -> AbstractContextManager[None]:
    tx = getattr(store, "transaction", None)
    if callable(tx):
        return tx()
    return _FALLBACK_LOCK


def start(
    store: DeviceStore,
    policy: Policy,
    client_id: str,
    scope: str,
    resource: str,
    verification_uri: str,
    now: int | None = None,
    effects: list[Effect] | None = None,
    purpose: GrantPurpose = "connect",
    summary: str | None = None,
    action: ActionDescriptor | None = None,
    preview: ApprovalPreview | None = None,
    ask: AskSpec | None = None,
) -> tuple[str, str, dict[str, Any]]:
    """Begin a new device authorization session.

    `scope` stays RFC 8628-compatible. `effects` are the human-readable
    consequences shown on the approval page. `purpose` is
    ``connect`` (standing access) or ``step_up`` (one irreversible action).
    `action` optionally binds the approval to one exact immutable action
    (see :mod:`tapgrant.action`); its digest is stored on the session and
    echoed in the response as ``action_digest``.
    `ask` turns the session into a structured question (see
    :mod:`tapgrant.ask`); the answer is returned via :func:`answer` and poll.

    Returns (device_code, link_secret, public_response_dict).
    """
    now = now if now is not None else _now()
    if action is not None:
        if action.client_id != client_id:
            raise ValueError("action.client_id must match the session client_id")
        if action.resource != resource:
            raise ValueError("action.resource must match the session resource")
        if action.is_expired(now):
            raise ValueError("action descriptor is already expired")
    device_code = _random_token(policy.device_code_prefix, DEFAULT_DEVICE_CODE_BYTES)
    if policy.link_mode != "none":
        link_secret = _random_token(policy.link_secret_prefix, DEFAULT_LINK_SECRET_BYTES)
        link_hash: str | None = _hash(link_secret)
    else:
        link_secret = ""
        link_hash = None
    user_code = make_user_code() if policy.code_mode != "none" else ""
    if purpose not in GRANT_PURPOSES:
        purpose = "connect"

    meta: dict[str, Any] = {"purpose": purpose}
    if summary:
        meta["summary"] = summary
    if effects:
        meta["effects"] = [effect.to_dict() for effect in effects]
    if action is not None:
        meta["action"] = action.to_dict()
        meta["action_digest"] = action.digest()
    if preview is not None:
        preview.check_binding(meta.get("action_digest"))
        meta["preview"] = preview.capped().to_dict()

    if ask is not None:
        meta["ask"] = ask.to_dict()

    session = DeviceSession(
        device_hash=_hash(device_code),
        link_hash=link_hash,
        user_code=user_code,
        client_id=client_id,
        scope=scope,
        resource=resource,
        state=DeviceState.WAITING,
        until=now + policy.expires_in,
        interval=policy.interval,
        slower_interval_step=policy.slower_interval_step,
        meta=meta,
    )
    store.create(session)

    response: dict[str, Any] = {
        "device_code": device_code,
        "verification_uri": verification_uri,
        "expires_in": policy.expires_in,
        "interval": policy.interval,
        "purpose": purpose,
    }
    if policy.link_mode != "none":
        sep = "&" if "?" in verification_uri else "?"
        response["verification_uri_complete"] = f"{verification_uri}{sep}{urlencode({DEFAULT_QUERY_PARAM: link_secret})}"
    if policy.code_mode != "none":
        response["user_code"] = user_code
    if action is not None:
        response["action_digest"] = meta["action_digest"]
    if ask is not None:
        response["kind"] = "ask"
    return device_code, link_secret, response


def open_link(
    store: DeviceStore,
    policy: Policy,
    link_secret: str,
    now: int | None = None,
) -> str | None:
    """A browser opened the verification link. Returns a seat secret or None."""
    if policy.link_mode == "none" or not link_secret:
        return None
    now = now if now is not None else _now()
    link_hash = _hash(link_secret)
    seat = _random_token(policy.seat_prefix, DEFAULT_SEAT_BYTES)
    seat_hash = _hash(seat)
    single_use = policy.link_mode == "single_use"

    consume_link = getattr(store, "consume_link", None)
    if callable(consume_link):
        return seat if consume_link(link_hash, seat_hash, now, single_use) else None

    with _store_tx(store):
        session = store.get_by_link_hash(link_hash)
        if session is None or session.state != DeviceState.WAITING or session.until <= now:
            return None

        session.seat_hash = seat_hash
        if single_use:
            session.link_hash = None
        updated = store.update(session)
        if updated is False:
            return None
        return seat


def get_seated(
    store: DeviceStore,
    seat: str,
    now: int | None = None,
) -> DeviceSession | None:
    """Return the session bound to this browser seat, if still waiting."""
    if not seat:
        return None
    now = now if now is not None else _now()
    session = store.get_by_seat_hash(_hash(seat))
    if session is None or session.state != DeviceState.WAITING or session.until <= now:
        return None
    return session


def _decide(
    store: DeviceStore,
    session: DeviceSession,
    state: DeviceState,
    payload: dict[str, Any] | None,
    now: int | None,
) -> bool:
    now = now if now is not None else _now()

    decide = getattr(store, "decide", None)
    if callable(decide):
        ok = bool(decide(session.device_hash, state, now, payload))
        if ok:
            session.state = state
            session.answered_at = now
            session.seat_hash = None
            session.link_hash = None
            session.approved_payload = payload
        return ok

    with _store_tx(store):
        current = store.get_by_device_hash(session.device_hash)
        if current is None or current.state != DeviceState.WAITING or current.until <= now:
            return False
        current.state = state
        current.answered_at = now
        current.seat_hash = None
        current.link_hash = None
        current.approved_payload = payload
        updated = store.update(current)
        if updated is False:
            return False
        session.state = state
        session.answered_at = now
        session.seat_hash = None
        session.link_hash = None
        session.approved_payload = payload
        return True


def approve(
    store: DeviceStore,
    session: DeviceSession,
    payload: dict[str, Any] | None = None,
    now: int | None = None,
) -> bool:
    """Atomically approve a waiting, unexpired session. Returns True if applied."""
    return _decide(store, session, DeviceState.APPROVED, payload, now)


def deny(
    store: DeviceStore,
    session: DeviceSession,
    now: int | None = None,
) -> bool:
    """Atomically deny a waiting, unexpired session. Returns True if applied."""
    return _decide(store, session, DeviceState.DENIED, None, now)


def answer(
    store: DeviceStore,
    session: DeviceSession,
    raw_answer: Any,
    now: int | None = None,
) -> bool:
    """Validate and record the human's answer to an ``ask`` session.

    Raises :class:`~tapgrant.ask.AskError` for a malformed or oversized answer
    (the session stays waiting). Returns True if the answer was applied.
    """
    spec = session.ask
    if spec is None:
        raise AskError("session is not an ask session")
    return approve(store, session, payload={"answer": spec.validate_answer(raw_answer)}, now=now)


def poll(
    store: DeviceStore,
    device_code: str,
    client_id: str,
    now: int | None = None,
) -> PollResult:
    """Poll for the result of a device authorization session."""
    if not device_code or not client_id:
        return InvalidGrant()
    now = now if now is not None else _now()
    device_hash = _hash(device_code)

    # Fast read-only pre-check for transactional stores so bogus device codes
    # or wrong client_ids never contend on write locks.
    if callable(getattr(store, "transaction", None)):
        peek = store.get_by_device_hash(device_hash)
        if peek is None or not hmac.compare_digest(peek.client_id, client_id):
            return InvalidGrant()

    with _store_tx(store):
        session = store.get_by_device_hash(device_hash)

        if session is None or not hmac.compare_digest(session.client_id, client_id):
            # Do not reveal existence of another client's session.
            return InvalidGrant()

        if session.until <= now:
            deleted = store.delete(session)
            return InvalidGrant() if deleted is False else Expired()

        if session.state == DeviceState.DENIED:
            deleted = store.delete(session)
            return InvalidGrant() if deleted is False else Denied()

        if session.state == DeviceState.APPROVED:
            deleted = store.delete(session)
            return InvalidGrant() if deleted is False else Approved(session=session, payload=session.approved_payload)

        # WAITING
        if session.polled_at is not None and now - session.polled_at < session.interval:
            session.interval += session.slower_interval_step
            session.polled_at = max(session.polled_at, now)
            updated = store.update(session)
            return InvalidGrant() if updated is False else SlowDown(interval=session.interval)

        session.polled_at = now
        updated = store.update(session)
        return InvalidGrant() if updated is False else Pending()


def _session_action_digest(session: DeviceSession) -> str | None:
    digest = session.meta.get("action_digest")
    return str(digest) if isinstance(digest, str) and digest else None


def verify_action(
    session: DeviceSession,
    action: ActionDescriptor,
    now: int | None = None,
) -> bool:
    """Check that an approved session is bound to exactly this action.

    Returns False when the session has no binding, the descriptor is expired,
    or any bound field differs (constant-time digest comparison).
    """
    expected = _session_action_digest(session)
    if expected is None:
        return False
    if action.is_expired(now):
        return False
    return digests_match(expected, action.digest())


def consume(
    store: DeviceStore,
    device_code: str,
    client_id: str,
    action: ActionDescriptor | dict[str, Any] | None = None,
    now: int | None = None,
) -> PollResult:
    """Poll and consume an approved grant, verifying exact action binding.

    Behaves like :func:`poll` for unbound sessions. When the session was
    started with an action descriptor, the caller MUST present the same
    action: a digest mismatch yields :class:`ActionMismatch` and the approval
    is consumed (fail closed) so it cannot be replayed against a mutated
    action. Expired, denied, cancelled and previously consumed approvals
    behave exactly as in :func:`poll`.
    """
    now = now if now is not None else _now()
    if action is not None and not isinstance(action, ActionDescriptor):
        action = ActionDescriptor.from_dict(action)
    result = poll(store, device_code, client_id, now=now)
    if not isinstance(result, Approved):
        return result
    expected = _session_action_digest(result.session)
    if expected is None:
        # Unbound session: legacy behavior, consumption already atomic via poll().
        return result
    if action is None:
        return ActionMismatch(expected_digest=expected, actual_digest=None)
    if action.is_expired(now):
        return ActionMismatch(expected_digest=expected, actual_digest=None)
    actual = action.digest()
    if not digests_match(expected, actual):
        return ActionMismatch(expected_digest=expected, actual_digest=actual)
    return result
