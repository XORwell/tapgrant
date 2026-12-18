# tapgrant

**Let AI agents, MCP servers, and CLIs ask your users for 1-tap approval — using the login your app already has.**

No static API keys to copy-paste. No broken `localhost` OAuth redirects. No heavyweight identity provider. Your agent shows a QR code or single-use link; your user opens it on their phone, sees what the agent wants to do in plain language, and taps **Allow**.

*(Built on the proven [OAuth 2.0 Device Authorization Grant](https://tools.ietf.org/html/rfc8628) (RFC 8628), upgraded with single-use links, browser binding, and per-action step-up approval.)*

> **🚀 [Try the Live Interactive Demo →](https://xorwell.github.io/tapgrant/)**
> Powered directly by TapGrant's real Web-Standard TypeScript core (`ts/src/`) running 100% client-side in your browser — trigger `R`/`C`/`I` and `compare_only` scenarios, toggle the `loginUrl` gate, inspect live SHA-256 `MemoryStore` hashes, or open the phone in a 2nd browser tab with instant `BroadcastChannel` sync.

![tapgrant in action](docs/demo.gif)

## Who is this for?

`tapgrant` is built for developers who **already have a web app or API with user accounts** and now want AI agents or CLI tools to act on a user's behalf safely:

- **Web & SaaS builders exposing an API or MCP server** — let users connect Claude, Cursor, ChatGPT, or custom agents to their account with one tap instead of hunting for static API keys.
- **CLI, bot & headless-tool authors** — authenticate users from terminals, SSH sessions, Slack/Telegram bots, Docker containers, or IoT devices where browser callbacks (`localhost:…`) fail.
- **Teams building high-stakes AI workflows** — let an agent read and draft freely, then require a fresh 1-tap **step-up approval** on the user's phone before anything irreversible (sending an email, submitting an application, deleting records, or spending money).

**When *not* to use `tapgrant`:** if you don't have user accounts yet and need a full Identity Provider (signup flows, passwords, SAML/SSO, user directory), use Auth0, Keycloak, Clerk, or Better Auth. `tapgrant` is the lightweight approval layer you drop *on top of* your existing login.

## Why use tapgrant?

- **Better UX than API keys or 8-char codes:** users scan a QR code or tap a link in the browser where they are already signed in — zero typing.
- **Human-readable consent, not cryptic scopes:** show real consequences tagged by reversibility (`R` Readable, `C` Changeable, `I` Irreversible) instead of `write:orders`.
- **Safe against common device-flow attacks:** links work **once**, burn on first open, bind to that browser via an `HttpOnly` seat cookie, and all secrets are stored only as SHA-256 hashes.
- **Zero dependencies, zero lock-in:** drops into your existing Python or TypeScript backend in ~20 lines — or runs next to Go, Rust, PHP, or Java as a tiny self-hosted Docker sidecar.

### How it compares

| Existing approach | Built for | How `tapgrant` differs |
|---|---|---|
| **Static API keys** | Scripts and server-to-server jobs | No long-lived secrets copy-pasted into prompts; users approve scoped access per agent and per irreversible action. |
| **Auth0, Keycloak, Ory Hydra** | Full Identity Providers (separate server, user DB, OIDC/OAuth stack) | `tapgrant` does **not** replace your login. Drop it onto your existing session auth in ~20 lines, zero runtime dependencies. |
| **Classic RFC 8628 Device Flow** *(e.g. `gh auth`, smart TVs)* | Typing 8-char codes on browsers for opaque scopes (`repo:write`) | Replaces typing with a **single-use link/QR + browser seat cookie** (phishing-resistant), human-readable **consequence cards (`R`/`C`/`I`)**, and **step-up approvals** for irreversible actions. |
| **MCP OAuth / Auth Code + PKCE** | Local browser redirects (`localhost:…`, custom URI schemes) | Needs **no redirect URI** — works identically from headless agents, SSH, bots, cron jobs, and mobile devices. |
| **Magic-link libraries** | Signing a human into their own browser | Delegates scoped, auditable capabilities to a **separate polling agent** and supports one-shot step-up approvals. |
| **OpenID CIBA** | Enterprise/banking backchannel push auth | Captures the practical 90% in a tiny self-hosted protocol instead of full IdP/JWT/push infrastructure. |
| **Human-in-the-loop SaaS / agent frameworks** | Cloud approval services or framework-specific interrupts | Lives **inside your app/API**, self-hosted, zero vendor lock-in — works with Claude, Cursor, CLIs, or custom bots. |

## Single source of truth

The entire protocol — endpoints, error codes, HTTP status codes, security headers, policies, and test vectors — is defined once and shared dynamically across runtimes:

- [`spec/protocol.json`](spec/protocol.json) — machine-readable protocol specification
- [`scripts/codegen.py`](scripts/codegen.py) — zero-dependency generator keeping [`tapgrant/_spec.py`](tapgrant/_spec.py) and [`ts/src/spec.ts`](ts/src/spec.ts) in sync (verified in CI with `--check`)
- [`spec/conformance.json`](spec/conformance.json) — 13 language-agnostic conformance scenarios executed identically by both the Python and TypeScript test suites

| Runtime / Stack | How to use `tapgrant` | Runtime dependencies |
|---|---|---|
| **Python** *(FastAPI, Flask, Django, stdlib)* | `pip install tapgrant` (or `tapgrant[fastapi]`) | `0` |
| **TypeScript / JavaScript** *(Node 22+, Bun, Deno, Workers, Next.js, Hono)* | Native Web-Standard `Request`/`Response` package in [`ts/`](ts/) | `0` |
| **Go, Rust, PHP, Ruby, Java, .NET** | Run `tapgrant serve` or the included [`Dockerfile`](Dockerfile) as a sidecar (or implement natively against `spec/conformance.json`) | `0` |

## The three modes

`tapgrant` is not tied to one UX. Pick the policy that fits your app and threat model.

| Mode | `Policy` | What the device shows | What the human does | Best for |
|---|---|---|---|---|
| **Link only** | `Policy.link_only()` | A single-use link/QR | Opens the link, signs in if needed, clicks yes | Trusted devices, assistants you control |
| **Compare code** | `Policy.compare_code()` | A link/QR **and** a short code | Opens the link, compares the code on device and page, clicks yes | Most apps: a little friction, a lot of phishing resistance |
| **Type-in code** | `Policy.type_in_code()` | A short code only | Opens the verification page, types the code, clicks yes | RFC 8628 compatibility, devices that cannot display a link |

The default is `compare_code()`.

## How it works

```mermaid
sequenceDiagram
    participant A as Agent / CLI
    participant S as Server (tapgrant)
    participant P as Human phone (1 tap)

    A->>S: POST /oauth/device<br/>client_id, scope, resource
    S-->>A: device_code, user_code, verification_uri_complete, interval

    Note over A,P: Agent shows QR / 1-use link + compare code (e.g. K7M-P4Q)

    P->>S: GET /oauth/connect?c=<link_secret>
    S-->>P: 303 Redirect + Set-Cookie: tapgrant_seat<br/>(link consumed once)

    P->>S: GET /oauth/connect (with seat cookie)
    S-->>P: Approval page (compare code + R/C/I effects)

    P->>S: POST /oauth/connect choice=yes (1 tap)
    S-->>P: Approved — you can close this tab

    loop Every interval seconds
        A->>S: POST /oauth/token<br/>device_code, client_id
        S-->>A: 202 authorization_pending / 429 slow_down / 200 OK tokens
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

For deeper implementation guidance, see the [architecture overview](docs/architecture.md),
[protocol overview and standards matrix](docs/protocol.md), [security model](docs/security-model.md),
the [feature compatibility matrix](docs/feature-matrix.md), [migration guide](docs/migration.md),
and [production deployment checklist](docs/production-checklist.md).
For MCP tool authors, see the [framework-neutral integration guide](docs/mcp.md).

Optional extensions include a bounded, data-only policy evaluator
(`evaluate_policy` / `evaluatePolicy`), digest-bound agent attribution, and
structured audit events with JSONL or callback sinks. HTTP lifecycle events
are opt-in; policy decisions and execution reporting remain application-owned.
These helpers never automatically authorize or execute actions. See the
[policy ADR](docs/adr/0004-lightweight-policy-evaluation.md),
[identity ADR](docs/adr/0005-agent-identity-attribution.md), and
[audit-events ADR](docs/adr/0006-structured-audit-events.md) for their trust
boundaries.

## Authorization boundary

TapGrant distinguishes three things:

- **General authority:** your application defines which action classes an
  agent may request; the optional policy evaluator only returns a decision.
- **Specific approval:** a human decision can be bound to one immutable action
  and consumed once with `consume` before the application performs it.
- **Execution evidence:** your application performs and reports the result.
  An approval receipt records authorization; it does not prove execution.

TapGrant does not replace your login, automatically execute actions, or take
ownership of application-side effects.

## Installation

```bash
pip install tapgrant
```

With the optional FastAPI router:

```bash
pip install tapgrant[fastapi]
```

## Quickstart

### Try it on your phone in 10 seconds (`tapgrant demo`)

Spin up a local demo agent with a live zero-dependency terminal QR code — no accounts or API keys needed:

```bash
# Local browser demo
tapgrant demo

# Or bind to your LAN IP so you can scan the QR code with your real phone on Wi-Fi
tapgrant demo --lan --action "Send €250 to Acme Corp"
```

Or preview the client-side browser demo ([live on GitHub Pages](https://xorwell.github.io/tapgrant/)) locally with Node 22+ (zero npm dependencies):

```bash
node demo/build.mjs && node demo/serve.mjs
# Opens at http://127.0.0.1:4173/ (or: cd ts && npm run preview:demo)
```

### 1-Command MCP Approval Proxy (`tapgrant proxy`)

Put 1-tap human approval in front of **any** HTTP MCP server without changing a line of upstream code:

```bash
tapgrant proxy \
  --upstream http://127.0.0.1:9000/mcp \
  --step-up "delete_*,send_*,pay_*" \
  --demo-person sam
```

- Safe read-only tools (`R`) and MCP handshake methods (`initialize`, `tools/list`, …) pass straight through to `--upstream`.
- High-stakes tools matching `--step-up` (`I`) pause, print a live terminal QR + approval link (and optionally fire `--notify-webhook` for Slack/Telegram), and wait for 1-tap human approval.
- **Fail-closed:** denying (`-32001`) or timing out (`-32002`) never touches `--upstream`.

### Python (FastAPI or stdlib)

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

### TypeScript (zero dependencies — Node 22+, Bun, Deno, Workers, Next.js, Hono)

The [`ts/`](ts/) package uses standard Web Crypto and Fetch `Request`/`Response` with **zero runtime dependencies**:

```ts
import { MemoryStore, Policy, TapGrant } from "./ts/src/index.ts";

const tg = new TapGrant({
  store: new MemoryStore(),
  policy: Policy.compareCode(),
  verificationUri: "https://example.com/oauth/connect",
  prefix: "/oauth",
  getPerson: async (req) => {
    // Read your existing session cookie / auth header, or return null if logged out.
    const id = req.headers.get("x-user-id");
    return id ? { id, data: { name: id } } : null;
  },
  onApprove: async (session, ctx) => ({
    access_token: `tok_${ctx.personId}_${session.scope}`,
    token_type: "Bearer",
  }),
});

// Plug directly into Bun.serve, Deno.serve, Cloudflare Workers, Hono, or Next.js Route Handlers:
export default {
  fetch: (request: Request) => tg.handle(request),
};
```

### Standalone HTTP sidecar (Go, Rust, PHP, Ruby, Java, …)

Run the built-in zero-dependency HTTP sidecar next to any backend — locally or via Docker:

```bash
# CLI (uses Python stdlib ThreadingHTTPServer + SQLite WAL)
tapgrant serve \
  --host 127.0.0.1 \
  --port 8080 \
  --base-url https://app.example \
  --prefix /oauth \
  --db /data/tapgrant.db \
  --approve-webhook http://127.0.0.1:3000/internal/tapgrant-approve
```

Or with Docker (non-root `python:3.12-slim` image with built-in `/healthz` healthcheck):

```bash
docker build -t tapgrant .
docker run -p 8080:8080 \
  -e TAPGRANT_BASE_URL=https://app.example \
  -e TAPGRANT_PREFIX=/oauth \
  -e TAPGRANT_APPROVE_WEBHOOK=http://host.docker.internal:3000/internal/tapgrant-approve \
  -v tapgrant-data:/data \
  tapgrant
```

Put your existing reverse proxy or app in front of `/oauth/connect` to inject the logged-in user ID via `X-Tapgrant-Person` (configurable via `TAPGRANT_PERSON_HEADER`). On approval, `tapgrant` calls `TAPGRANT_APPROVE_WEBHOOK` with the approved session so your Go/Rust/PHP backend mints its own token.

## How "using the login your app already has" actually works

`tapgrant` never asks for passwords, never manages user tables, and never replaces your authentication stack. It plugs directly into whatever session cookie, JWT, or auth provider your app already runs — **even when the user is still logged out on their phone when they scan the QR code.**

### What happens in the browser (step by step)

1. **Scan QR / tap link → single-use link burns immediately:**
   The phone opens `GET /oauth/connect?c=<link_secret>`. Before checking who is logged in, `tapgrant` atomically consumes `<link_secret>`, stores a fresh browser seat in an `HttpOnly` cookie (`tapgrant_seat`), and responds with `303 See Other → /oauth/connect`. The one-time secret leaves the URL immediately so it can never leak into login redirects, server logs, or third-party IdPs.
2. **Your app checks its own session:**
   The browser follows the redirect to `GET /oauth/connect` (carrying both `tapgrant_seat` and your app's own cookies). `tapgrant` calls your `get_person(headers)` / `getPerson(request)` callback, which simply reads your existing session cookie or auth helper.
3. **Already signed in vs. not signed in yet:**
   - **Already signed in:** your callback returns the user → `tapgrant` renders the 1-tap approval card right away.
   - **Still logged out:** your callback returns `None` / `null`. When `login_url` (Python) or `loginUrl` (TypeScript) is set — e.g. `login_url="/login?next={next}"` — `tapgrant` responds with `303 See Other → /login?next=%2Foauth%2Fconnect` (`Cache-Control: no-store`, `Referrer-Policy: no-referrer`). The user signs in with your normal login page (password, passkey, Google/GitHub, Clerk, Auth0, Auth.js, …), and your app sends them back to `next` (`/oauth/connect`). Their `tapgrant_seat` cookie is still sitting in the browser, so the approval card appears immediately. *(Without `login_url`, `tapgrant` returns `403` with a built-in "Please sign in first" page.)*
4. **1-tap Allow → normal app token:**
   The user taps **Allow** (`POST /oauth/connect`). `tapgrant` calls your `on_approved(session)` / `onApprove(session, ctx)` callback so your backend mints a standard token for your API or MCP server. The waiting agent picks up that token on its next `POST /oauth/token` poll.

### Real-world integrations

#### 1. FastAPI + existing session-cookie auth

```python
import hashlib
import secrets
import sqlite3
from http.cookies import SimpleCookie

from fastapi import FastAPI
from tapgrant import Policy, SQLiteStore, TapGrant

app = FastAPI()
db = sqlite3.connect("app.db", check_same_thread=False)


def get_logged_in_user(headers: dict[str, str]) -> tuple[str, dict[str, str]] | None:
    """Read your app's existing session cookie — no new auth system needed."""
    raw_cookie = next((v for k, v in headers.items() if k.lower() == "cookie"), "")
    jar = SimpleCookie()
    jar.load(raw_cookie)
    morsel = jar.get("app_session")
    if morsel is None or not morsel.value:
        return None

    row = db.execute(
        "SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id "
        "WHERE s.session_hash = ? AND s.expires_at > unixepoch()",
        (hashlib.sha256(morsel.value.encode()).hexdigest(),),
    ).fetchone()
    if row is None:
        return None
    return (str(row[0]), {"name": row[1]})


def mint_app_token(session) -> dict[str, str]:
    """Mint a real bearer token tied to the approving user (stored as SHA-256 hash)."""
    raw_token = f"myapp_{secrets.token_urlsafe(32)}"
    token_hash = hashlib.sha256(raw_token.encode()).hexdigest()
    db.execute(
        "INSERT INTO api_tokens (token_hash, user_id, client_id, scope) VALUES (?, ?, ?, ?)",
        (token_hash, session.meta["person_id"], session.client_id, session.scope),
    )
    db.commit()
    return {"access_token": raw_token, "token_type": "Bearer", "scope": session.scope}


tg = TapGrant(
    store=SQLiteStore(db),
    policy=Policy.compare_code(),
    verification_uri="https://app.example/oauth/connect",
    login_url="/login?next={next}",  # Logged-out users bounce to /login?next=%2Foauth%2Fconnect
    get_person=get_logged_in_user,
    on_approved=mint_app_token,
)

app.include_router(tg.router, prefix="/oauth")
```

> Make sure your `/login` handler only redirects to safe relative `next` paths (starts with `/` and not `//`), then sends the user back to `next` after setting `app_session`.

#### 2. Next.js App Router + Auth.js / NextAuth (or Clerk)

Drop a single catch-all route at `app/oauth/[...tapgrant]/route.ts`:

```ts
// app/oauth/[...tapgrant]/route.ts
import { createHash, randomBytes } from "node:crypto";
import { auth } from "@/auth"; // Auth.js / NextAuth v5 (for Clerk: import { currentUser } from "@clerk/nextjs/server")
import { db } from "@/lib/db";
import { Policy, TapGrant } from "@tapgrant/core"; // or your local ts/src/index.ts

const tg = new TapGrant({
  store: myPostgresOrSqliteStore, // implements tapgrant's DeviceStore interface
  policy: Policy.compareCode(),
  verificationUri: `${process.env.APP_URL}/oauth/connect`,
  prefix: "/oauth",
  // For Clerk, use "/sign-in?redirect_url={next}"
  // For Auth.js / NextAuth, use "/login?callbackUrl={next}"
  loginUrl: "/sign-in?redirect_url={next}",
  getPerson: async () => {
    // Auth.js / NextAuth:
    const session = await auth();
    if (!session?.user?.id) return null;
    return {
      id: session.user.id,
      data: { name: session.user.name ?? session.user.email ?? session.user.id },
    };

    // Clerk alternative (2 lines):
    // const user = await currentUser();
    // return user ? { id: user.id, data: { name: user.firstName ?? user.id } } : null;
  },
  onApprove: async (deviceSession, ctx) => {
    const rawToken = `myapp_${randomBytes(32).toString("base64url")}`;
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    await db.apiToken.create({
      data: {
        tokenHash,
        userId: ctx.personId,
        clientId: deviceSession.clientId,
        scope: deviceSession.scope,
      },
    });
    return {
      access_token: rawToken,
      token_type: "Bearer",
      scope: deviceSession.scope,
    };
  },
});

export const GET = (req: Request) => tg.handle(req);
export const POST = (req: Request) => tg.handle(req);
```

#### 3. Django (`request.user` + `SessionMiddleware`)

Because Django's `SessionMiddleware` and `AuthenticationMiddleware` already populate `request.user`, wiring `TapGrant` takes one 15-line view:

```python
# views.py
import hashlib
import secrets
import sqlite3
from contextvars import ContextVar

from django.conf import settings
from django.http import HttpRequest, HttpResponse
from django.views.decorators.csrf import csrf_exempt
from tapgrant import Policy, SQLiteStore, TapGrant

from .models import ApiToken

_current_user: ContextVar = ContextVar("tapgrant_user", default=None)


def _get_person(_headers: dict[str, str]):
    user = _current_user.get()
    if user is None or not user.is_authenticated:
        return None
    return (str(user.pk), {"name": user.get_full_name() or user.get_username()})


def _on_approved(session) -> dict[str, str]:
    raw_token = f"myapp_{secrets.token_urlsafe(32)}"
    ApiToken.objects.create(
        user_id=session.meta["person_id"],
        client_id=session.client_id,
        scope=session.scope,
        token_hash=hashlib.sha256(raw_token.encode()).hexdigest(),
    )
    return {"access_token": raw_token, "token_type": "Bearer", "scope": session.scope}


tg = TapGrant(
    store=SQLiteStore(sqlite3.connect(settings.BASE_DIR / "tapgrant.db", check_same_thread=False)),
    policy=Policy.compare_code(),
    verification_uri=f"{settings.APP_URL}/oauth/connect",
    login_url=f"{settings.LOGIN_URL}?next={{next}}",
    get_person=_get_person,
    on_approved=_on_approved,
)


@csrf_exempt  # /oauth/device & /oauth/token are agent APIs; /oauth/connect is bound to HttpOnly tapgrant_seat
def tapgrant_view(request: HttpRequest) -> HttpResponse:
    ctx_token = _current_user.set(request.user)
    try:
        resp = tg.serve(
            method=request.method,
            path=request.path,
            query={k: request.GET.getlist(k) for k in request.GET},
            headers=dict(request.headers),
            body=request.body,
        )
    finally:
        _current_user.reset(ctx_token)
    out = HttpResponse(resp.to_bytes(), status=resp.status, content_type=resp.content_type)
    for k, v in resp.headers.items():
        out[k] = v
    return out
```

Mount all three endpoints in `urls.py`:

```python
# urls.py
from django.urls import path
from .views import tapgrant_view

urlpatterns = [
    path("oauth/device", tapgrant_view),
    path("oauth/connect", tapgrant_view),
    path("oauth/token", tapgrant_view),
]
```

#### 4. Sidecar behind Nginx / Caddy (Go, Rust, PHP, Java, …)

Run the sidecar bound strictly to `127.0.0.1` so only your reverse proxy can talk to it:

```bash
tapgrant serve \
  --host 127.0.0.1 \
  --port 8080 \
  --base-url https://app.example \
  --prefix /oauth \
  --db /data/tapgrant.db \
  --login-url "/login?next={next}" \
  --approve-webhook http://127.0.0.1:3000/internal/tapgrant-approve
```

Put Nginx `auth_request` (or Caddy `forward_auth`) in front of `/oauth/`:

```nginx
# Internal subrequest on your existing Go/Rust/PHP app:
# Reads the browser's normal session cookie and ALWAYS returns 200:
#   - logged in  -> X-User-Id: <user_id>, X-User-Name: <display_name>
#   - logged out -> empty headers (so tapgrant consumes ?c= first, then 303s to /login?next=%2Foauth%2Fconnect)
location = /internal/auth-check {
    internal;
    proxy_pass http://127.0.0.1:3000/internal/auth-check;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_set_header Cookie $http_cookie;
}

# Browser approval endpoint: inject verified user identity from auth_request
location = /oauth/connect {
    auth_request /internal/auth-check;
    auth_request_set $tapgrant_person $upstream_http_x_user_id;
    auth_request_set $tapgrant_name   $upstream_http_x_user_name;

    # SECURITY CRITICAL: overwrite any client-supplied headers so external callers cannot spoof identity!
    proxy_set_header X-Tapgrant-Person      $tapgrant_person;
    proxy_set_header X-Tapgrant-Person-Name $tapgrant_name;
    proxy_pass http://127.0.0.1:8080;
}

# Agent endpoints (/oauth/device and /oauth/token): no user session, strip identity headers
location ~ ^/oauth/(device|token)$ {
    proxy_set_header X-Tapgrant-Person      "";
    proxy_set_header X-Tapgrant-Person-Name "";
    proxy_pass http://127.0.0.1:8080;
}
```

> **Security note (reverse proxy):** Your reverse proxy **must always strip or overwrite `X-Tapgrant-Person` and `X-Tapgrant-Person-Name`** on every inbound request from the internet, and port `8080` must only listen on `127.0.0.1` / an internal Docker network. Never expose the sidecar directly when relying on proxy identity headers. *(With Caddy, use `forward_auth` with `copy_headers X-Tapgrant-Person X-Tapgrant-Person-Name` and `header_up -X-Tapgrant-Person` on agent routes.)*

When the user taps **Allow**, the sidecar `POST`s JSON to `--approve-webhook`:

```json
{
  "device_hash": "a1b2c3...",
  "person_id": "user_42",
  "client_id": "agent-cli",
  "scope": "read write",
  "resource": "https://app.example/mcp",
  "purpose": "connect",
  "summary": null,
  "effects": []
}
```

Your backend mints its normal token for `person_id` and responds with `200 OK` JSON (e.g. `{"access_token": "myapp_...", "token_type": "Bearer"}`), which `tapgrant` delivers once to the polling agent.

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

## Effects and step-up approval

`tapgrant` focuses on human-readable approval rather than opaque `scope` strings. Pass structured **effects** so the consent page shows concrete consequences instead of raw scope names. Each effect carries a reversibility rank:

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

## Exact action binding

Step-up approvals can be bound to **one exact immutable action** — not just an intention. An `ActionDescriptor` captures the security-relevant shape of the action; it is canonicalized (RFC 8785 compatible subset) and SHA-256 digested identically in Python and TypeScript, and the human's approval is bound to that digest:

```python
from tapgrant import ActionDescriptor, consume, payload_sha256, start

action = ActionDescriptor(
    action_id="app_123_send",
    action_type="application",
    operation="send",
    client_id="cli_1",
    resource="https://example.com/mcp",
    target="acme.example",                       # recipient is bound
    parameters={"document": "cv.pdf", "amount_minor": 0, "currency": "EUR"},
    payload_digest=payload_sha256(open("cv.pdf", "rb").read()),  # never the raw payload
    effects=["sent"],
    created_at=int(time.time()),
    expires_at=int(time.time()) + 300,
)

device_code, link, response = start(
    store, Policy.step_up(),
    client_id="cli_1", scope="sent", resource="https://example.com/mcp",
    verification_uri="https://example.com/oauth/connect",
    effects=[effects[1]], purpose="step_up",
    summary="Send the application to Acme?",
    action=action,
)
# ... human approves on their phone ...

result = consume(store, device_code, "cli_1", action=action)
# Approved        -> execute exactly this action, exactly once
# ActionMismatch  -> the action changed after approval: DO NOT execute; request a fresh approval
# Expired/Denied/InvalidGrant -> do not execute
```

Changing the recipient, document, amount, operation or any bound parameter changes the digest, so `consume` fails closed (`ActionMismatch`) and the mutated action can never ride on the old approval. Descriptors reject floats (use integer minor units + ISO 4217 currency strings for money), and sessions started **without** an action behave exactly as before. See [`docs/adr/0001-action-binding.md`](docs/adr/0001-action-binding.md) for the authorization/execution boundary and distributed/idempotency limitations.

## Approval receipts

Every authorization decision can produce a portable, machine-readable **receipt** — versioned, canonically serialized (byte-identical in Python and TypeScript), optionally HMAC-SHA256 signed via a pluggable provider:

```python
from tapgrant import HmacSha256Provider, approver_reference_for, issue_receipt, verify_receipt

receipt = issue_receipt(
    result.session, "approved",  # also: "denied", "cancelled"
    approver_reference=approver_reference_for(person_id),  # opaque, never the raw id
    correlation_id="req-9f27",  # join your execution logs to this decision
    provider=HmacSha256Provider(signing_key),  # optional
)
assert verify_receipt(receipt.to_dict(), HmacSha256Provider(verification_key))
```

Receipts bind to the exact approved action via `action_digest` (see above) and contain no tokens, secrets or raw personal data. They record **authorization decisions only** — they do not prove execution and provide no non-repudiation; see [`docs/adr/0002-approval-receipts.md`](docs/adr/0002-approval-receipts.md) for the full trust model.

## Approval previews

Attach a structured **preview** so users see exactly what they approve — with application-verified fields visually separated from unverified agent-provided text, safe escaping of all untrusted content, size caps with explicit truncation notes, and optional redaction:

```python
from tapgrant import ApprovalPreview, FieldChange, Attachment, start

preview = ApprovalPreview(
    title="Bewerbung an Acme senden",
    target="jobs@acme.example",
    external_disclosure=True,
    changes=[FieldChange(field="status", change="modified", before="draft", after="sent")],
    attachments=[Attachment(name="cv.pdf", content_type="application/pdf", size_bytes=102400)],
    consequences=["Wird als gesendet markiert"],
    declared={"agent_note": "Sieht gut aus!"},  # rendered as "not verified"
)
start(..., action=action, preview=preview)  # digest consistency enforced
```

Money uses integer minor units plus an ISO 4217 currency (no floats): `amount_minor=5000, currency="EUR"` renders as `50,00 EUR`. `preview.redact(["target", "amount"])` returns a redacted copy to apply server-side.

Reference preview payloads for the five canonical scenarios:

1. **Send an email** — `target` = recipient, `attachments` = file metadata, `external_disclosure=True`.
2. **Submit a job application** — `changes`: `status: draft → sent`; `declared`: agent's cover-letter summary (unverified).
3. **Modify a database record** — `changes`: added/modified/removed fields with before/after values.
4. **Delete a resource** — `changes`: `removed` entries; `consequences` state the irreversibility.
5. **Approve a payment** — `amount_minor` + `currency`, `target` = payee, `external_disclosure` as applicable.

See [`docs/adr/0003-approval-previews.md`](docs/adr/0003-approval-previews.md).

## Optional governance helpers

Python and TypeScript also include opt-in helpers for delegated approval,
N-of-M quorum decisions, and integer-unit authorization budgets. They remain
application-owned extensions: authenticate identities, persist state
atomically where needed, and consume the bound TapGrant action before
execution. See the [authorization extensions guide](docs/authorization-extensions.md)
and ADRs [0007](docs/adr/0007-delegated-approval.md),
[0008](docs/adr/0008-multi-party-approval.md), and
[0009](docs/adr/0009-authorization-budgets.md).

## Ask the human a question

Besides yes/no approval, an agent can send a structured question (`ask`): either 2–10 labelled `options` (optionally `multi_select`) or `free_text`, plus an optional `context`. The human answers on the same protected page (seat cookie, compare code, login). The agent polls `/token` and gets the answer exactly once.

```python
resp = tapgrant.serve("POST", "/oauth/device", {}, {"Content-Type": "application/json"}, json.dumps({
    "client_id": "agent-1", "scope": "ask", "resource": "https://api.example",
    "ask": {"question": "Deploy to which environment?", "context": "Release 1.2",
            "options": [{"id": "staging", "label": "Staging"}, {"id": "prod", "label": "Production"}]},
}).encode())
# human taps an option; the agent then polls POST /oauth/token:
# 200 {"status": "answered", "state": "answered", "answer": {"selected": ["prod"]}, "answered_at": 1700000000}
# free text answers look like {"text": "..."}; "I won't answer" -> access_denied; no answer -> expired_token
```

Limits (question 280, context 500, option label 100, free text 2000 characters) live in `spec/protocol.json`; oversized or unknown answers are rejected server-side and the session stays waiting. A second fetch returns `invalid_grant`. In core code use `core.start(..., ask=AskSpec(...))` and `core.answer(...)` (TypeScript: `startDevice({ ask })`, `answer()`).

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/oauth/device` | Start a device session |
| `GET`  | `/oauth/connect?c=<link_secret>` | Redeem the single-use link for a browser seat |
| `GET`  | `/oauth/connect` | Show the approval page |
| `POST` | `/oauth/connect` | Human approves, denies or answers (`choice=yes\|no\|answer`) |
| `POST` | `/oauth/token` | Device polls for the result |

## Using tapgrant from TypeScript, Go, Rust, PHP, or other languages

The wire protocol is plain HTTP — standard `application/x-www-form-urlencoded` requests and JSON responses (RFC 8628 plus a single-use link and browser seat cookie) — so any language works out of the box:

- **Server side:** use the Python package, the zero-dependency TypeScript package in [`ts/`](ts/), or the standalone `tapgrant serve` / Docker HTTP sidecar above.
- **Client / Agent side:** any CLI, bot, or backend starts the flow with `POST /oauth/device` and polls `POST /oauth/token`:

#### TypeScript (`fetch`)

```ts
const base = "https://app.example/oauth";

const start = await fetch(`${base}/device`, {
  method: "POST",
  body: new URLSearchParams({
    client_id: "agent-cli",
    scope: "read apply",
    resource: "https://app.example/mcp",
  }),
}).then((r) => r.json());

console.log(`Open once: ${start.verification_uri_complete}`);
if (start.user_code) console.log(`Compare code: ${start.user_code}`);

let intervalMs = (start.interval ?? 5) * 1000;
while (true) {
  await new Promise((r) => setTimeout(r, intervalMs));
  const res = await fetch(`${base}/token`, {
    method: "POST",
    body: new URLSearchParams({ device_code: start.device_code, client_id: "agent-cli" }),
  });
  const data = await res.json();
  if (res.status === 200) { console.log("Connected:", data.access_token); break; }
  if (data.error === "slow_down") { intervalMs += 5000; continue; }
  if (data.error !== "authorization_pending") throw new Error(data.error);
}
```

#### Go (`net/http`)

```go
base := "https://app.example/oauth"

resp, err := http.PostForm(base+"/device", url.Values{
    "client_id": {"agent-cli"},
    "scope":     {"read apply"},
    "resource":  {"https://app.example/mcp"},
})
if err != nil {
    return err
}
defer resp.Body.Close()

var start struct {
    DeviceCode string `json:"device_code"`
    UserCode   string `json:"user_code"`
    URI        string `json:"verification_uri_complete"`
    Interval   int    `json:"interval"`
}
_ = json.NewDecoder(resp.Body).Decode(&start)
fmt.Printf("Open once: %s\nCompare code: %s\n", start.URI, start.UserCode)

wait := time.Duration(start.Interval) * time.Second
for {
    time.Sleep(wait)
    r, err := http.PostForm(base+"/token", url.Values{
        "device_code": {start.DeviceCode},
        "client_id":   {"agent-cli"},
    })
    if err != nil {
        return err
    }
    var body map[string]any
    _ = json.NewDecoder(r.Body).Decode(&body)
    r.Body.Close()

    if r.StatusCode == http.StatusOK {
        fmt.Println("Connected:", body["access_token"])
        break
    }
    if body["error"] == "slow_down" {
        wait += 5 * time.Second
    } else if body["error"] != "authorization_pending" {
        return fmt.Errorf("device flow failed: %v", body["error"])
    }
}
```

#### Rust (`reqwest`)

```rust
let client = reqwest::Client::new();
let base = "https://app.example/oauth";

let start: serde_json::Value = client
    .post(format!("{base}/device"))
    .form(&[
        ("client_id", "agent-cli"),
        ("scope", "read apply"),
        ("resource", "https://app.example/mcp"),
    ])
    .send().await?
    .json().await?;

println!("Open once: {}", start["verification_uri_complete"].as_str().unwrap_or(""));
if let Some(code) = start["user_code"].as_str() {
    println!("Compare code: {code}");
}

let device_code = start["device_code"].as_str().unwrap();
let mut wait = std::time::Duration::from_secs(start["interval"].as_u64().unwrap_or(5));
loop {
    tokio::time::sleep(wait).await;
    let res = client
        .post(format!("{base}/token"))
        .form(&[("device_code", device_code), ("client_id", "agent-cli")])
        .send().await?;
    let status = res.status();
    let data: serde_json::Value = res.json().await?;
    if status == reqwest::StatusCode::OK {
        println!("Connected: {}", data["access_token"]);
        break;
    }
    match data["error"].as_str() {
        Some("authorization_pending") => continue,
        Some("slow_down") => wait += std::time::Duration::from_secs(5),
        other => anyhow::bail!("device flow failed: {other:?}"),
    }
}
```

#### PHP (`curl_init` — standard library, zero dependencies)

```php
<?php
$base = 'https://app.example/oauth';

$postForm = static function (string $url, array $fields): array {
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_POST           => true,
        CURLOPT_POSTFIELDS     => http_build_query($fields),
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_HTTPHEADER     => ['Accept: application/json'],
    ]);
    $raw    = curl_exec($ch);
    $status = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    return [$status, json_decode($raw ?: '{}', true) ?? []];
};

[, $start] = $postForm("$base/device", [
    'client_id' => 'agent-cli',
    'scope'     => 'read apply',
    'resource'  => 'https://app.example/mcp',
]);

echo "Open once: {$start['verification_uri_complete']}\n";
if (!empty($start['user_code'])) {
    echo "Compare code: {$start['user_code']}\n";
}

$interval = (int) ($start['interval'] ?? 5);
while (true) {
    sleep($interval);
    [$status, $data] = $postForm("$base/token", [
        'device_code' => $start['device_code'],
        'client_id'   => 'agent-cli',
    ]);
    if ($status === 200) {
        echo "Connected: {$data['access_token']}\n";
        break;
    }
    if (($data['error'] ?? '') === 'slow_down') {
        $interval += 5;
        continue;
    }
    if (($data['error'] ?? '') !== 'authorization_pending') {
        throw new RuntimeException('Device flow failed: ' . ($data['error'] ?? 'unknown'));
    }
}
```

### Implementing natively in another language (verified by `spec/conformance.json`)

Want a native Go, Rust, or PHP server without running the sidecar? Start from [`spec/protocol.json`](spec/protocol.json) and validate your implementation against the 21 scenarios in [`spec/conformance.json`](spec/conformance.json). Expose the **3 core endpoints**:

1. `POST /oauth/device` — mint `device_code`, `link_secret`, and optional `user_code`; store the session in `waiting` state and return the RFC 8628 JSON payload.
2. `GET` / `POST /oauth/connect` — redeem `?c=<link_secret>` into a browser seat cookie, render the approval page (showing the compare code and human-readable `R`/`C`/`I` effects), and record `approved` (with your app's token payload) or `denied`.
3. `POST /oauth/token` — let the device poll for `authorization_pending` (`202`), `slow_down` (`429`), `access_denied` / `expired_token` / `invalid_grant` (`400`), or the approved token payload (`200`).

Preserve these **4 data invariants** so your native implementation keeps the same security guarantees:

1. **SHA-256 hashing**: store only `SHA-256(device_code)`, `SHA-256(link_secret)`, and `SHA-256(seat)` in your database — never raw secrets.
2. **Atomic single-use link consumption**: `GET /oauth/connect?c=<link_secret>` must verify `state = waiting`, `until > now`, clear `link_hash`, and write `seat_hash` inside one atomic transaction (returning `410 Gone` to any replay or concurrent race).
3. **Seat cookie binding**: respond to `?c=...` with `303 See Other` to `/oauth/connect`, `Referrer-Policy: no-referrer`, and `Set-Cookie: tapgrant_seat=<seat>; HttpOnly; Secure; SameSite=Lax` so the secret leaves the URL immediately and only that browser can submit `POST /oauth/connect`.
4. **Atomic poll consumption**: `POST /oauth/token` must compare `client_id` in constant time, enforce `interval` (increasing it on `slow_down`), and atomically delete the session row on `approved`, `denied`, or `expired` so tokens are delivered at most once.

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
- `DeviceStore` protocol — bring your own database (SQLite, PostgreSQL, Redis, or any existing `oauth_devices` table).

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
# Verify generated Python & TypeScript spec modules match spec/protocol.json
python scripts/codegen.py --check

# Run Python lint + unit, HTTP, sidecar, and conformance tests
ruff check .
python -m pytest tests/ -q

# Run zero-dependency TypeScript conformance & HTTP tests (Node 22+, no npm install)
node --experimental-strip-types --test ts/test/conformance.test.ts
```

## License

MIT
