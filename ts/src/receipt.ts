/**
 * Verifiable approval receipts (P0-03) — TypeScript mirror of tapgrant/receipt.py.
 *
 * Receipts record authorization decisions only; they do not prove execution
 * and alone provide no non-repudiation. Canonicalization reuses the RFC 8785
 * compatible restricted subset from action.ts, byte-identical with Python.
 */

import { canonicalize } from "./action.ts";
import { constantTimeEqual, randomToken, currentTimestamp } from "./core.ts";
import type { DeviceSession } from "./models.ts";

export const RECEIPT_VERSION = 1;
export const DECISIONS = ["approved", "denied", "cancelled"] as const;
export type Decision = (typeof DECISIONS)[number];

export class ReceiptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReceiptError";
  }
}

/** Pluggable receipt signing. Implementations never expose key material. */
export interface SigningProvider {
  readonly algorithm: string;
  sign(message: Uint8Array): Promise<string>;
  verify(message: Uint8Array, signature: string): Promise<boolean>;
}

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Array.from(view, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Built-in HMAC-SHA256 signing provider via Web Crypto (server-side key). */
export class HmacSha256Provider implements SigningProvider {
  readonly algorithm = "HS256";
  private readonly keyPromise: Promise<CryptoKey>;

  constructor(key: Uint8Array) {
    if (key.length < 16) {
      throw new ReceiptError("HMAC key must be at least 16 bytes");
    }
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
      throw new ReceiptError("Web Crypto API is required for receipt signing");
    }
    this.keyPromise = subtle.importKey(
      "raw",
      key as Uint8Array<ArrayBuffer>,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
  }

  async sign(message: Uint8Array): Promise<string> {
    const key = await this.keyPromise;
    const sig = await globalThis.crypto.subtle.sign("HMAC", key, message as Uint8Array<ArrayBuffer>);
    return toHex(sig);
  }

  async verify(message: Uint8Array, signature: string): Promise<boolean> {
    const expected = await this.sign(message);
    return constantTimeEqual(expected, signature);
  }
}

/** Opaque, non-reversible reference for an approver (never the raw id). */
export async function approverReferenceFor(personId: string): Promise<string> {
  const data = new TextEncoder().encode(`tapgrant-approver:${personId}`);
  return "sha256:" + toHex(await globalThis.crypto.subtle.digest("SHA-256", data));
}

export interface Receipt {
  receipt_id: string;
  decision: Decision;
  client_reference: string;
  resource: string;
  approval_timestamp: number;
  version?: number;
  action_id?: string;
  action_digest?: string;
  approver_reference?: string;
  agent_reference?: string;
  policy_reference?: string;
  expiration_timestamp?: number;
  correlation_id?: string;
  signature?: string;
  signature_algorithm?: string;
}

const REQUIRED_FIELDS = [
  "receipt_id",
  "decision",
  "client_reference",
  "resource",
  "approval_timestamp",
] as const;

export function receiptToDict(r: Receipt, includeSignature = true): Record<string, unknown> {
  const data: Record<string, unknown> = {
    version: r.version ?? RECEIPT_VERSION,
    receipt_id: r.receipt_id,
    decision: r.decision,
    client_reference: r.client_reference,
    resource: r.resource,
    approval_timestamp: r.approval_timestamp,
  };
  for (const key of [
    "action_id",
    "action_digest",
    "approver_reference",
    "agent_reference",
    "policy_reference",
    "expiration_timestamp",
    "correlation_id",
  ] as const) {
    const value = r[key];
    if (value !== undefined && value !== null) {
      data[key] = value;
    }
  }
  if (includeSignature && r.signature !== undefined) {
    data["signature"] = r.signature;
    data["signature_algorithm"] = r.signature_algorithm;
  }
  return data;
}

export function receiptFromDict(data: unknown): Receipt {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new ReceiptError("receipt must be an object");
  }
  const obj = data as Record<string, unknown>;
  const version = obj["version"] ?? RECEIPT_VERSION;
  if (version !== RECEIPT_VERSION) {
    throw new ReceiptError(`unsupported receipt version: ${String(version)}`);
  }
  const missing = REQUIRED_FIELDS.filter((k) => obj[k] === undefined || obj[k] === null || obj[k] === "");
  if (missing.length > 0) {
    throw new ReceiptError(`missing required receipt fields: ${missing.join(", ")}`);
  }
  if (!(DECISIONS as readonly string[]).includes(obj["decision"] as string)) {
    throw new ReceiptError(`invalid decision: ${String(obj["decision"])}`);
  }
  for (const tsField of ["approval_timestamp", "expiration_timestamp"] as const) {
    const value = obj[tsField];
    if (value !== undefined && value !== null && !Number.isInteger(value)) {
      throw new ReceiptError(`${tsField} must be an integer`);
    }
  }
  const hasSig = obj["signature"] !== undefined && obj["signature"] !== null;
  const hasAlg = obj["signature_algorithm"] !== undefined && obj["signature_algorithm"] !== null;
  if (hasSig !== hasAlg) {
    throw new ReceiptError("signature and signature_algorithm must appear together");
  }
  const receipt: Receipt = {
    receipt_id: String(obj["receipt_id"]),
    decision: obj["decision"] as Decision,
    client_reference: String(obj["client_reference"]),
    resource: String(obj["resource"]),
    approval_timestamp: obj["approval_timestamp"] as number,
    version: RECEIPT_VERSION,
  };
  for (const key of [
    "action_id",
    "action_digest",
    "approver_reference",
    "agent_reference",
    "policy_reference",
    "correlation_id",
  ] as const) {
    if (obj[key] !== undefined && obj[key] !== null) {
      receipt[key] = String(obj[key]);
    }
  }
  if (obj["expiration_timestamp"] !== undefined && obj["expiration_timestamp"] !== null) {
    receipt.expiration_timestamp = obj["expiration_timestamp"] as number;
  }
  if (hasSig) {
    receipt.signature = String(obj["signature"]);
    receipt.signature_algorithm = String(obj["signature_algorithm"]);
  }
  return receipt;
}

