"""Default HTML pages for tapgrant."""

from __future__ import annotations

import html

from .identity import IdentityError, IdentityMetadata
from .models import REV_LABELS, DeviceSession, Effect
from .preview import ApprovalPreview, PreviewError, render_preview_html


def _escape(value: str) -> str:
    return html.escape(str(value))


def _preview_block(session: DeviceSession) -> str:
    raw = session.meta.get("preview")
    if not isinstance(raw, dict):
        return ""
    try:
        preview = ApprovalPreview.from_dict(raw)
    except PreviewError:
        return ""
    return render_preview_html(preview, _escape)


def _effects_block(effects: list[Effect]) -> str:
    if not effects:
        return ""
    order = ("I", "C", "R")
    groups: dict[str, list[Effect]] = {rank: [] for rank in order}
    for effect in effects:
        groups.setdefault(effect.rev, []).append(effect)
    parts = ['<ul class="effects">']
    for rank in order:
        for effect in groups.get(rank, []):
            irreversible = ' class="irreversible"' if rank == "I" else ""
            desc = f'<br><span class="soft">{_escape(effect.description)}</span>' if effect.description else ""
            parts.append(
                f"<li{irreversible}><strong>{_escape(effect.title)}</strong>"
                f' <span class="rank rank-{rank}">{rank}</span>'
                f'<br><span class="soft">{_escape(REV_LABELS[rank])}</span>{desc}</li>'
            )
    parts.append("</ul>")
    return "\n".join(parts)


def _identity_block(session: DeviceSession) -> str:
    action = session.meta.get("action")
    raw = action.get("identity") if isinstance(action, dict) else None
    if raw is None:
        return ""
    try:
        identity = IdentityMetadata.from_dict(raw)
    except IdentityError:
        return ""
    rows = []
    for label, field_name in (
        ("Agent ID", "agent_id"),
        ("Agent name", "agent_name"),
        ("Agent version", "agent_version"),
        ("Agent provider", "agent_provider"),
        ("Client ID", "client_id"),
        ("Instance ID", "instance_id"),
        ("Initiating user", "initiating_user"),
        ("Delegation chain", "delegation_chain"),
    ):
        value = getattr(identity, field_name)
        if value is not None:
            text = " → ".join(value) if field_name == "delegation_chain" else value
            rows.append(f"<dt>{label}</dt><dd>{_escape(text)}</dd>")
    assurance = (
        "Authenticated (asserted by the application; not independently verified by TapGrant)"
        if identity.identity_assurance == "authenticated"
        else "Self-declared"
    )
    return (
        '<section class="identity"><h2>Agent identity</h2>'
        '<div class="declared"><strong>Session context</strong>'
        f'<p>Bound client from authorization request: {_escape(session.client_id)}</p></div>'
        '<h3>Agent-provided metadata</h3>'
        '<p class="soft">Identity metadata supplied by the application; verify it with the application '
        "if needed.</p><dl>"
        + "".join(rows)
        + f'<dt>Assurance</dt><dd>{_escape(assurance)}</dd></dl></section>'
    )


