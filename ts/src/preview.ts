/**
 * Structured approval previews (P0-02) — TypeScript mirror of tapgrant/preview.py.
 *
 * Verified (application-computed) fields are strictly separated from declared
 * (agent-provided, unverified) fields. Rendering escapes everything and emits
 * no executable HTML. Money is integer minor units + ISO 4217 currency.
 */

import { digestsMatch } from "./action.ts";

export const PREVIEW_VERSION = 1;
export const MAX_STRING = 500;
export const MAX_CHANGES = 50;
export const MAX_ATTACHMENTS = 20;
export const MAX_CONSEQUENCES = 20;
export const MAX_DECLARED = 20;
export const REDACTED = "••• (redacted)";

const CHANGE_KINDS = ["added", "modified", "removed"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export class PreviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreviewError";
  }
}

export interface FieldChange {
  field: string;
  change: ChangeKind;
  before?: string;
  after?: string;
}

export interface Attachment {
  name: string;
  content_type?: string;
  size_bytes?: number;
}

export interface ApprovalPreview {
  title: string;
  target?: string;
  amount_minor?: number;
  currency?: string;
  external_disclosure?: boolean;
  consequences?: string[];
  changes?: FieldChange[];
  attachments?: Attachment[];
  declared?: Record<string, string>;
  action_digest?: string;
  truncated?: Record<string, number>;
  version?: number;
}

function capStr(value: unknown, maxLen: number = MAX_STRING): string {
  const text = String(value);
  return text.length <= maxLen ? text : text.slice(0, maxLen);
}

function optInt(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value)) {
    throw new PreviewError(`${name} must be an integer or null`);
  }
  return value as number;
}

export function fieldChangeFromDict(data: Record<string, unknown>): FieldChange {
  const change = data["change"];
  if (!(CHANGE_KINDS as readonly string[]).includes(change as string)) {
    throw new PreviewError(`invalid change kind: ${String(change)}`);
  }
  const out: FieldChange = {
    field: capStr(data["field"] ?? "", 200),
    change: change as ChangeKind,
  };
  if (data["before"] !== undefined && data["before"] !== null) out.before = capStr(data["before"]);
  if (data["after"] !== undefined && data["after"] !== null) out.after = capStr(data["after"]);
  return out;
}

export function attachmentFromDict(data: Record<string, unknown>): Attachment {
  const out: Attachment = {
    name: capStr(data["name"] ?? "", 200),
    content_type: capStr(data["content_type"] ?? "", 100),
  };
  const size = optInt(data["size_bytes"], "size_bytes");
  if (size !== undefined) out.size_bytes = size;
  return out;
}

function capped(preview: ApprovalPreview): ApprovalPreview {
  const p: ApprovalPreview = { ...preview, truncated: { ...(preview.truncated ?? {}) } };
  const truncated = p.truncated!;
  const capList = <T>(name: string, items: T[] | undefined, cap: number): T[] | undefined => {
    if (items !== undefined && items.length > cap) {
      truncated[name] = (truncated[name] ?? 0) + items.length - cap;
      return items.slice(0, cap);
    }
    return items;
  };
  p.changes = capList("changes", p.changes, MAX_CHANGES);
  p.attachments = capList("attachments", p.attachments, MAX_ATTACHMENTS);
  p.consequences = capList("consequences", p.consequences, MAX_CONSEQUENCES);
  if (p.declared !== undefined && Object.keys(p.declared).length > MAX_DECLARED) {
    const keys = Object.keys(p.declared).sort().slice(0, MAX_DECLARED);
    truncated["declared"] = (truncated["declared"] ?? 0) + Object.keys(p.declared).length - MAX_DECLARED;
    const kept: Record<string, string> = {};
    for (const k of keys) kept[k] = p.declared[k]!;
    p.declared = kept;
  }
  return p;
}

