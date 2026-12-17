/** Structured agent attribution metadata. All values are assertions, not proof. */

export type IdentityAssurance = "authenticated" | "self_declared";

export interface IdentityMetadata {
  agent_id?: string;
  agent_name?: string;
  agent_version?: string;
  agent_provider?: string;
  client_id?: string;
  instance_id?: string;
  initiating_user?: string;
  delegation_chain?: string[];
  identity_assurance?: IdentityAssurance;
}

export class IdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityError";
  }
}

const STRING_FIELDS = [
  "agent_id",
  "agent_name",
  "agent_version",
  "agent_provider",
  "client_id",
  "instance_id",
  "initiating_user",
] as const;
const ALLOWED_FIELDS = new Set([
  ...STRING_FIELDS,
  "delegation_chain",
  "identity_assurance",
]);

function validateText(value: string, field: string): void {
  if (value.trim().length === 0) {
    throw new IdentityError(`${field} must be a non-empty string`);
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new IdentityError(`${field} must not contain lone surrogates`);
      }
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new IdentityError(`${field} must not contain lone surrogates`);
    }
  }
}

/** Validate identity metadata and return a normalized copy. */
export function identityFromDict(data: unknown): IdentityMetadata {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new IdentityError("identity metadata must be an object");
  }
  const obj = data as Record<string, unknown>;
  const unknown = Object.keys(obj).filter((key) => !ALLOWED_FIELDS.has(key));
  if (unknown.length > 0) {
    throw new IdentityError(`unknown identity fields: ${unknown.sort().join(", ")}`);
  }
  const identity: IdentityMetadata = {};
  for (const field of STRING_FIELDS) {
    const value = obj[field];
    if (value !== undefined && value !== null) {
      if (typeof value !== "string") {
        throw new IdentityError(`${field} must be a non-empty string`);
      }
      validateText(value, field);
      identity[field] = value;
    }
  }
  const chain = obj["delegation_chain"];
  if (chain !== undefined && chain !== null) {
    if (!Array.isArray(chain) || !chain.every((item) => typeof item === "string")) {
      throw new IdentityError("delegation_chain must be a list of non-empty strings");
    }
    chain.forEach((item) => validateText(item as string, "delegation_chain item"));
    identity.delegation_chain = [...chain] as string[];
  }
  const assurance = obj["identity_assurance"] ?? "self_declared";
  if (assurance !== "authenticated" && assurance !== "self_declared") {
    throw new IdentityError("identity_assurance must be authenticated or self_declared");
  }
  identity.identity_assurance = assurance;
  if (!STRING_FIELDS.some((field) => identity[field] !== undefined) && identity.delegation_chain === undefined) {
    throw new IdentityError("identity metadata must include at least one identity field");
  }
  return identity;
}

/** Serialize identity metadata with the default assurance made explicit. */
export function identityToDict(identity: IdentityMetadata): Record<string, unknown> {
  const normalized = identityFromDict(identity);
  return {
    ...normalized,
    identity_assurance: normalized.identity_assurance ?? "self_declared",
  };
}
