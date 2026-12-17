/**
 * Optional, framework-neutral integer-unit authorization budgets.
 *
 * Reserve capacity before executing application work. This helper records
 * authorization capacity; it does not execute or roll back application actions.
 */

export const MAX_SAFE_UNITS = Number.MAX_SAFE_INTEGER;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

export type LedgerStatus =
  | "reserved"
  | "limit"
  | "revoked"
  | "duplicate"
  | "conflict"
  | "full"
  | "unavailable";
export type BudgetOutcome = "reserved" | "approval_required" | "denied";

export class BudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetError";
  }
}

export interface BudgetRecord {
  budgetId: string;
  reservationId: string;
  amountUnits: number;
  limitUnits: number;
  periodSeconds: number;
  periodIndex: number;
  periodEndsAt: number;
  expiresAt: number;
  currency: string | null;
}

/** Implementations must make each operation atomic across application instances. */
export interface BudgetLedger {
  reserve(record: BudgetRecord, now: number): {
    status: LedgerStatus;
    record?: BudgetRecord;
  };
  settle(record: BudgetRecord, actualUnits: number, now: number): boolean;
  release(record: BudgetRecord, now: number): boolean;
  validate(record: BudgetRecord, now: number): boolean;
  revoke(budgetId: string): boolean;
}

export interface Reservation {
  budgetId: string;
  reservationId: string;
  amountUnits: number;
  currency: string | null;
  periodIndex: number;
  periodEndsAt: number;
  expiresAt: number;
}

export interface BudgetDecision {
  outcome: BudgetOutcome;
  reservation?: Reservation;
  reason: string;
}

function integer(value: unknown, name: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new BudgetError(`${name} must be a safe integer >= ${minimum}`);
  }
  return value as number;
}

export interface AuthorizationBudgetOptions {
  currency?: string;
  reservationTtlSeconds?: number;
  escalateToApproval?: boolean;
}

export class AuthorizationBudget {
  readonly budgetId: string;
  readonly limitUnits: number;
  readonly periodSeconds: number;
  readonly currency: string | null;
  readonly reservationTtlSeconds: number;
  readonly escalateToApproval: boolean;
  private readonly ledger: BudgetLedger;