export function previewFromDict(data: unknown): ApprovalPreview {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new PreviewError("preview must be an object");
  }
  const obj = data as Record<string, unknown>;
  const version = obj["version"] ?? PREVIEW_VERSION;
  if (version !== PREVIEW_VERSION) {
    throw new PreviewError(`unsupported preview version: ${String(version)}`);
  }
  if (!obj["title"]) {
    throw new PreviewError("preview requires a title");
  }
  const amountMinor = optInt(obj["amount_minor"], "amount_minor");
  const currency = obj["currency"];
  if ((amountMinor === undefined) !== (currency === undefined || currency === null)) {
    throw new PreviewError("amount_minor and currency must appear together");
  }
  if (currency !== undefined && currency !== null && (typeof currency !== "string" || currency.length !== 3)) {
    throw new PreviewError("currency must be a 3-letter ISO 4217 code");
  }
  const truncatedRaw = obj["truncated"] ?? {};
  if (typeof truncatedRaw !== "object" || truncatedRaw === null || Array.isArray(truncatedRaw)) {
    throw new PreviewError("truncated must be an object");
  }
  const declaredRaw = obj["declared"] ?? {};
  if (typeof declaredRaw !== "object" || declaredRaw === null || Array.isArray(declaredRaw)) {
    throw new PreviewError("declared must be an object");
  }
  const preview: ApprovalPreview = {
    version: PREVIEW_VERSION,
    title: capStr(obj["title"], 200),
    external_disclosure: obj["external_disclosure"] === true,
    consequences: ((obj["consequences"] as unknown[]) ?? []).map((c) => capStr(c)),
    changes: ((obj["changes"] as Record<string, unknown>[]) ?? []).map(fieldChangeFromDict),
    attachments: ((obj["attachments"] as Record<string, unknown>[]) ?? []).map(attachmentFromDict),
    truncated: Object.fromEntries(
      Object.entries(truncatedRaw as Record<string, unknown>).map(([k, v]) => [String(k), Number(v)]),
    ),
    declared: Object.fromEntries(
      Object.entries(declaredRaw as Record<string, unknown>).map(([k, v]) => [capStr(k, 100), capStr(v)]),
    ),
  };
  if (obj["target"] !== undefined && obj["target"] !== null) preview.target = capStr(obj["target"]);
  if (amountMinor !== undefined) preview.amount_minor = amountMinor;
  if (currency !== undefined && currency !== null) preview.currency = String(currency);
  if (obj["action_digest"] !== undefined && obj["action_digest"] !== null) {
    preview.action_digest = String(obj["action_digest"]);
  }
  return capped(preview);
}

export function previewToDict(p: ApprovalPreview): Record<string, unknown> {
  const data: Record<string, unknown> = { version: p.version ?? PREVIEW_VERSION, title: p.title };
  if (p.target !== undefined) data["target"] = p.target;
  if (p.amount_minor !== undefined) data["amount_minor"] = p.amount_minor;
  if (p.currency !== undefined) data["currency"] = p.currency;
  if (p.external_disclosure) data["external_disclosure"] = true;
  if (p.consequences && p.consequences.length > 0) data["consequences"] = [...p.consequences];
  if (p.changes && p.changes.length > 0) data["changes"] = p.changes.map((c) => ({ ...c }));
  if (p.attachments && p.attachments.length > 0) data["attachments"] = p.attachments.map((a) => ({ ...a }));
  if (p.declared && Object.keys(p.declared).length > 0) data["declared"] = { ...p.declared };
  if (p.action_digest !== undefined) data["action_digest"] = p.action_digest;
  if (p.truncated && Object.keys(p.truncated).length > 0) data["truncated"] = { ...p.truncated };
  return data;
}

/**
 * Enforce preview/action consistency (called by startDevice).
 * Auto-fills the digest from the bound action when omitted.
 */
export function checkPreviewBinding(preview: ApprovalPreview, boundActionDigest: string | null): void {
  if (preview.action_digest === undefined) {
    if (boundActionDigest !== null) {
      preview.action_digest = boundActionDigest;
    }
    return;
  }
  if (boundActionDigest === null) {
    throw new PreviewError("preview carries an action_digest but the session binds no action");
  }
  if (!digestsMatch(preview.action_digest, boundActionDigest)) {
    throw new PreviewError("preview action_digest does not match the bound action");
  }
}

