/**
 * Versioned structured audit events with a strict, secret-safe attribute
 * allowlist. Auth lifecycle events are distinct from app-reported execution.
 */

export const AUDIT_EVENT_SCHEMA_VERSION = 1 as const;

export type AuthEventType =
  | "session_created"
  | "approval_requested"
  | "approval_viewed"
  | "approval_granted"
  | "approval_denied"
  | "approval_expired"
  | "approval_cancelled"
  | "authorization_consumed"
  | "policy_evaluated";
export type ApplicationEventType = "execution_reported";
export type AuditEventType = AuthEventType | ApplicationEventType;
export type AuditEventCategory = "authentication" | "application";

export interface AuditEvent {
  readonly schema_version: typeof AUDIT_EVENT_SCHEMA_VERSION;
  readonly event_id: string;
  readonly correlation_id: string;
  readonly timestamp: string;
  readonly category: AuditEventCategory;
  readonly event_type: AuditEventType;
  readonly attributes: Readonly<Record<string, string | number>>;
}

export class EventValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventValidationError";
  }
}

type AttributeValue = string | number;

const enumValues: Record<string, Readonly<Record<string, readonly string[]>>> = {
  session_created: { purpose: ["connect", "step_up"] },
  approval_requested: { purpose: ["connect", "step_up"] },
  approval_granted: {},
  approval_denied: {},
  approval_expired: {},
  approval_cancelled: {},
  authorization_consumed: { result: ["consumed", "action_mismatch", "rejected"] },
  policy_evaluated: { decision: ["ALLOW", "REQUIRE_APPROVAL", "REQUIRE_STEP_UP", "DENY"] },
  execution_reported: { outcome: ["succeeded", "failed", "cancelled"] },
};

const attributesByType: Record<string, readonly string[]> = {
  session_created: ["purpose"],
  approval_requested: ["purpose"],
  approval_viewed: [],
  approval_granted: ["action_digest"],
  approval_denied: ["action_digest"],
  approval_expired: ["action_digest"],
  approval_cancelled: ["action_digest"],
  authorization_consumed: ["result", "action_digest"],
  policy_evaluated: ["decision", "rule_id", "policy_id"],
  execution_reported: ["outcome", "action_digest", "duration_ms"],
};

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const digestPattern = /^[0-9a-f]{64}$/;
const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}(?![\s\S])/;

export interface CreateAuditEventOptions {
  correlationId?: string;
  timestamp?: string | Date;
  attributes?: Readonly<Record<string, unknown>>;
}

function uuid(value: string, field: string): string {
  if (!uuidPattern.test(value)) {
    throw new EventValidationError(`${field} must be a UUID`);
  }
  return value.toLowerCase();
}

function timestamp(value: string | Date | undefined): string {
  const parsed = value === undefined ? new Date() : value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new EventValidationError("timestamp must be an ISO 8601 string or valid Date");
  }
  return parsed.toISOString();
}

export function createAuditEvent(
  eventType: AuditEventType,
  options: CreateAuditEventOptions = {},
): AuditEvent {
  const allowedFields = attributesByType[eventType];
  if (!allowedFields) {
    throw new EventValidationError(`unsupported event_type: ${String(eventType)}`);
  }
  const input = options.attributes ?? {};
  const safe: Record<string, AttributeValue> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!allowedFields.includes(key)) {
      throw new EventValidationError(`unsupported attribute: ${key}`);
    }
    if (key === "action_digest") {
      if (typeof value !== "string" || !digestPattern.test(value)) {
        throw new EventValidationError("action_digest must be a lowercase SHA-256 digest");
      }
      safe[key] = value;
      continue;
    }
    if (key === "duration_ms") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new EventValidationError("duration_ms must be a non-negative integer");
      }
      safe[key] = value;
      continue;
    }
    if (key === "rule_id" || key === "policy_id") {
      if (typeof value !== "string" || !identifierPattern.test(value)) {
        throw new EventValidationError(`${key} must be a non-empty identifier of at most 128 characters`);
      }
      safe[key] = value;
      continue;
    }
    const values = enumValues[eventType]?.[key];
    if (typeof value !== "string" || !values?.includes(value)) {
      throw new EventValidationError(`invalid value for attribute: ${key}`);
    }
    safe[key] = value;
  }
  if (eventType === "execution_reported" && !("outcome" in safe)) {
    throw new EventValidationError("execution_reported events require outcome");
  }

  const category: AuditEventCategory = eventType === "execution_reported"
    ? "application"
    : "authentication";
  return Object.freeze({
    schema_version: AUDIT_EVENT_SCHEMA_VERSION,
    event_id: crypto.randomUUID(),
    correlation_id: uuid(options.correlationId ?? crypto.randomUUID(), "correlation_id"),
    timestamp: timestamp(options.timestamp),
    category,
    event_type: eventType,
    attributes: Object.freeze(safe),
  });
}

export type EventSink = (event: AuditEvent) => void | Promise<void>;
export type JsonlWriter = (line: string) => void | Promise<void>;
export interface EventSinkHooks {
  redact?: (event: AuditEvent) => Readonly<Record<string, unknown>>;
  retain?: (event: AuditEvent) => boolean;
}

/** Call a sink without letting its failure affect the authorization flow. */
export async function emitAuditEvent(event: AuditEvent, sink: EventSink): Promise<void> {
  try {
    await sink(event);
  } catch {
    // Audit delivery must not change authorization outcomes.
  }
}

/** Create a JSONL sink over any writer (for example, a file or stdout adapter). */
export function createJsonlSink(writeLine: JsonlWriter): EventSink {
  return (event) => writeLine(`${JSON.stringify(event)}\n`);
}

/** Explicit callback-sink adapter for callback-oriented integrations. */
export function createCallbackSink(callback: EventSink): EventSink {
  return (event) => callback(event);
}

/** Apply optional attribute-redaction and retention hooks before a sink. */
export function createConfiguredSink(sink: EventSink, hooks: EventSinkHooks = {}): EventSink {
  return async (event) => {
    if (hooks.retain && !hooks.retain(event)) return;
    const checked = createAuditEvent(event.event_type, {
      correlationId: event.correlation_id,
      timestamp: event.timestamp,
      attributes: hooks.redact?.(event) ?? event.attributes,
    });
    await sink(Object.freeze({ ...checked, event_id: event.event_id }));
  };
}
