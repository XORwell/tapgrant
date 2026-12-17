/**
 * Exact action binding: versioned action descriptors with deterministic digests.
 *
 * Byte-identical canonicalization with `tapgrant/action.py` (RFC 8785
 * compatible restricted subset): no floats, no lone surrogates, object keys
 * sorted by Unicode code point. Monetary values must be integer minor units
 * plus an explicit currency code string.
 */

import { ACTION_DESCRIPTOR } from "./spec.ts";
import { constantTimeEqual, sha256Hex } from "./core.ts";
import { identityFromDict, identityToDict, type IdentityMetadata } from "./identity.ts";

export const ACTION_DESCRIPTOR_VERSION = ACTION_DESCRIPTOR.version;

export class ActionBindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionBindingError";
  }
}

/** The specific immutable action a human approval is bound to. */
export interface ActionDescriptor {
  action_id: string;
  action_type: string;
  operation: string;
  client_id: string;
  resource: string;
  agent_id?: string;
  identity?: IdentityMetadata;
  target?: string;
  parameters?: Record<string, unknown>;
  payload_digest?: string;
  effects?: string[];
  created_at?: number;
  expires_at?: number;
  version?: number;
}

type JsonValue = null | boolean | string | number | JsonValue[] | { [key: string]: JsonValue };

function checkString(value: string, path: string): void {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdfff) {
      throw new ActionBindingError(`lone surrogate in string at ${path}`);
    }
  }
}

function checkJsonable(value: unknown, path: string): asserts value is JsonValue {
  if (value === null || typeof value === "boolean") {
    return;
  }
  if (typeof value === "string") {
    checkString(value, path);
    return;
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      throw new ActionBindingError(
        `floats are not allowed in action descriptors (${path}); ` +
          "use integer minor units plus a currency string for money",
      );
    }
    if (!Number.isSafeInteger(value)) {
      throw new ActionBindingError(`integer out of safe range at ${path}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => checkJsonable(item, `${path}[${i}]`));
    return;
  }
  if (typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      checkString(key, `${path}.<key>`);
      checkJsonable(item, `${path}.${key}`);
    }
    return;
  }
  throw new ActionBindingError(`unsupported value type ${typeof value} at ${path}`);
}

/** Compare two strings by Unicode code point (matches Python's default str ordering). */
function codePointCompare(a: string, b: string): number {
  const pa = Array.from(a);
  const pb = Array.from(b);
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const ca = pa[i]!.codePointAt(0)!;
    const cb = pb[i]!.codePointAt(0)!;
    if (ca !== cb) {
      return ca - cb;
    }
  }
  return pa.length - pb.length;
}

function canonicalString(value: JsonValue): string {
  if (value === null) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalString).join(",") + "]";
  }
  const keys = Object.keys(value).sort(codePointCompare);
  const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalString(value[k]!)}`);
  return "{" + parts.join(",") + "}";
}

/**
 * Serialize a JSON value to the deterministic canonical form shared with Python.
 */
export function canonicalize(value: unknown): string {
  checkJsonable(value, "$");
  return canonicalString(value);
}

/** SHA-256 hex digest of a canonical action serialization. */
export async function actionDigest(canonical: string): Promise<string> {
  return sha256Hex(canonical);
}

const REQUIRED = ACTION_DESCRIPTOR.required_fields as readonly string[];
const OPTIONAL = ACTION_DESCRIPTOR.optional_fields as readonly string[];
const KNOWN = new Set(["version", "parameters", "effects", "created_at", "identity", ...REQUIRED, ...OPTIONAL]);

/** Validate a raw object and return a normalized descriptor. */
export function descriptorFromDict(data: unknown): Required<Omit<ActionDescriptor, "agent_id" | "target" | "payload_digest" | "expires_at">> &
  Pick<ActionDescriptor, "agent_id" | "target" | "payload_digest" | "expires_at"> {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new ActionBindingError("action descriptor must be an object");
  }
  const obj = data as Record<string, unknown>;
  const version = obj["version"] ?? ACTION_DESCRIPTOR_VERSION;
  if (version !== ACTION_DESCRIPTOR_VERSION) {
    throw new ActionBindingError(`unsupported action descriptor version: ${String(version)}`);
  }
  const missing = REQUIRED.filter((k) => !obj[k]);
  if (missing.length > 0) {
    throw new ActionBindingError(`missing required descriptor fields: ${missing.join(", ")}`);
  }
  const unknown = Object.keys(obj).filter((k) => !KNOWN.has(k));
  if (unknown.length > 0) {
    throw new ActionBindingError(`unknown descriptor fields: ${unknown.sort().join(", ")}`);
  }
  const parameters = obj["parameters"] ?? {};
  if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)) {
    throw new ActionBindingError("parameters must be an object");
  }
  const effects = obj["effects"] ?? [];
  if (!Array.isArray(effects) || !effects.every((e) => typeof e === "string")) {
    throw new ActionBindingError("effects must be a list of strings");
  }
  const createdAt = obj["created_at"] ?? 0;
  const expiresAt = obj["expires_at"];
  if (!Number.isInteger(createdAt)) {
    throw new ActionBindingError("created_at must be an integer");
  }
  if (expiresAt !== undefined && expiresAt !== null && !Number.isInteger(expiresAt)) {
    throw new ActionBindingError("expires_at must be an integer or null");
  }
  const descriptor: ActionDescriptor = {
    version: ACTION_DESCRIPTOR_VERSION,
    action_id: String(obj["action_id"]),
    action_type: String(obj["action_type"]),
    operation: String(obj["operation"]),
    client_id: String(obj["client_id"]),
    resource: String(obj["resource"]),
    parameters: parameters as Record<string, unknown>,
    effects: effects as string[],
    created_at: createdAt as number,
  };
  if (obj["agent_id"] !== undefined && obj["agent_id"] !== null) descriptor.agent_id = String(obj["agent_id"]);
  if (obj["identity"] !== undefined && obj["identity"] !== null) {
    descriptor.identity = identityFromDict(obj["identity"]);
  }
  if (obj["target"] !== undefined && obj["target"] !== null) descriptor.target = String(obj["target"]);
  if (obj["payload_digest"] !== undefined && obj["payload_digest"] !== null) {
    descriptor.payload_digest = String(obj["payload_digest"]);
  }
  if (expiresAt !== undefined && expiresAt !== null) descriptor.expires_at = expiresAt as number;
  canonicalize(descriptorToDict(descriptor)); // validate parameters eagerly
  return descriptor as ReturnType<typeof descriptorFromDict>;
}