/** Return a copy with the named fields redacted (server-side, before display). */
export function redactPreview(preview: ApprovalPreview, fields: string[]): ApprovalPreview {
  const p: ApprovalPreview = {
    ...preview,
    truncated: { ...(preview.truncated ?? {}) },
    declared: preview.declared ? { ...preview.declared } : undefined,
  };
  const truncated = p.truncated!;
  for (const name of fields) {
    if (name === "target" && p.target !== undefined) {
      p.target = REDACTED;
    } else if (name === "amount") {
      delete p.amount_minor;
      delete p.currency;
    } else if (name === "attachments") {
      p.attachments = [];
      truncated["attachments"] = truncated["attachments"] ?? 1;
    } else if (name === "changes") {
      p.changes = [];
      truncated["changes"] = truncated["changes"] ?? 1;
    } else if (name === "consequences") {
      p.consequences = [];
    } else if (name.startsWith("declared:") && p.declared && name.slice(9) in p.declared) {
      p.declared[name.slice(9)] = REDACTED;
    }
  }
  return p;
}

/** Format integer minor units as a German-locale amount (no floats). */
export function formatAmount(amountMinor: number, currency: string): string {
  const sign = amountMinor < 0 ? "-" : "";
  const abs = Math.abs(amountMinor);
  const major = Math.floor(abs / 100);
  const minor = abs % 100;
  return `${sign}${major},${String(minor).padStart(2, "0")} ${currency}`;
}

/**
 * Render the preview as a safe HTML fragment — byte-identical to
 * tapgrant.preview.render_preview_html.
 */
export function renderPreviewHtml(preview: ApprovalPreview, escape: (value: unknown) => string): string {
  const parts: string[] = ['<section class="preview" aria-label="Aktionsvorschau">'];
  parts.push(`<h2>${escape(preview.title)}</h2>`);

  parts.push('<div class="verified">');
  if (preview.target !== undefined) {
    parts.push(`<p class="target">Empfänger/Ziel: <strong>${escape(preview.target)}</strong></p>`);
  }
  if (preview.amount_minor !== undefined && preview.currency !== undefined) {
    parts.push(
      `<p class="amount">Betrag: <strong>${escape(formatAmount(preview.amount_minor, preview.currency))}</strong></p>`,
    );
  }
  if (preview.external_disclosure) {
    parts.push('<p class="disclosure"><strong>Diese Aktion gibt Daten nach außen weiter.</strong></p>');
  }
  if (preview.changes && preview.changes.length > 0) {
    parts.push('<table class="diff"><thead><tr><th>Feld</th><th>Vorher</th><th>Nachher</th></tr></thead><tbody>');
    for (const change of preview.changes) {
      const before = change.before === undefined ? "—" : escape(change.before);
      const after = change.after === undefined ? "—" : escape(change.after);
      parts.push(
        `<tr class="change-${change.change}"><td>${escape(change.field)}</td>` +
          `<td>${before}</td><td>${after}</td>` +
          `<td><span class="badge badge-${change.change}">${change.change}</span></td></tr>`,
      );
    }
    parts.push("</tbody></table>");
  }
  if (preview.attachments && preview.attachments.length > 0) {
    parts.push('<ul class="attachments">');
    for (const att of preview.attachments) {
      const size = att.size_bytes !== undefined ? ` (${att.size_bytes} B)` : "";
      const ctype = att.content_type ? ` [${escape(att.content_type)}]` : "";
      parts.push(`<li>${escape(att.name)}${ctype}${size}</li>`);
    }
    parts.push("</ul>");
  }
  if (preview.consequences && preview.consequences.length > 0) {
    parts.push('<ul class="consequences">');
    for (const consequence of preview.consequences) {
      parts.push(`<li>${escape(consequence)}</li>`);
    }
    parts.push("</ul>");
  }
  parts.push("</div>");

  if (preview.declared && Object.keys(preview.declared).length > 0) {
    parts.push('<details class="declared"><summary>Angaben des Agenten (nicht geprüft)</summary><dl>');
    for (const key of Object.keys(preview.declared).sort()) {
      parts.push(`<dt>${escape(key)}</dt><dd>${escape(preview.declared[key]!)}</dd>`);
    }
    parts.push("</dl></details>");
  }

  const truncated = preview.truncated ?? {};
  for (const section of Object.keys(truncated).sort()) {
    const count = truncated[section]!;
    if (count > 0) {
      parts.push(`<p class="truncated">Aus Platzgründen ausgeblendet: ${escape(section)} (+${count} weitere)</p>`);
    }
  }
  parts.push("</section>");
  return parts.join("\n");
}
