/**
 * Small data-only policy evaluator. Rules are checked in list order and the
 * first match wins. Missing attributes do not match; the no-match default is
 * REQUIRE_APPROVAL. `context` contains app-controlled classifications, never
 * classifications inferred from action effects.
 */

import type { ActionDescriptor } from "./action.ts";
import {
  createAuditEvent,
  emitAuditEvent,
  type EventSink,
} from "./events.ts";

export const POLICY_DECISIONS = [
  "ALLOW",
  "REQUIRE_APPROVAL",
  "REQUIRE_STEP_UP",
  "DENY",
] as const;
export type Decision = (typeof POLICY_DECISIONS)[number];
export type PolicyCondition =
  | string
  | number
  | boolean
  | null
  | { in: (string | number | boolean | null)[] }
  | { gt: number }
  | { gte: number }
  | { lt: number }
  | { lte: number }
  | { contains: string };
export interface PolicyRule {
  id: string;
  when: Record<string, PolicyCondition>;
  decision: Decision;
  reason?: string;
}
export interface Policy {
  rules: PolicyRule[];
}
export interface PolicyContext {
  rci_class?: string;
  data_sensitivity?: string;
  external_disclosure?: boolean;
  authorization_lifetime?: string;
  required_approval_method?: string;
}
export interface PolicyResult {
  decision: Decision;
  rule_id: string | null;
  reason: string;
  trace: string[];
}

const ATTRIBUTES = new Set([
  "action_type", "operation", "client_id", "resource", "agent_id", "target",
  "effects", "amount_minor", "currency", "rci_class", "data_sensitivity",
  "external_disclosure", "authorization_lifetime", "required_approval_method",
]);
const CONTEXT_ATTRIBUTES = new Set([
  "rci_class", "data_sensitivity", "external_disclosure",
  "authorization_lifetime", "required_approval_method",
]);
const MAX_RULES = 256;
const MAX_CONDITIONS = 32;
const MAX_VALUES = 256;
const MAX_STRING_LENGTH = 4096;
const MAX_CONTEXT_STRING_LENGTH = 128;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return value === null || (typeof value === "string" && value.length <= MAX_STRING_LENGTH) || typeof value === "boolean" ||
    (typeof value === "number" && Number.isSafeInteger(value));
}

function validCondition(attribute: string, condition: unknown): boolean {
  if (isScalar(condition)) return true;
  if (!isRecord(condition) || Object.keys(condition).length !== 1) return false;
  const [operator] = Object.keys(condition);
  const expected = condition[operator!];
  if (operator === "in") {
    return Array.isArray(expected) && expected.length > 0 && expected.length <= MAX_VALUES &&
      expected.every(isScalar);
  }
  if (["gt", "gte", "lt", "lte"].includes(operator!)) {
    return attribute === "amount_minor" && typeof expected === "number" && Number.isSafeInteger(expected);
  }
  return operator === "contains" && attribute === "effects" &&
    typeof expected === "string" && expected.length <= MAX_STRING_LENGTH;
}

function validPolicy(policy: unknown): policy is Policy {
  if (!isRecord(policy) || Object.keys(policy).length !== 1 || !Array.isArray(policy["rules"])) return false;
  const rules = policy["rules"];
  if (rules.length > MAX_RULES) return false;
  const ids = new Set<string>();
  for (const candidate of rules) {
    if (!isRecord(candidate)) return false;
    const keys = Object.keys(candidate);
    if (!["id", "when", "decision"].every((key) => keys.includes(key)) ||
        keys.some((key) => !["id", "when", "decision", "reason"].includes(key))) return false;
    const id = candidate["id"];
    const when = candidate["when"];
    const decision = candidate["decision"];
    if (typeof id !== "string" || id.length === 0 || id.length > 128 || ids.has(id) || !isRecord(when) ||
        Object.keys(when).length > MAX_CONDITIONS ||
        typeof decision !== "string" || !(POLICY_DECISIONS as readonly string[]).includes(decision) ||
        ("reason" in candidate &&
          (typeof candidate["reason"] !== "string" || candidate["reason"].length > 1024))) return false;
    ids.add(id);
    for (const [attribute, condition] of Object.entries(when)) {
      if (!ATTRIBUTES.has(attribute) || !validCondition(attribute, condition)) return false;
    }
  }
  return true;
}

