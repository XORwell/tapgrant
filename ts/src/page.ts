/**
 * Default HTML approval pages for TapGrant.
 * All dynamic values are strictly HTML-escaped to prevent XSS.
 */

import { REV_LABELS, type RevRank } from "./spec.ts";
import {
  getSessionAsk,
  getSessionEffects,
  getSessionPurpose,
  getSessionSummary,
  type DeviceSession,
  type Effect,
  type PageDetails,
} from "./models.ts";
import { PreviewError, previewFromDict, renderPreviewHtml } from "./preview.ts";
import { IdentityError, identityFromDict } from "./identity.ts";

function renderPreviewBlock(session: DeviceSession): string {
  const raw = session.meta["preview"];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return "";
  }
  try {
    return renderPreviewHtml(previewFromDict(raw), escapeHtml);
  } catch (error) {
    if (error instanceof PreviewError) {
      return "";
    }
    throw error;
  }
}

function renderIdentityBlock(session: DeviceSession): string {
  const action = session.meta["action"];
  const raw = typeof action === "object" && action !== null && !Array.isArray(action)
    ? (action as Record<string, unknown>)["identity"]
    : undefined;
  if (raw === undefined || raw === null) return "";
  let identity;
  try {
    identity = identityFromDict(raw);
  } catch (error) {
    if (error instanceof IdentityError) return "";
    throw error;
  }
  const labels: [string, keyof typeof identity][] = [
    ["Agent ID", "agent_id"],
    ["Agent name", "agent_name"],
    ["Agent version", "agent_version"],
    ["Agent provider", "agent_provider"],
    ["Client ID", "client_id"],
    ["Instance ID", "instance_id"],
    ["Initiating user", "initiating_user"],
    ["Delegation chain", "delegation_chain"],
  ];
  const rows = labels.flatMap(([label, key]) => {
    const value = identity[key];
    if (value === undefined) return [];
    const text = Array.isArray(value) ? value.join(" → ") : value;
    return [`<dt>${label}</dt><dd>${escapeHtml(text)}</dd>`];
  });
  const assurance = identity.identity_assurance === "authenticated"
    ? "Authenticated (asserted by the application; not independently verified by TapGrant)"
    : "Self-declared";
  return (
    '<section class="identity"><h2>Agent identity</h2>' +
    '<div class="declared"><strong>Session context</strong>' +
    `<p>Bound client from authorization request: ${escapeHtml(session.clientId)}</p></div>` +
    '<h3>Agent-provided metadata</h3>' +
    '<p class="soft">Identity metadata supplied by the application; verify it with the application if needed.</p><dl>' +
    rows.join("") +
    `<dt>Assurance</dt><dd>${escapeHtml(assurance)}</dd></dl></section>`
  );
}

/**
 * Escape HTML special characters for safe interpolation in text and attributes.
 */
export function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function renderEffectsBlock(effects: Effect[]): string {
  if (effects.length === 0) {
    return "";
  }
  const order: readonly RevRank[] = ["I", "C", "R"];
  const groups: Record<RevRank, Effect[]> = { I: [], C: [], R: [] };
  for (const effect of effects) {
    groups[effect.rev].push(effect);
  }
  const parts: string[] = ['<ul class="effects">'];
  for (const rank of order) {
    for (const effect of groups[rank]) {
      const irreversible = rank === "I" ? ' class="irreversible"' : "";
      const desc = effect.description
        ? `<br><span class="soft">${escapeHtml(effect.description)}</span>`
        : "";
      parts.push(
        `<li${irreversible}><strong>${escapeHtml(effect.title)}</strong>` +
          ` <span class="rank rank-${rank}">${rank}</span>` +
          `<br><span class="soft">${escapeHtml(REV_LABELS[rank])}</span>${desc}</li>`,
      );
    }
  }
  parts.push("</ul>");
  return parts.join("\n");
}

/**
 * Render the default approval page showing action title, R/C/I consequence badges,
 * user code (compare or type-in), and Approve/Deny POST form.
 */
