# tapgrant

Plug-and-play [OAuth 2.0 Device Authorization Grant](https://tools.ietf.org/html/rfc8628) (RFC 8628) mit gebundenem, einmaligem Link statt getippter Codes.

## Idee

Ein Gerät (Assistant, CLI, TV) fragt nach Zugriff. Der Server gibt einen einmaligen Link und einen kurzen Code zurück. Das Gerät zeigt beides der Person. Die Person öffnet den Link im Browser, vergleicht den Code und tippt **Ja**. Das Gerät polled `/oauth/token` und bekommt seine Antwort.

Der Code wird **nicht eingegeben**, sondern nur verglichen. Der Link funktioniert nur einmal und wird an den ersten Browser gebunden.

## Installation

```bash
pip install tapgrant
```

Mit FastAPI-Router:

```bash
pip install tapgrant[fastapi]
```

## Schnellstart

```python
from fastapi import FastAPI
from tapgrant import TapGrant, SQLiteStore, Policy
import sqlite3

app = FastAPI()

def issue_tokens(session):
    # Deine Token-Logik
    return {"access_token": "tpo_xxx", "refresh_token": "tpr_xxx"}

def who_is_logged_in(headers):
    # Gib (person_id, person_data) oder None zurück
    return ("p1", {"name": "Sam"})

tg = TapGrant(
    store=SQLiteStore(sqlite3.connect("app.db")),
    policy=Policy.single_use_link(),
    verification_uri="https://example.com/oauth/connect",
    on_approved=issue_tokens,
    get_person=who_is_logged_in,
)

app.include_router(tg.router, prefix="/oauth")
```

## Endpunkte

- `POST /oauth/device` – Startet den Flow
- `GET /oauth/connect?c=...` – Einmaliger Link, tauscht gegen Cookie
- `GET /oauth/connect` – Zeigt die Ja/Nein-Seite
- `POST /oauth/connect` – Person entscheidet
- `POST /oauth/token` – Gerät polled das Ergebnis

## Agent-Anweisungen generieren

tapgrant liefert die Texte, die du in deine `llms.txt` einbaust:

```python
from tapgrant import guide

section = guide.llms_txt_section(
    app_name="MyApp",
    base_url="https://example.com",
    resource="https://example.com/api",
    scope="read",
)
print(section)
```

Oder nur den JSON-Hint für den Body einer 401:

```python
hint = guide.hint("https://example.com")
```

Die App muss diese Texte selbst ausliefern (z. B. unter `/llms.txt` oder in einem 401-Body). tapgrant weiß nicht, welche Tools die App hat – es liefert nur den OAuth-Flow-Teil.

## Sicherheit

- `device_code` und Link-Geheimnis werden nur als Hash gespeichert.
- Der Link funktioniert einmal (`Policy.link_mode="single_use"`).
- Der Browser bekommt ein HttpOnly-Cookie (`SameSite=Lax`).
- Das Gerät muss im richtigen Interval pollen; zu frühe Anfragen verlängern das Interval (`slow_down`).

### Threat Model

Diese Variante verhindert **Code-Eingabe-Phishing**. Sie verhindert **nicht** Link-Phishing oder Social Engineering ("Klicke hier"). Sie schützt auch nicht vor einem kompromittierten Gerät, das den Link anzeigt.

## Lizenz

MIT
