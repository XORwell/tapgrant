"""Default HTML pages for tapgrant."""

from __future__ import annotations

import html

from .models import DeviceSession


def _escape(value: str) -> str:
    return html.escape(str(value))


def default_page(
    session: DeviceSession,
    person_id: str | None,
    person_data: dict,
    code_mode: str = "compare_only",
) -> str:
    name = person_data.get("name") if person_data else None
    greeting = f"<p>Hallo {_escape(name)}</p>" if name else ""

    if code_mode == "none":
        code_block = ""
    elif code_mode == "type_in":
        code_block = f"""<p>Gib den Code ein, den dein Gerät anzeigt:</p>
<p><input name="user_code" autocomplete="off" placeholder="XXX-XXX" style="font: inherit; letter-spacing: .2rem; text-transform: uppercase; padding: .5rem;"></p>"""
    else:
        code_block = f"<p>Code bei deinem Gerät: <strong>{_escape(session.user_code)}</strong></p>"

    return f"""<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Zugriff erlauben</title>
<style>
body {{ font: 1.1rem/1.4 system-ui, sans-serif; max-width: 34rem; margin: 1rem auto; padding: 0 1rem; }}
button {{ font: inherit; padding: .7rem 1.5rem; margin-right: .5rem; border-radius: .4rem; border: 2px solid #333; background: #fff; cursor: pointer; }}
button.yes {{ background: #1d6b3a; color: #fff; border-color: #1d6b3a; }}
.chip {{ display: inline-block; background: #e3efe6; color: #14532d; border-radius: 1rem; padding: .2rem .75rem; margin: .1rem; }}
input {{ font: inherit; }}
</style>
</head>
<body>
<h1>{_escape(session.client_id)} möchte zugreifen</h1>
{greeting}
{code_block}
<p>Scope: <code>{_escape(session.scope)}</code></p>
<p>Nur bestätigen, wenn du das gerade selbst gestartet hast.</p>
<form method="post" action="/oauth/connect">
<button class="yes" name="choice" value="yes">Ja, erlauben</button>
<button name="choice" value="no">Nein</button>
</form>
</body>
</html>"""


def open_link_page(verification_uri: str) -> str:
    return f"""<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Link öffnen</title></head>
<body><p>Öffne den Link von deinem Gerät: <code>{_escape(verification_uri)}?c=...</code></p></body>
</html>"""


def needs_login_page(verification_uri: str) -> str:
    return f"""<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Anmeldung nötig</title></head>
<body><p>Bitte melde dich an, um den Zugriff zu bestätigen.</p></body>
</html>"""


def approved_page(session: DeviceSession) -> str:
    return f"""<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Verbunden</title></head>
<body><h1>Verbunden</h1><p>{_escape(session.client_id)} hat jetzt Zugriff auf <code>{_escape(session.scope)}</code>.</p></body>
</html>"""


def denied_page() -> str:
    return """<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Abgelehnt</title></head>
<body><h1>Abgelehnt</h1><p>Der Zugriff wurde nicht erlaubt.</p></body>
</html>"""
