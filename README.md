# tapgrant

Plug-and-play [OAuth 2.0 Device Authorization Grant](https://tools.ietf.org/html/rfc8628) (RFC 8628) with a bound, single-use verification link instead of typed user codes.

The assistant runs on a device without a browser. The human has a browser. `tapgrant` connects them with one link and one confirmation click.

## The three modes

`tapgrant` is not tied to one UX. Pick the policy that fits your app and threat model.

| Mode | `Policy` | What the device shows | What the human does | Best for |
|---|---|---|---|---|
| **Link only** | `Policy.link_only()` | A single-use link/QR | Opens the link, signs in if needed, clicks yes | Trusted devices, assistants you control (e.g. toepfchen) |
| **Compare code** | `Policy.compare_code()` | A link/QR **and** a short code | Opens the link, compares the code on device and page, clicks yes | Most apps: a little friction, a lot of phishing resistance |
| **Type-in code** | `Policy.type_in_code()` | A short code only | Opens the verification page, types the code, clicks yes | RFC 8628 compatibility, devices that cannot display a link |

The default is `compare_code()`.

## How it works

```mermaid
sequenceDiagram
    participant D as Device / assistant
    participant S as Server (tapgrant)
    participant B as Human browser

    D->>S: POST /oauth/device<br/>client_id, scope, resource
    S-->>D: device_code, user_code, verification_uri_complete, interval

    Note over D,B: Device shows link + code to the human

    B->>S: GET /oauth/connect?c=<link_secret>
    S-->>B: Set-Cookie: tapgrant_seat<br/>Redirect to /oauth/connect

    B->>S: GET /oauth/connect (with seat cookie)
    S-->>B: Approval page showing the same code

    B->>S: POST /oauth/connect choice=yes
    S-->>B: Approved page

    loop Every interval seconds
        D->>S: POST /oauth/token<br/>device_code, client_id
        S-->>D: authorization_pending / slow_down / access_denied / tokens
    end
```

### Link-only variant

The same flow, but the device shows only the link. The page shows no code.

```mermaid
sequenceDiagram
    participant D as Device / assistant
    participant S as Server (tapgrant)
    participant B as Human browser

    D->>S: POST /oauth/device
    S-->>D: device_code, verification_uri_complete, interval

    Note over D,B: Device shows only the single-use link

    B->>S: GET /oauth/connect?c=<link_secret>
    S-->>B: Set-Cookie: tapgrant_seat<br/>Redirect to /oauth/connect

    B->>S: GET /oauth/connect
    S-->>B: Approval page (no code)

    B->>S: POST /oauth/connect choice=yes
    S-->>B: Approved

    D->>S: POST /oauth/token
    S-->>D: tokens
```

## Architecture

```mermaid
graph TD
    A[Assistant / CLI / TV] -->|POST /oauth/device| B(TapGrant HTTP layer)
    A -->|POST /oauth/token| B
    B --> C[tapgrant core]
    C --> D[DeviceStore]
    D --> E[MemoryStore]
    D --> F[SQLiteStore]
    D --> G[Your adapter]
    B --> H[Your app code]
    H --> I[Person identity / login]
    H --> J[Token issuance]
    B -->|GET/POST /oauth/connect| K[Human browser]
```

`tapgrant` owns only the device-authorization state machine and the default pages. Your app owns identity, consent, and tokens.

## Installation

```bash
pip install tapgrant
```

With the optional FastAPI router:

```bash
pip install tapgrant[fastapi]
```

## Quickstart

```python
from fastapi import FastAPI
from tapgrant import TapGrant, SQLiteStore, Policy
import sqlite3

app = FastAPI()


def issue_tokens(session):
    # Your token logic. Return any payload; tapgrant adds person_id.
    return {"access_token": "tpo_xxx", "refresh_token": "tpr_xxx"}


def who_is_logged_in(headers):
    # Return (person_id, person_data) or None if not logged in.
    return ("p1", {"name": "Sam"})


tg = TapGrant(
    store=SQLiteStore(sqlite3.connect("app.db", check_same_thread=False)),
    policy=Policy.compare_code(),
    verification_uri="https://example.com/oauth/connect",
    on_approved=issue_tokens,
    get_person=who_is_logged_in,
)

app.include_router(tg.router, prefix="/oauth")
```

## Policies

```python
from tapgrant import Policy

# Single-use magic link, no code shown. Fastest, relies on link secrecy.
Policy.link_only()

# Show the code on device and page for visual comparison. Recommended default.
Policy.compare_code()

# Classic RFC 8628: human types the code. No link secret.
Policy.type_in_code()

# Short-lived link for one irreversible (I-rank) action.
Policy.step_up()
```

You can also build a custom policy:

```python
Policy(
    link_mode="single_use",      # "single_use" | "multi_use" | "none"
    code_mode="compare_only",    # "none" | "compare_only" | "type_in"
    bind_browser=True,
    expires_in=600,
    interval=5,
    slower_interval_step=5,
)
```

## Effects and step-up (AGAC Grant plane)

`tapgrant` models the human approval front door of an agentic grant — not plan mediation, delegation, or provenance. Pass structured **effects** so the page shows consequences instead of only an opaque `scope` string. Each effect has a reversibility rank:

| Rank | Meaning | Typical use |
|---|---|---|
| `R` | Readable / trivially reversible | Read openings, list tools |
| `C` | Changeable / compensable | Draft text, change keywords |
| `I` | Irreversible | Mark sent, disclose, pay |

```python
from tapgrant import Effect, Policy, core

effects = [
    Effect(id="read", title="Read openings near you", rev="R"),
    Effect(id="sent", title="Note an approved application as sent", rev="I"),
]
device_code, link, response = core.start(
    store,
    Policy.compare_code(),
    client_id="cli_1",
    scope="read sent",
    resource="https://example.com/mcp",
    verification_uri="https://example.com/oauth/connect",
    effects=effects,
    purpose="connect",
)

# Later: one irreversible action needs a fresh yes, not the standing token alone.
_, _, step = core.start(
    store,
    Policy.step_up(),
    client_id="cli_1",
    scope="sent",
    resource="https://example.com/mcp",
    verification_uri="https://example.com/oauth/connect",
    effects=[effects[1]],
    purpose="step_up",
    summary="Mark the draft to Acme as sent?",
)
```

`purpose=connect` is standing access. `purpose=step_up` is a short-lived single-action approval (`Policy.step_up()` defaults to 5 minutes, no user code). Your app still issues whatever payload `on_approved` returns — classic OAuth tokens, a one-shot ticket, or both.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/oauth/device` | Start a device session |
| `GET`  | `/oauth/connect?c=<link_secret>` | Redeem the single-use link for a browser seat |
| `GET`  | `/oauth/connect` | Show the approval page |
| `POST` | `/oauth/connect` | Human approves or denies |
| `POST` | `/oauth/token` | Device polls for the result |

## Agent instructions

A device flow only works if the assistant knows how to use it. `tapgrant` generates the text you paste into your `llms.txt`, system prompt, or 401 hint.

```python
from tapgrant import guide

section = guide.llms_txt_section(
    app_name="MyApp",
    base_url="https://example.com",
    resource="https://example.com/api",
    scope="read",
    code_mode="compare_only",
)
print(section)
```

For a 401 response body:

```python
hint = guide.hint(
    "https://example.com",
    code_mode="none",
)
```

Your app must expose these texts itself (e.g. `/llms.txt` or inside a 401 body). `tapgrant` does not know your app's tools or routes; it only writes the OAuth-flow part.

### Where to put the instructions

- **Single-app repo:** add the output of `guide.llms_txt_section()` to your `llms.txt` or `AGENTS.md`.
- **Framework/library:** expose a `/llms.txt` endpoint in your framework and let apps fill in their `base_url` and `scope`.
- **Dynamic 401:** return `guide.hint()` in the body when an API call lacks a valid token.

## Storage backends

- `MemoryStore` — tests and demos.
- `SQLiteStore` — production default.
- `DeviceStore` protocol — bring your own database. See `toepfchen/src/toepfchen/tapgrant_adapter.py` for an example that reuses an existing `oauth_devices` table.

## Security

- `device_code` and the link secret are stored only as SHA-256 hashes.
- The link works once (`link_mode="single_use"`) and binds to the first browser that opens it via an HttpOnly `SameSite=Lax` cookie.
- Early token polls are penalized with `slow_down`, which increases the interval.
- The page is served with a tight Content-Security-Policy.

### Threat model by mode

| Mode | Stops | Does not stop |
|---|---|---|
| `link_only` | An attacker guessing the device code | A leaked or forwarded link, social engineering ("click here") |
| `compare_only` | Link forwarding where the attacker cannot also show the matching code | A compromised device that displays both link and code, shoulder surfing |
| `type_in` | An attacker intercepting only the link | Phishing pages that ask for the code, key loggers |

For apps you build yourself and control the assistant, `link_only` is often enough. For apps used by third-party assistants, prefer `compare_only`.

## Development

```bash
python -m pytest tests/ -q
```

## License

MIT