function getAttributes(
  action: ActionDescriptor | Record<string, unknown>,
  context: PolicyContext,
): Record<string, unknown> | null {
  if (!isRecord(context) || Object.keys(context).some((key) => !CONTEXT_ATTRIBUTES.has(key))) return null;
  const source = action as Record<string, unknown>;
  const attributes: Record<string, unknown> = {};
  for (const key of ["action_type", "operation", "client_id", "resource", "agent_id", "target", "effects"]) {
    const value = source[key];
    if (key === "effects") {
      if (Array.isArray(value) && value.length <= MAX_VALUES &&
          value.every((effect) => typeof effect === "string" && effect.length <= MAX_STRING_LENGTH)) {
        attributes[key] = value;
      }
    } else if (typeof value === "string" && value.length <= MAX_STRING_LENGTH) {
      attributes[key] = value;
    }
  }
  const parameters = source["parameters"];
  if (isRecord(parameters)) {
    for (const key of ["amount_minor", "currency"]) {
      if (key in parameters) attributes[key] = parameters[key];
    }
  }
  for (const [key, value] of Object.entries(context)) {
    if (key === "rci_class" && !["R", "C", "I"].includes(value as string)) continue;
    if (key === "external_disclosure" && typeof value !== "boolean") continue;
    if (key !== "rci_class" && key !== "external_disclosure" &&
        (typeof value !== "string" || value.length > MAX_CONTEXT_STRING_LENGTH)) continue;
    attributes[key] = value;
  }
  return attributes;
}

function same(left: unknown, right: unknown): boolean {
  return typeof left === typeof right && left === right;
}

function matches(attributes: Record<string, unknown>, when: Record<string, unknown>): boolean {
  for (const [attribute, condition] of Object.entries(when)) {
    if (!(attribute in attributes)) return false;
    const actual = attributes[attribute];
    if (isScalar(condition)) {
      if (!same(actual, condition)) return false;
      continue;
    }
    if (!isRecord(condition)) return false;
    const [operator] = Object.keys(condition);
    const expected = condition[operator!];
    if (operator === "in") {
      if (!(expected as unknown[]).some((value) => same(actual, value))) return false;
    } else if (operator === "contains") {
      if (!Array.isArray(actual) || !actual.includes(expected)) return false;
    } else {
      if (typeof actual !== "number" || !Number.isSafeInteger(actual)) return false;
      const threshold = expected as number;
      if (operator === "gt" && !(actual > threshold)) return false;
      if (operator === "gte" && !(actual >= threshold)) return false;
      if (operator === "lt" && !(actual < threshold)) return false;
      if (operator === "lte" && !(actual <= threshold)) return false;
    }
  }
  return true;
}

export function evaluatePolicy(
  action: ActionDescriptor | Record<string, unknown>,
  policy: unknown,
  context: PolicyContext = {},
  audit: { eventSink?: EventSink; correlationId?: string; policyId?: string } = {},
): PolicyResult {
  const audited = (result: PolicyResult): PolicyResult => {
    if (audit.eventSink) {
      try {
        const attributes: Record<string, string> = { decision: result.decision };
        if (result.rule_id !== null) attributes["rule_id"] = result.rule_id;
        if (audit.policyId !== undefined) attributes["policy_id"] = audit.policyId;
        void emitAuditEvent(createAuditEvent("policy_evaluated", {
          correlationId: audit.correlationId,
          attributes,
        }), audit.eventSink);
      } catch {
        // Audit event creation must not change policy outcomes.
      }
    }
    return result;
  };
  if (!validPolicy(policy)) {
    return audited({ decision: "DENY", rule_id: null, reason: "invalid policy", trace: ["invalid_policy"] });
  }
  const attributes = getAttributes(action, context);
  if (attributes === null) {
    return audited({ decision: "DENY", rule_id: null, reason: "invalid context", trace: ["invalid_context"] });
  }
  const trace: string[] = [];
  for (const rule of policy.rules) {
    if (matches(attributes, rule.when)) {
      trace.push(`${rule.id}:matched`);
      return audited({
        decision: rule.decision,
        rule_id: rule.id,
        reason: rule.reason || `matched rule ${rule.id}`,
        trace,
      });
    }
    trace.push(`${rule.id}:not_matched`);
  }
  trace.push("default:require_approval");
  return audited({
    decision: "REQUIRE_APPROVAL",
    rule_id: null,
    reason: "no policy rule matched; approval required",
    trace,
  });
}
