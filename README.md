# tapgrant

Plug-and-play [OAuth 2.0 Device Authorization Grant](https://tools.ietf.org/html/rfc8628) (RFC 8628) with a bound, single-use verification link instead of typed user codes.

The assistant runs on a device without a browser. The human has a browser. `tapgrant` connects them with one link and one confirmation click.

![tapgrant in action](docs/demo.gif)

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
    participant A as Agent / CLI
    participant S as Server (tapgrant)
    participant P as Human phone (1 tap)

    A->>S: POST /oauth/device<br/>client_id, scope, resource
    S-->>A: device_code, user_code, verification_uri_complete, interval

    Note over A,P: Agent shows 1-use link + compare code (e.g. K7M9-P4Q2)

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

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/oauth/device` | Start a device session |
| `GET`  | `/oauth/connect?c=<link_secret>` | Redeem the single-use link for a browser seat |
| `GET`  | `/oauth/connect` | Show the approval page |
| `POST` | `/oauth/connect` | Human approves or denies |
| `POST` | `/oauth/token` | Device polls for the result |

## Using tapgrant from TypeScript, Go, Rust, PHP, or other languages

The wire protocol is plain HTTP — standard `application/x-www-form-urlencoded` requests and JSON responses (RFC 8628 plus a single-use link and browser seat cookie) — so any language works out of the box. You have two options:

### Option A: Call a `tapgrant` HTTP sidecar (or any `tapgrant`-powered server)

Run `tapgrant` behind FastAPI/Uvicorn as a tiny auth sidecar (or call an existing `tapgrant` server directly). Any CLI, agent, or backend starts the flow with `POST /oauth/device` and polls `POST /oauth/token`:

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

### Option B: Implement the protocol directly (~400 lines in any language)

Because `tapgrant` has no framework magic, you can also port the server side natively into Go, TypeScript, Rust, or PHP in ~400 lines. Expose the **3 core endpoints**:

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