/** Canonical form WITHOUT the signature (the signed message). */
export function canonicalizeReceipt(r: Receipt): string {
  return canonicalize(receiptToDict(r, false));
}

/** Attach a signature; returns a new receipt object. */
export async function signReceipt(r: Receipt, provider: SigningProvider): Promise<Receipt> {
  const base = receiptFromDict(receiptToDict(r, false));
  const message = new TextEncoder().encode(canonicalizeReceipt(base));
  return {
    ...base,
    signature: await provider.sign(message),
    signature_algorithm: provider.algorithm,
  };
}

/** Verify structural integrity and, if signed, the signature. */
export async function verifyReceipt(
  data: Receipt | Record<string, unknown>,
  provider?: SigningProvider,
): Promise<boolean> {
  let receipt: Receipt;
  try {
    receipt = receiptFromDict(receiptToDict(receiptFromDict(data)));
  } catch {
    return false;
  }
  if (receipt.signature === undefined) {
    return provider === undefined;
  }
  if (provider === undefined || provider.algorithm !== receipt.signature_algorithm) {
    return false;
  }
  const message = new TextEncoder().encode(canonicalizeReceipt(receipt));
  return provider.verify(message, receipt.signature);
}

export interface IssueReceiptOptions {
  approverReference?: string;
  policyReference?: string;
  correlationId?: string;
  provider?: SigningProvider;
  now?: number;
}

/** Create a receipt for a decided session. */
export async function issueReceipt(
  session: DeviceSession,
  decision: Decision,
  options: IssueReceiptOptions = {},
): Promise<Receipt> {
  if (!(DECISIONS as readonly string[]).includes(decision)) {
    throw new ReceiptError(`invalid decision: ${String(decision)}`);
  }
  const now = options.now ?? currentTimestamp();
  const meta = session.meta ?? {};
  const action = typeof meta["action"] === "object" && meta["action"] !== null
    ? (meta["action"] as Record<string, unknown>)
    : undefined;
  const receipt: Receipt = {
    receipt_id: randomToken("tgr_", 16),
    version: RECEIPT_VERSION,
    decision,
    client_reference: session.clientId,
    resource: session.resource,
    approval_timestamp: session.answeredAt ?? now,
    expiration_timestamp: session.until || undefined,
  };
  if (action?.["action_id"] !== undefined) receipt.action_id = String(action["action_id"]);
  if (action?.["agent_id"] !== undefined) receipt.agent_reference = String(action["agent_id"]);
  if (typeof meta["action_digest"] === "string") receipt.action_digest = meta["action_digest"];
  if (options.approverReference !== undefined) receipt.approver_reference = options.approverReference;
  if (options.policyReference !== undefined) receipt.policy_reference = options.policyReference;
  if (options.correlationId !== undefined) receipt.correlation_id = options.correlationId;
  if (options.provider !== undefined) {
    return signReceipt(receipt, options.provider);
  }
  return receipt;
}