/** Project a descriptor to its canonical plain-object form (omitting absent optional fields). */
export function descriptorToDict(d: ActionDescriptor): Record<string, unknown> {
  const data: Record<string, unknown> = {
    version: d.version ?? ACTION_DESCRIPTOR_VERSION,
    action_id: d.action_id,
    action_type: d.action_type,
    operation: d.operation,
    client_id: d.client_id,
    resource: d.resource,
    parameters: d.parameters ?? {},
    effects: d.effects ?? [],
    created_at: d.created_at ?? 0,
  };
  if (d.agent_id !== undefined) data["agent_id"] = d.agent_id;
  if (d.identity !== undefined) data["identity"] = identityToDict(d.identity);
  if (d.target !== undefined) data["target"] = d.target;
  if (d.payload_digest !== undefined) data["payload_digest"] = d.payload_digest;
  if (d.expires_at !== undefined) data["expires_at"] = d.expires_at;
  return data;
}

/** Canonical serialization of a descriptor. */
export function canonicalizeDescriptor(d: ActionDescriptor): string {
  return canonicalize(descriptorToDict(d));
}

/** SHA-256 hex digest of a descriptor's canonical form. */
export async function descriptorDigest(d: ActionDescriptor): Promise<string> {
  return sha256Hex(canonicalizeDescriptor(d));
}

/** Whether the descriptor's own expiry has passed. */
export function descriptorIsExpired(d: ActionDescriptor, now?: number): boolean {
  if (d.expires_at === undefined) {
    return false;
  }
  const ts = now ?? Math.floor(Date.now() / 1000);
  return d.expires_at <= ts;
}

/** Constant-time digest comparison. */
export function digestsMatch(expected: string, actual: string): boolean {
  return constantTimeEqual(expected, actual);
}