  constructor(
    budgetId: string,
    limitUnits: number,
    periodSeconds: number,
    ledger: BudgetLedger,
    options: AuthorizationBudgetOptions = {},
  ) {
    if (typeof budgetId !== "string" || !IDENTIFIER.test(budgetId)) {
      throw new BudgetError("budgetId must be a 1-256 character ASCII identifier");
    }
    this.budgetId = budgetId;
    this.limitUnits = integer(limitUnits, "limitUnits");
    this.periodSeconds = integer(periodSeconds, "periodSeconds", 1);
    this.reservationTtlSeconds = integer(
      options.reservationTtlSeconds ?? 300,
      "reservationTtlSeconds",
      1,
    );
    const currency = options.currency ?? null;
    if (currency !== null && (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency))) {
      throw new BudgetError("currency must be a three-letter uppercase code");
    }
    const escalate = options.escalateToApproval ?? false;
    if (typeof escalate !== "boolean") {
      throw new BudgetError("escalateToApproval must be a boolean");
    }
    this.currency = currency;
    this.escalateToApproval = escalate;
    this.ledger = ledger;
  }

  private record(reservationId: string, amountUnits: number, now: number): BudgetRecord {
    if (typeof reservationId !== "string" || !IDENTIFIER.test(reservationId)) {
      throw new BudgetError("reservationId must be a 1-256 character ASCII identifier");
    }
    const amount = integer(amountUnits, "amountUnits");
    const timestamp = integer(now, "now");
    const periodIndex = Math.floor(timestamp / this.periodSeconds);
    const periodEndsAt = (periodIndex + 1) * this.periodSeconds;
    const expiresAt = Math.min(timestamp + this.reservationTtlSeconds, periodEndsAt);
    if (!Number.isSafeInteger(periodEndsAt) || !Number.isSafeInteger(expiresAt)) {
      throw new BudgetError("period timestamp exceeds the safe integer range");
    }
    return {
      budgetId: this.budgetId,
      reservationId,
      amountUnits: amount,
      limitUnits: this.limitUnits,
      periodSeconds: this.periodSeconds,
      periodIndex,
      periodEndsAt,
      expiresAt,
      currency: this.currency,
    };
  }

  reserve(reservationId: string, amountUnits: number, now: number): BudgetDecision {
    const request = this.record(reservationId, amountUnits, now);
    if (request.amountUnits > this.limitUnits) return this.limitDecision();
    let result: { status: LedgerStatus; record?: BudgetRecord } | null;
    try {
      result = this.ledger.reserve(request, now);
    } catch {
      result = null;
    }
    if (result === null || typeof result !== "object") {
      return { outcome: "denied", reason: "ledger_unavailable" };
    }
    if (result.status === "reserved" && result.record !== undefined && result.record !== null) {
      const record = result.record;
      if (
        typeof record !== "object" ||
        record.budgetId !== request.budgetId ||
        record.reservationId !== request.reservationId ||
        record.amountUnits !== request.amountUnits ||
        record.limitUnits !== request.limitUnits ||
        record.periodSeconds !== request.periodSeconds ||
        record.periodIndex !== request.periodIndex ||
        record.periodEndsAt !== request.periodEndsAt ||
        record.currency !== request.currency ||
        !Number.isSafeInteger(record.expiresAt) ||
        record.expiresAt <= now ||
        record.expiresAt > request.periodEndsAt ||
        record.expiresAt > request.expiresAt
      ) {
        return { outcome: "denied", reason: "ledger_invalid" };
      }
      return {
        outcome: "reserved",
        reservation: {
          budgetId: this.budgetId,
          reservationId,
          amountUnits: record.amountUnits,
          currency: record.currency,
          periodIndex: record.periodIndex,
          periodEndsAt: record.periodEndsAt,
          expiresAt: record.expiresAt,
        },
        reason: "capacity_reserved",
      };
    }
    if (result.status === "limit") return this.limitDecision();
    return { outcome: "denied", reason: `ledger_${result.status}` };
  }

  private limitDecision(): BudgetDecision {
    return this.escalateToApproval
      ? { outcome: "approval_required", reason: "budget_limit" }
      : { outcome: "denied", reason: "budget_limit" };
  }

  private reservationRecord(reservation: Reservation, now: number): BudgetRecord {
    if (
      reservation === null ||
      typeof reservation !== "object" ||
      reservation.budgetId !== this.budgetId ||
      typeof reservation.reservationId !== "string" ||
      !IDENTIFIER.test(reservation.reservationId) ||
      reservation.currency !== this.currency
    ) {
      throw new BudgetError("reservation does not belong to this budget");
    }
    integer(now, "now");
    const periodIndex = integer(reservation.periodIndex, "periodIndex");
    const periodEndsAt = integer(reservation.periodEndsAt, "periodEndsAt");
    const expiresAt = integer(reservation.expiresAt, "expiresAt");
    if (
      periodEndsAt !== (periodIndex + 1) * this.periodSeconds ||
      !Number.isSafeInteger(periodEndsAt) ||
      expiresAt < 1 ||
      expiresAt > periodEndsAt
    ) {
      throw new BudgetError("reservation period or expiry is invalid");
    }
    return {
      budgetId: this.budgetId,
      reservationId: reservation.reservationId,
      amountUnits: integer(reservation.amountUnits, "amountUnits"),
      limitUnits: this.limitUnits,
      periodSeconds: this.periodSeconds,
      periodIndex,
      periodEndsAt,
      expiresAt,
      currency: reservation.currency,
    };
  }

  settle(reservation: Reservation, actualUnits: number, now: number): boolean {
    const actual = integer(actualUnits, "actualUnits");
    const record = this.reservationRecord(reservation, now);
    if (actual > record.amountUnits) {
      throw new BudgetError("actualUnits cannot exceed the reserved amount");
    }
    try {
      return this.ledger.settle(record, actual, now) === true;
    } catch {
      return false;
    }
  }

  release(reservation: Reservation, now: number): boolean {
    const record = this.reservationRecord(reservation, now);
    try {
      return this.ledger.release(record, now) === true;
    } catch {
      return false;
    }
  }

  validate(reservation: Reservation, now: number): boolean {
    const record = this.reservationRecord(reservation, now);
    try {
      return this.ledger.validate(record, now) === true;
    } catch {
      return false;
    }
  }

  /** Prevent future reservations; false means revocation was not confirmed. */
  revoke(): boolean {
    try {
      return this.ledger.revoke(this.budgetId) === true;
    } catch {
      return false;
    }
  }
}

type Entry = { record: BudgetRecord; state: "reserved" | "settled" | "released"; settled?: number };

/**
 * Bounded, thread-safe reference ledger for a single JavaScript runtime.
 * Multi-process guarantees require an app-provided atomic ledger.
 */
export class InMemoryBudgetLedger implements BudgetLedger {
  private readonly configs = new Map<string, { limitUnits: number; periodSeconds: number; currency: string | null }>();
  private readonly revoked = new Set<string>();
  private readonly records = new Map<string, Entry>();
  readonly maxRecords: number;

  constructor(maxRecords = 10_000) {
    this.maxRecords = integer(maxRecords, "maxRecords", 1);
  }

