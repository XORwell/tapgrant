import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AuthorizationBudget,
  BudgetError,
  InMemoryBudgetLedger,
  type BudgetRecord,
} from "../src/index.ts";

function budget(
  ledger = new InMemoryBudgetLedger(),
  options: { limit?: number; period?: number; currency?: string; reservationTtlSeconds?: number; escalateToApproval?: boolean } = {},
): AuthorizationBudget {
  return new AuthorizationBudget(
    "account-1",
    options.limit ?? 10,
    options.period ?? 60,
    ledger,
    {
      currency: options.currency,
      reservationTtlSeconds: options.reservationTtlSeconds,
      escalateToApproval: options.escalateToApproval,
    },
  );
}

describe("authorization budgets", () => {
  it("enforces exact period limits and resets at the boundary", () => {
    const gate = budget(new InMemoryBudgetLedger(), { limit: 5 });
    const first = gate.reserve("a", 3, 59);
    const second = gate.reserve("b", 2, 59);
    assert.equal(first.outcome, "reserved");
    assert.equal(second.outcome, "reserved");
    assert.equal(first.reservation?.expiresAt, 60);
    assert.equal(gate.reserve("c", 1, 59).reason, "budget_limit");
    assert.equal(gate.reserve("d", 5, 60).outcome, "reserved");
  });

  it("uses safe integer units and explicit currency", () => {
    const gate = budget(new InMemoryBudgetLedger(), { limit: 500, currency: "EUR" });
    const result = gate.reserve("payment-1", 500, 0);
    assert.equal(result.outcome, "reserved");
    assert.equal(result.reservation?.currency, "EUR");
    assert.throws(() => gate.reserve("float", 1.5, 1), /integer/);
    assert.throws(
      () => new AuthorizationBudget("bad", 10, 60, new InMemoryBudgetLedger(), { currency: "eur" }),
      /currency/,
    );
    assert.throws(
      () => new AuthorizationBudget("bad", Number.MAX_SAFE_INTEGER + 1, 60, new InMemoryBudgetLedger()),
      /safe integer/,
    );
  });

  it("makes duplicate reservation requests idempotent and rejects conflicting reuse", () => {
    const gate = budget();
    const original = gate.reserve("same", 4, 10);
    const duplicate = gate.reserve("same", 4, 11);
    assert.equal(original.outcome, "reserved");
    assert.deepEqual(duplicate.reservation, original.reservation);
    assert.equal(gate.reserve("same", 5, 11).outcome, "denied");
    assert.equal(gate.reserve("other", 7, 11).reason, "budget_limit");
  });

  it("settles and releases idempotently without allowing terminal reuse", () => {
    const gate = budget();
    const reservation = gate.reserve("settle", 6, 10).reservation!;
    assert.equal(gate.settle(reservation, 3, 11), true);
    assert.equal(gate.settle(reservation, 3, 12), true);
    assert.equal(gate.settle(reservation, 2, 12), false);
    assert.equal(gate.reserve("after-settle", 7, 12).outcome, "reserved");
    assert.throws(() => gate.settle(reservation, 7, 12), /cannot exceed/);

    const releaseGate = budget(new InMemoryBudgetLedger(), { limit: 5 });
    const released = releaseGate.reserve("release", 5, 12).reservation!;
    assert.equal(releaseGate.release(released, 13), true);
    assert.equal(releaseGate.release(released, 14), true);
    assert.equal(releaseGate.settle(released, 1, 14), false);
    assert.equal(releaseGate.reserve("after-release", 5, 14).outcome, "reserved");
  });

  it("expires execution authority but holds capacity until settlement or release", () => {
    const gate = budget(new InMemoryBudgetLedger(), { limit: 5, reservationTtlSeconds: 10 });
    const reservation = gate.reserve("expires", 5, 1).reservation!;
    assert.equal(gate.validate(reservation, 10), true);
    assert.equal(gate.validate(reservation, 11), false);
    assert.equal(gate.reserve("expires", 5, 11).reason, "ledger_duplicate");
    assert.equal(gate.reserve("fresh", 1, 11).reason, "budget_limit");
    assert.equal(gate.settle(reservation, 4, 11), true);
    assert.equal(gate.reserve("fresh", 1, 11).outcome, "reserved");
    assert.equal(gate.reserve("full", 1, 11).reason, "budget_limit");
    assert.equal(gate.reserve("next-period", 5, 60).outcome, "reserved");

    const releaseGate = budget(new InMemoryBudgetLedger(), {
      limit: 5,
      reservationTtlSeconds: 10,
    });
    const unused = releaseGate.reserve("unused", 5, 1).reservation!;
    assert.equal(releaseGate.validate(unused, 11), false);
    assert.equal(releaseGate.release(unused, 11), true);
    assert.equal(releaseGate.reserve("fresh", 5, 11).outcome, "reserved");
  });

  it("revokes new and outstanding unstarted reservations", () => {
    const gate = budget();
    const reservation = gate.reserve("live", 3, 10).reservation!;
    assert.equal(gate.validate(reservation, 11), true);
    assert.equal(gate.revoke(), true);
    assert.equal(gate.validate(reservation, 11), false);
    assert.equal(gate.reserve("new", 1, 11).reason, "ledger_revoked");
  });

  it("escalates only on known limit exhaustion and fails closed on ledger errors", () => {
    class BrokenLedger extends InMemoryBudgetLedger {
      override reserve(_record: BudgetRecord, _now: number): { status: "unavailable" } {
        throw new Error("offline");
      }
    }
    const escalated = budget(new InMemoryBudgetLedger(), { limit: 2, escalateToApproval: true });
    assert.equal(escalated.reserve("first", 2, 0).outcome, "reserved");
    assert.equal(escalated.reserve("over", 1, 0).outcome, "approval_required");
    const broken = budget(new BrokenLedger(), { limit: 2, escalateToApproval: true });
    const denied = broken.reserve("offline", 1, 0);
    assert.equal(denied.outcome, "denied");
    assert.equal(denied.reason, "ledger_unavailable");
    assert.equal(denied.reservation, undefined);
  });

  it("fails closed when post-reservation accounting is unavailable", () => {
    class FlakyLedger extends InMemoryBudgetLedger {
      fail = false;
      override settle(record: BudgetRecord, actualUnits: number, now: number): boolean {
        if (this.fail) throw new Error("offline");
        return super.settle(record, actualUnits, now);
      }
      override revoke(budgetId: string): boolean {
        if (this.fail) throw new Error("offline");
        return super.revoke(budgetId);
      }
    }
    const ledger = new FlakyLedger();
    const gate = budget(ledger);
    const reservation = gate.reserve("r", 1, 0).reservation!;
    ledger.fail = true;
    assert.equal(gate.settle(reservation, 1, 1), false);
    assert.equal(gate.revoke(), false);
  });

  it("fails closed on partial reserve responses and non-boolean validation", () => {
    class PartialLedger extends InMemoryBudgetLedger {
      override reserve(_record: BudgetRecord, _now: number): { status: "reserved" } {
        return { status: "reserved" };
      }
    }
    const partial = budget(new PartialLedger());
    assert.equal(partial.reserve("partial", 1, 0).outcome, "denied");

    class TruthyLedger extends InMemoryBudgetLedger {
      override validate(_record: BudgetRecord, _now: number): boolean {
        return "true" as unknown as boolean;
      }
    }
    const gate = budget(new TruthyLedger());
    const reservation = gate.reserve("valid", 1, 0).reservation!;
    assert.equal(gate.validate(reservation, 1), false);
  });

  it("fails closed when the bounded reference ledger is full", () => {
    const gate = budget(new InMemoryBudgetLedger(2), { limit: 10 });
    assert.equal(gate.reserve("one", 1, 0).outcome, "reserved");
    assert.equal(gate.reserve("two", 1, 0).reason, "ledger_full");
  });

  it("serializes concurrent synchronous reservations within one JS isolate", async () => {
    const gate = budget(new InMemoryBudgetLedger(), { limit: 7 });
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        Promise.resolve().then(() => gate.reserve(`r-${i}`, 1, 10)),
      ),
    );
    assert.equal(results.filter((result) => result.outcome === "reserved").length, 7);
    assert.equal(results.filter((result) => result.outcome === "denied").length, 23);
  });

  it("rejects malformed configuration", () => {
    assert.throws(() => budget(new InMemoryBudgetLedger(), { period: 0 }), BudgetError);
  });
});
