/**
 * Optional, framework-neutral delegated approval validation.
 *
 * The caller authenticates both parties and owns durable delegation and
 * revocation storage. These helpers validate supplied claims; they do not
 * verify identity.
 */

export type DelegationScalar = string | number | boolean;
export type DelegationScopeInput = Record<
  string,
  DelegationScalar | readonly DelegationScalar[]
>;
export type DelegationScope = Readonly<Record<string, readonly DelegationScalar[]>>;

export interface Delegation {
  delegationId: string;
  delegatorId: string;
  delegateId: string;
  scope: DelegationScope;
  expiresAt: number;
  depth: number;
  chain: readonly string[];
}

export interface CreateDelegationInput {
  delegationId: string;
  delegatorId: string;
  delegateId: string;
  scope: DelegationScopeInput;
  expiresAt: number;
  now: number;
  authority?: DelegationScopeInput;
  parent?: Delegation;
  maxDepth?: number;
}

export interface DelegationResult {
  authorized: boolean;
  actualApproverId: string | null;
  delegationId: string | null;
  delegatorId: string | null;
  delegationChain: readonly string[];
  depth: number;
  reason: string;
}

export interface ValidateDelegationOptions {
  delegation: unknown;
  approverId: unknown;
  action: unknown;
  now: number;
  revokedIds?: ReadonlySet<string>;
  isRevoked?: (delegationId: string) => boolean;
  maxDepth?: number;
}

const ATTRIBUTES = new Set([
  "action_type",
  "operation",
  "client_id",
  "resource",
  "target",
  "amount_minor",
  "currency",
]);
const MAX_ID_LENGTH = 128;
const MAX_SCOPE_ATTRIBUTES = 16;
const MAX_SCOPE_VALUES = 64;
const HARD_MAX_DEPTH = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && [...value].length > 0 && [...value].length <= MAX_ID_LENGTH &&
    value.trim().length > 0;
}

function validScalar(value: unknown): value is DelegationScalar {
  return typeof value === "string" ? [...value].length > 0 && [...value].length <= 256 && value !== "*"
    : typeof value === "boolean" || (typeof value === "number" && Number.isSafeInteger(value));
}

function validAttributeValue(attribute: string, value: unknown): value is DelegationScalar {
  if (!validScalar(value)) return false;
  if (attribute === "amount_minor") {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  }
  if (attribute === "currency") return typeof value === "string" && /^[A-Z]{3}$/.test(value);
  return true;
}

function normalizeScope(value: unknown): Record<string, DelegationScalar[]> | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > MAX_SCOPE_ATTRIBUTES) return null;
  const normalized: Record<string, DelegationScalar[]> = {};
  for (const [attribute, rawValues] of entries) {
    if (!ATTRIBUTES.has(attribute)) return null;
    const values = Array.isArray(rawValues) ? rawValues : [rawValues];
    if (
      values.length === 0 ||
      values.length > MAX_SCOPE_VALUES ||
      !values.every((item) => validAttributeValue(attribute, item))
    ) return null;
    for (let index = 0; index < values.length; index++) {
      if (values.slice(index + 1).some((other) => typeof other === typeof values[index] && other === values[index])) {
        return null;
      }
    }
    normalized[attribute] = [...values];
  }
  return normalized;
}

function isSubset(
  child: Record<string, DelegationScalar[]>,
  parent: Record<string, DelegationScalar[]>,
): boolean {
  return Object.entries(parent).every(([attribute, allowed]) =>
    attribute in child && child[attribute]!.every((value) =>
      allowed.some((candidate) => typeof candidate === typeof value && candidate === value)
    )
  );
}

function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validParent(value: unknown, maxDepth: number): value is Delegation {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !["delegationId", "delegatorId", "delegateId", "scope", "expiresAt", "depth", "chain"].includes(key))) {
    return false;
  }
  const { delegationId, delegatorId, delegateId, scope, expiresAt, depth, chain } = value;
  const normalizedScope = normalizeScope(scope);
  return validId(delegationId) && validId(delegatorId) && validId(delegateId) &&
    delegatorId !== delegateId && validTime(expiresAt) &&
    typeof depth === "number" && Number.isInteger(depth) && depth >= 1 && depth < maxDepth &&
    Array.isArray(chain) && chain.length === depth && chain.every(validId) &&
    chain[chain.length - 1] === delegationId && new Set(chain).size === chain.length &&
    normalizedScope !== null;
}