  private synchronized<T>(operation: () => T): T {
    // Operations are synchronous and contain no await points, so they cannot
    // interleave within a JavaScript isolate.
    return operation();
  }

  private key(budgetId: string, reservationId: string): string {
    return `${budgetId.length}:${budgetId}${reservationId}`;
  }

  private sameRequest(left: BudgetRecord, right: BudgetRecord): boolean {
    return (
      left.budgetId === right.budgetId &&
      left.reservationId === right.reservationId &&
      left.amountUnits === right.amountUnits &&
      left.limitUnits === right.limitUnits &&
      left.periodSeconds === right.periodSeconds &&
      left.periodIndex === right.periodIndex &&
      left.periodEndsAt === right.periodEndsAt &&
      left.currency === right.currency
    );
  }

  reserve(record: BudgetRecord, now: number): { status: LedgerStatus; record?: BudgetRecord } {
    return this.synchronized<{ status: LedgerStatus; record?: BudgetRecord }>(() => {
      const key = this.key(record.budgetId, record.reservationId);
      const existing = this.records.get(key);
      if (existing !== undefined) {
        if (!this.sameRequest(existing.record, record)) return { status: "conflict" };
        if (existing.state === "reserved") {
          if (now >= existing.record.expiresAt) {
            return { status: "duplicate" };
          }
          return { status: "reserved", record: existing.record };
        }
        return { status: "duplicate" };
      }
      if (this.revoked.has(record.budgetId)) return { status: "revoked" };
      const config = this.configs.get(record.budgetId);
      if (
        config !== undefined &&
        (config.limitUnits !== record.limitUnits ||
          config.periodSeconds !== record.periodSeconds ||
          config.currency !== record.currency)
      ) {
        return { status: "conflict" };
      }
      const extraRevocations = [...this.revoked].filter((id) => !this.configs.has(id)).length;
      const currentSlots = this.configs.size + extraRevocations + this.records.size;
      const neededSlots = config === undefined ? 2 : 1;
      if (currentSlots + neededSlots > this.maxRecords) {
        return { status: "full" };
      }
      let used = 0;
      for (const entry of this.records.values()) {
        const other = entry.record;
        if (other.budgetId !== record.budgetId || other.periodIndex !== record.periodIndex) continue;
        // Expiry blocks new execution, but does not prove that already-started work was abandoned.
        if (entry.state === "reserved") used += other.amountUnits;
        else if (entry.state === "settled") used += entry.settled ?? 0;
      }
      if (used + record.amountUnits > record.limitUnits) return { status: "limit" };
      if (config === undefined) {
        this.configs.set(record.budgetId, {
          limitUnits: record.limitUnits,
          periodSeconds: record.periodSeconds,
          currency: record.currency,
        });
      }
      this.records.set(key, { record, state: "reserved" });
      return { status: "reserved", record };
    });
  }

  private entry(record: BudgetRecord): [string, Entry] | undefined {
    const key = this.key(record.budgetId, record.reservationId);
    const entry = this.records.get(key);
    return entry !== undefined &&
      this.sameRequest(entry.record, record) &&
      entry.record.expiresAt === record.expiresAt
      ? [key, entry]
      : undefined;
  }

  settle(record: BudgetRecord, actualUnits: number, now: number): boolean {
    return this.synchronized<boolean>(() => {
      const found = this.entry(record);
      if (found === undefined) return false;
      const [key, entry] = found;
      if (entry.state === "settled") return entry.settled === actualUnits;
      if (entry.state !== "reserved") return false;
      this.records.set(key, { record: entry.record, state: "settled", settled: actualUnits });
      return true;
    });
  }

  release(record: BudgetRecord, now: number): boolean {
    return this.synchronized<boolean>(() => {
      const found = this.entry(record);
      if (found === undefined) return false;
      const [key, entry] = found;
      if (entry.state === "released") return true;
      if (entry.state !== "reserved") return false;
      this.records.set(key, { record: entry.record, state: "released" });
      return true;
    });
  }

  validate(record: BudgetRecord, now: number): boolean {
    return this.synchronized<boolean>(() => {
      const found = this.entry(record);
      if (found === undefined) return false;
      const [key, entry] = found;
      if (
        entry.state !== "reserved" ||
        this.revoked.has(record.budgetId) ||
        now >= entry.record.expiresAt
      ) {
        return false;
      }
      return true;
    });
  }

  revoke(budgetId: string): boolean {
    return this.synchronized<boolean>(() => {
      const extraRevocations = [...this.revoked].filter((id) => !this.configs.has(id)).length;
      if (
        !this.configs.has(budgetId) &&
        !this.revoked.has(budgetId) &&
        this.configs.size + extraRevocations + this.records.size >= this.maxRecords
      ) {
        return false;
      }
      this.revoked.add(budgetId);
      return true;
    });
  }
}