def default_page(
    session: DeviceSession,
    person_id: str | None,
    person_data: dict,
    code_mode: str = "compare_only",
) -> str:
    name = person_data.get("name") if person_data else None
    greeting = f"<p>Hallo {_escape(name)}</p>" if name else ""
    effects = session.effects
    purpose = session.purpose
    summary = session.summary

    code_block = ""
    form_code_block = ""
    if code_mode == "type_in":
        form_code_block = """<p>Gib den Code ein, den dein Gerät anzeigt:</p>
<p><input name="user_code" autocomplete="off" placeholder="XXX-XXX" style="font: inherit; letter-spacing: .2rem; text-transform: uppercase; padding: .5rem;"></p>"""
    elif code_mode != "none":
        code_block = f"<p>Code bei deinem Gerät: <strong>{_escape(session.user_code)}</strong></p>"

    if purpose == "step_up":
        title = "Diese Aktion erlauben"
        lead = f"<p>{_escape(summary)}</p>" if summary else "<p>Eine Aktion braucht dein Ja. Sie lässt sich danach nicht zurücknehmen.</p>"
        yes_label = "Ja, diese Aktion erlauben"
        body_effects = _effects_block(effects) or f"<p>Scope: <code>{_escape(session.scope)}</code></p>"
    else:
        title = f"{_escape(session.client_id)} möchte zugreifen"
        lead = f"<p>{_escape(summary)}</p>" if summary else ""
        yes_label = "Ja, erlauben"
        if effects:
            body_effects = _effects_block(effects)
        else:
            body_effects = f"<p>Scope: <code>{_escape(session.scope)}</code></p>"

    preview_block = _preview_block(session)
    identity_block = _identity_block(session)

    ask = session.ask
    ask_form = ""
    if ask is not None:
        title = "Eine Frage an dich"
        lead = ""
        body_effects = ""
        preview_block = ""
        identity_block = ""
        ask_context = f'<p class="soft">{_escape(ask.context)}</p>' if ask.context else ""
        if ask.free_text:
            field_html = '<p><textarea name="text" rows="5" maxlength="2000" required style="font: inherit; width: 100%;"></textarea></p>'
        else:
            kind = "checkbox" if ask.multi_select else "radio"
            required = "" if ask.multi_select else " required"
            field_html = "<p>" + "<br>".join(
                f'<label><input type="{kind}" name="selected" value="{_escape(o.id)}"{required}> {_escape(o.label)}</label>'
                for o in ask.options
            ) + "</p>"
        ask_form = f"<h2>{_escape(ask.question)}</h2>{ask_context}{field_html}"
        yes_button = '<button class="yes" name="choice" value="answer">Antworten</button>'
        no_button = '<button name="choice" value="no" formnovalidate>Nicht beantworten</button>'
    else:
        yes_button = f'<button class="yes" name="choice" value="yes">{_escape(yes_label)}</button>'
        no_button = '<button name="choice" value="no">Nein</button>'

    return f"""<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>{title if purpose == "step_up" or ask is not None else "Zugriff erlauben"}</title>
<style>
body {{ font: 1.1rem/1.4 system-ui, sans-serif; max-width: 34rem; margin: 1rem auto; padding: 0 1rem; }}
button {{ font: inherit; padding: .7rem 1.5rem; margin-right: .5rem; border-radius: .4rem; border: 2px solid #333; background: #fff; cursor: pointer; }}
button.yes {{ background: #1d6b3a; color: #fff; border-color: #1d6b3a; }}
.soft {{ color: #555; font-size: .95rem; }}
.effects {{ list-style: none; padding: 0; }}
.effects li {{ border: 1px solid #ddd; border-radius: .5rem; padding: .7rem .9rem; margin: .5rem 0; }}
.effects li.irreversible {{ border-color: #b45309; background: #fffbeb; }}
.rank {{ display: inline-block; font-size: .75rem; font-weight: 700; border-radius: .3rem; padding: .1rem .4rem; margin-left: .3rem; }}
.rank-R {{ background: #e3efe6; color: #14532d; }}
.rank-C {{ background: #e0e7ff; color: #312e81; }}
.rank-I {{ background: #ffedd5; color: #9a3412; }}
input {{ font: inherit; }}
.preview {{ border: 1px solid #ddd; border-radius: .5rem; padding: .7rem .9rem; margin: .5rem 0; }}
.preview h2 {{ font-size: 1.05rem; margin: .2rem 0 .6rem; }}
.preview .diff {{ border-collapse: collapse; width: 100%; font-size: .95rem; }}
.preview .diff td, .preview .diff th {{ border: 1px solid #eee; padding: .3rem .5rem; text-align: left; vertical-align: top; }}
.badge {{ display: inline-block; font-size: .75rem; font-weight: 700; border-radius: .3rem; padding: .1rem .4rem; }}
.badge-added {{ background: #e3efe6; color: #14532d; }}
.badge-modified {{ background: #e0e7ff; color: #312e81; }}
.badge-removed {{ background: #fee2e2; color: #991b1b; }}
.preview .disclosure {{ color: #9a3412; }}
.preview .truncated {{ color: #555; font-size: .9rem; font-style: italic; }}
.preview .declared {{ margin-top: .5rem; }}
.identity {{ border: 1px solid #ddd; border-radius: .5rem; padding: .7rem .9rem; margin: .5rem 0; }}
.identity h2 {{ font-size: 1.05rem; margin: .2rem 0 .6rem; }}
.identity dl {{ display: grid; grid-template-columns: max-content 1fr; gap: .25rem .7rem; margin: 0; }}
.identity dt {{ font-weight: 700; }}
.identity dd {{ margin: 0; overflow-wrap: anywhere; }}
</style>
</head>
<body>
<h1>{title}</h1>
{greeting}
{lead}
{preview_block}
{identity_block}
{code_block}
{body_effects}
<p>Nur bestätigen, wenn du das gerade selbst gestartet hast.</p>
<form method="post" action="/oauth/connect">
{ask_form}
{form_code_block}
{yes_button}
{no_button}
</form>
</body>
</html>"""


def open_link_page(verification_uri: str) -> str:
    return f"""<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>Link öffnen</title></head>
<body><p>Öffne den Link von deinem Gerät: <code>{_escape(verification_uri)}?c=...</code></p></body>
</html>"""


def needs_login_page(verification_uri: str) -> str:
    return """<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>Anmeldung nötig</title></head>
<body><p>Bitte melde dich an, um den Zugriff zu bestätigen.</p></body>
</html>"""


def approved_page(session: DeviceSession) -> str:
    if session.ask is not None:
        return """<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>Beantwortet</title></head>
<body><h1>Beantwortet</h1><p>Deine Antwort wurde übermittelt.</p></body>
</html>"""
    if session.purpose == "step_up":
        body = "<p>Die Aktion ist freigegeben. Dein Assistent merkt es von selbst.</p>"
    else:
        body = f"<p>{_escape(session.client_id)} hat jetzt Zugriff auf <code>{_escape(session.scope)}</code>.</p>"
    return f"""<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>{"Erlaubt" if session.purpose == "step_up" else "Verbunden"}</title></head>
<body><h1>{"Erlaubt" if session.purpose == "step_up" else "Verbunden"}</h1>{body}</body>
</html>"""


def denied_page() -> str:
    return """<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>Abgelehnt</title></head>
<body><h1>Abgelehnt</h1><p>Der Zugriff wurde nicht erlaubt.</p></body>
</html>"""