function immutableScope(scope: Record<string, DelegationScalar[]>): DelegationScope {
  const copy: Record<string, readonly DelegationScalar[]> = {};
  for (const [key, values] of Object.entries(scope)) copy[key] = Object.freeze([...values]);
  return Object.freeze(copy);
}

export function createDelegation(input: CreateDelegationInput): Delegation {
  const {
    delegationId, delegatorId, delegateId, scope, expiresAt, now,
    authority, parent, maxDepth = 3,
  } = input;
  if (!validId(delegationId) || !validId(delegatorId) || !validId(delegateId) || delegatorId === delegateId) {
    throw new TypeError("invalid delegation identity");
  }
  if (!validTime(now) || !validTime(expiresAt) || expiresAt <= now) {
    throw new TypeError("delegation must expire after now");
  }
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > HARD_MAX_DEPTH) {
    throw new TypeError("maxDepth must be between 1 and 8");
  }
  const normalized = normalizeScope(scope);
  if (normalized === null) throw new TypeError("invalid delegation scope");

  let chain: string[];
  let depth: number;
  if (parent === undefined) {
    const existingAuthority = normalizeScope(authority);
    if (existingAuthority === null || !isSubset(normalized, existingAuthority)) {
      throw new TypeError("delegation scope exceeds or lacks existing authority");
    }
    chain = [delegationId];
    depth = 1;
  } else {
    if (authority !== undefined) throw new TypeError("authority is only supplied for a root delegation");
    if (!validParent(parent, maxDepth) || parent.delegateId !== delegatorId) {
      throw new TypeError("invalid parent delegation");
    }
    const parentScope = normalizeScope(parent.scope);
    if (
      parentScope === null ||
      !isSubset(normalized, parentScope) ||
      expiresAt > parent.expiresAt ||
      parent.chain.includes(delegationId)
    ) {
      throw new TypeError("child delegation exceeds parent authority");
    }
    chain = [...parent.chain, delegationId];
    depth = parent.depth + 1;
  }
  return Object.freeze({
    delegationId,
    delegatorId,
    delegateId,
    scope: immutableScope(normalized),
    expiresAt,
    depth,
    chain: Object.freeze(chain),
  });
}

function validAction(value: unknown): value is Record<string, DelegationScalar> {
  return isRecord(value) &&
    Object.entries(value).every(([key, item]) => ATTRIBUTES.has(key) && validAttributeValue(key, item));
}

function denied(reason: string): DelegationResult {
  return {
    authorized: false,
    actualApproverId: null,
    delegationId: null,
    delegatorId: null,
    delegationChain: [],
    depth: 0,
    reason,
  };
}

export function validateDelegation(options: ValidateDelegationOptions): DelegationResult {
  const {
    delegation, approverId, action, now, revokedIds, isRevoked, maxDepth = 3,
  } = options;
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > HARD_MAX_DEPTH) {
    return denied("invalid_max_depth");
  }
  if (!validParent(delegation, maxDepth + 1)) return denied("invalid_delegation");
  if (delegation.depth > maxDepth) return denied("max_depth_exceeded");
  if (!validTime(now)) return denied("invalid_time");
  if (now >= delegation.expiresAt) return denied("expired");
  if (!validId(approverId) || approverId !== delegation.delegateId) return denied("approver_mismatch");
  if (revokedIds !== undefined) {
    try {
      if (delegation.chain.some((id) => revokedIds.has(id))) return denied("revoked");
    } catch {
      return denied("revocation_check_failed");
    }
  }
  if (isRevoked !== undefined) {
    for (const id of delegation.chain) {
      let revoked: unknown;
      try {
        revoked = isRevoked(id);
      } catch {
        return denied("revocation_check_failed");
      }
      if (typeof revoked !== "boolean") return denied("revocation_check_failed");
      if (revoked) return denied("revoked");
    }
  }
  if (!validAction(action)) return denied("invalid_action");
  const scope = normalizeScope(delegation.scope);
  if (scope === null) return denied("invalid_delegation");
  for (const [attribute, allowed] of Object.entries(scope)) {
    if (!Object.hasOwn(action, attribute)) return denied("missing_attribute");
    const actual = action[attribute];
    if (!allowed.some((value) => typeof value === typeof actual && value === actual)) {
      return denied("scope_mismatch");
    }
  }
  return {
    authorized: true,
    actualApproverId: approverId,
    delegationId: delegation.delegationId,
    delegatorId: delegation.delegatorId,
    delegationChain: [...delegation.chain],
    depth: delegation.depth,
    reason: "authorized",
  };
}