export function renderApprovalPage(details: PageDetails): string {
  const { session, personData, codeMode } = details;
  const formAction = details.formAction ?? "/connect";
  const rawName = personData["name"];
  const name = typeof rawName === "string" && rawName.length > 0 ? rawName : null;
  const greeting = name ? `<p>Hallo ${escapeHtml(name)}</p>` : "";

  const effects = getSessionEffects(session);
  const purpose = getSessionPurpose(session);
  const summary = getSessionSummary(session);

  let codeBlock = "";
  let formCodeBlock = "";
  if (codeMode === "type_in") {
    formCodeBlock =
      `<p>Gib den Code ein, den dein Gerät anzeigt:</p>\n` +
      `<p><input name="user_code" autocomplete="off" placeholder="XXX-XXX" style="font: inherit; letter-spacing: .2rem; text-transform: uppercase; padding: .5rem;"></p>`;
  } else if (codeMode !== "none") {
    codeBlock = `<p>Code bei deinem Gerät: <strong>${escapeHtml(session.userCode)}</strong></p>`;
  }

  let title: string;
  let lead: string;
  let yesLabel: string;
  let bodyEffects: string;

  if (purpose === "step_up") {
    title = "Diese Aktion erlauben";
    lead = summary
      ? `<p>${escapeHtml(summary)}</p>`
      : "<p>Eine Aktion braucht dein Ja. Sie lässt sich danach nicht zurücknehmen.</p>";
    yesLabel = "Ja, diese Aktion erlauben";
    bodyEffects =
      renderEffectsBlock(effects) || `<p>Scope: <code>${escapeHtml(session.scope)}</code></p>`;
  } else {
    title = `${escapeHtml(session.clientId)} möchte zugreifen`;
    lead = summary ? `<p>${escapeHtml(summary)}</p>` : "";
    yesLabel = "Ja, erlauben";
    bodyEffects =
      effects.length > 0
        ? renderEffectsBlock(effects)
        : `<p>Scope: <code>${escapeHtml(session.scope)}</code></p>`;
  }

  const ask = getSessionAsk(session);
  let askForm = "";
  let previewBlock = renderPreviewBlock(session);
  let identityBlock = renderIdentityBlock(session);
  let yesButton = `<button class="yes" name="choice" value="yes">${escapeHtml(yesLabel)}</button>`;
  let noButton = '<button name="choice" value="no">Nein</button>';
  if (ask) {
    title = "Eine Frage an dich";
    lead = "";
    bodyEffects = "";
    previewBlock = "";
    identityBlock = "";
    const askContext = ask.context ? `<p class="soft">${escapeHtml(ask.context)}</p>` : "";
    let field: string;
    if (ask.free_text) {
      field =
        '<p><textarea name="text" rows="5" maxlength="2000" required style="font: inherit; width: 100%;"></textarea></p>';
    } else {
      const kind = ask.multi_select ? "checkbox" : "radio";
      const required = ask.multi_select ? "" : " required";
      field =
        "<p>" +
        ask.options
          .map(
            (o) =>
              `<label><input type="${kind}" name="selected" value="${escapeHtml(o.id)}"${required}> ${escapeHtml(o.label)}</label>`,
          )
          .join("<br>") +
        "</p>";
    }
    askForm = `<h2>${escapeHtml(ask.question)}</h2>${askContext}${field}`;
    yesButton = '<button class="yes" name="choice" value="answer">Antworten</button>';
    noButton = '<button name="choice" value="no" formnovalidate>Nicht beantworten</button>';
  }
  const pageTitle = purpose === "step_up" || ask ? title : "Zugriff erlauben";

  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>${pageTitle}</title>
<style>
body { font: 1.1rem/1.4 system-ui, sans-serif; max-width: 34rem; margin: 1rem auto; padding: 0 1rem; }
button { font: inherit; padding: .7rem 1.5rem; margin-right: .5rem; border-radius: .4rem; border: 2px solid #333; background: #fff; cursor: pointer; }
button.yes { background: #1d6b3a; color: #fff; border-color: #1d6b3a; }
.soft { color: #555; font-size: .95rem; }
.effects { list-style: none; padding: 0; }
.effects li { border: 1px solid #ddd; border-radius: .5rem; padding: .7rem .9rem; margin: .5rem 0; }
.effects li.irreversible { border-color: #b45309; background: #fffbeb; }
.rank { display: inline-block; font-size: .75rem; font-weight: 700; border-radius: .3rem; padding: .1rem .4rem; margin-left: .3rem; }
.rank-R { background: #e3efe6; color: #14532d; }
.rank-C { background: #e0e7ff; color: #312e81; }
.rank-I { background: #ffedd5; color: #9a3412; }
input { font: inherit; }
.preview { border: 1px solid #ddd; border-radius: .5rem; padding: .7rem .9rem; margin: .5rem 0; }
.preview h2 { font-size: 1.05rem; margin: .2rem 0 .6rem; }
.preview .diff { border-collapse: collapse; width: 100%; font-size: .95rem; }
.preview .diff td, .preview .diff th { border: 1px solid #eee; padding: .3rem .5rem; text-align: left; vertical-align: top; }
.badge { display: inline-block; font-size: .75rem; font-weight: 700; border-radius: .3rem; padding: .1rem .4rem; }
.badge-added { background: #e3efe6; color: #14532d; }
.badge-modified { background: #e0e7ff; color: #312e81; }
.badge-removed { background: #fee2e2; color: #991b1b; }
.preview .disclosure { color: #9a3412; }
.preview .truncated { color: #555; font-size: .9rem; font-style: italic; }
.preview .declared { margin-top: .5rem; }
.identity { border: 1px solid #ddd; border-radius: .5rem; padding: .7rem .9rem; margin: .5rem 0; }
.identity h2 { font-size: 1.05rem; margin: .2rem 0 .6rem; }
.identity dl { display: grid; grid-template-columns: max-content 1fr; gap: .25rem .7rem; margin: 0; }
.identity dt { font-weight: 700; }
.identity dd { margin: 0; overflow-wrap: anywhere; }
</style>
</head>
<body>
<h1>${title}</h1>
${greeting}
${lead}
${previewBlock}
${identityBlock}
${codeBlock}
${bodyEffects}
<p>Nur bestätigen, wenn du das gerade selbst gestartet hast.</p>
<form method="post" action="${escapeHtml(formAction)}">
${askForm}
${formCodeBlock}
${yesButton}
${noButton}
</form>
</body>
</html>`;
}

export function renderOpenLinkPage(verificationUri: string): string {
  return `<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>Link öffnen</title></head>
<body><p>Öffne den Link von deinem Gerät: <code>${escapeHtml(verificationUri)}?c=...</code></p></body>
</html>`;
}

export function renderNeedsLoginPage(_verificationUri: string): string {
  return `<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>Anmeldung nötig</title></head>
<body><p>Bitte melde dich an, um den Zugriff zu bestätigen.</p></body>
</html>`;
}

export function renderApprovedPage(session: DeviceSession): string {
  if (getSessionAsk(session) !== null) {
    return `<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>Beantwortet</title></head>
<body><h1>Beantwortet</h1><p>Deine Antwort wurde übermittelt.</p></body>
</html>`;
  }
  const purpose = getSessionPurpose(session);
  const heading = purpose === "step_up" ? "Erlaubt" : "Verbunden";
  const body =
    purpose === "step_up"
      ? "<p>Die Aktion ist freigegeben. Dein Assistent merkt es von selbst.</p>"
      : `<p>${escapeHtml(session.clientId)} hat jetzt Zugriff auf <code>${escapeHtml(session.scope)}</code>.</p>`;
  return `<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>${heading}</title></head>
<body><h1>${heading}</h1>${body}</body>
</html>`;
}

export function renderDeniedPage(): string {
  return `<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>Abgelehnt</title></head>
<body><h1>Abgelehnt</h1><p>Der Zugriff wurde nicht erlaubt.</p></body>
</html>`;
}
