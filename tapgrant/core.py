"""Core device authorization logic."""

from __future__ import annotations

import hashlib
import secrets
import time
from typing import Any
from urllib.parse import urlencode

from .models import Approved, Denied, DeviceSession, DeviceState, Expired, Pending, Policy, PollResult, SlowDown
from .store import DeviceStore

DEVICE_CODE_PREFIX = "tgd_"
LINK_PREFIX = "tgv_"
USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ2345679"


def _hash(secret: str) -> str:
    return hashlib.sha256(secret.encode()).hexdigest()


def _now() -> int:
    return int(time.time())


def _random_token(prefix: str, length: int = 32) -> str:
    return prefix + secrets.token_urlsafe(length)


def make_user_code() -> str:
    said = "".join(secrets.choice(USER_CODE_ALPHABET) for _ in range(6))
    return f"{said[:3]}-{said[3:]}"


def start(
    store: DeviceStore,
    policy: Policy,
    client_id: str,
    scope: str,
    resource: str,
    verification_uri: str,
    now: int | None = None,
) -> tuple[str, str, dict[str, Any]]:
    """Begin a new device authorization session.

    Returns (device_code, link_secret, public_response_dict).
    """
    now = now if now is not None else _now()
    device_code = _random_token(DEVICE_CODE_PREFIX)
    link_secret = _random_token(LINK_PREFIX)
    user_code = make_user_code() if policy.code_mode != "none" else ""

    session = DeviceSession(
        device_hash=_hash(device_code),
        link_hash=_hash(link_secret),
        user_code=user_code,
        client_id=client_id,
        scope=scope,
        resource=resource,
        state=DeviceState.WAITING,
        until=now + policy.expires_in,
        interval=policy.interval,
        slower_interval_step=policy.slower_interval_step,
    )
    store.create(session)

    verification_uri_complete = f"{verification_uri}?{urlencode({'c': link_secret})}"
    response: dict[str, Any] = {
        "device_code": device_code,
        "verification_uri": verification_uri,
        "verification_uri_complete": verification_uri_complete,
        "expires_in": policy.expires_in,
        "interval": policy.interval,
    }
    if policy.code_mode != "none":
        response["user_code"] = user_code
    return device_code, link_secret, response


def open_link(
    store: DeviceStore,
    policy: Policy,
    link_secret: str,
    now: int | None = None,
) -> str | None:
    """A browser opened the verification link. Returns a seat secret or None."""
    now = now if now is not None else _now()
    store.expire_old(now)
    link_hash = _hash(link_secret)
    session = store.get_by_link_hash(link_hash)
    if session is None or session.state != DeviceState.WAITING or session.until <= now:
        return None

    seat = _random_token("tgs_")
    session.seat_hash = _hash(seat)
    if policy.link_mode == "single_use":
        session.link_hash = None
    store.update(session)
    return seat


def get_seated(
    store: DeviceStore,
    seat: str,
    now: int | None = None,
) -> DeviceSession | None:
    """Return the session bound to this browser seat, if still waiting."""
    now = now if now is not None else _now()
    store.expire_old(now)
    session = store.get_by_seat_hash(_hash(seat))
    if session is None or session.state != DeviceState.WAITING or session.until <= now:
        return None
    return session


def approve(
    store: DeviceStore,
    session: DeviceSession,
    payload: dict[str, Any] | None = None,
    now: int | None = None,
) -> None:
    now = now if now is not None else _now()
    session.state = DeviceState.APPROVED
    session.answered_at = now
    session.seat_hash = None
    session.approved_payload = payload
    store.update(session)


def deny(
    store: DeviceStore,
    session: DeviceSession,
    now: int | None = None,
) -> None:
    now = now if now is not None else _now()
    session.state = DeviceState.DENIED
    session.answered_at = now
    session.seat_hash = None
    store.update(session)


def poll(
    store: DeviceStore,
    device_code: str,
    client_id: str,
    now: int | None = None,
) -> PollResult:
    """Poll for the result of a device authorization session."""
    now = now if now is not None else _now()
    store.expire_old(now)
    session = store.get_by_device_hash(_hash(device_code))

    if session is None or session.client_id != client_id:
        # Do not reveal existence of another client's session.
        return Expired()

    if session.until <= now:
        store.delete(session)
        return Expired()

    if session.state == DeviceState.DENIED:
        store.delete(session)
        return Denied()

    if session.state == DeviceState.APPROVED:
        store.delete(session)
        return Approved(session=session, payload=session.approved_payload)

    # WAITING
    if session.polled_at is not None and now - session.polled_at < session.interval:
        session.interval += session.slower_interval_step
        session.polled_at = now
        store.update(session)
        return SlowDown(interval=session.interval)

    session.polled_at = now
    store.update(session)
    return Pending()
