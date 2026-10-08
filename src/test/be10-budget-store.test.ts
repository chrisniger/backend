/**
 * BE-10 budget persistence / accounting tests.
 *
 * These exercise the budget store contract against the in-memory fake: the
 * period counter, the atomic reservation boundary (including concurrent
 * callers), usage reconstruction, credit gaps and notification dedup. The real
 * row-lock guarantee is in the SQL function and is validated live later.
 */

import { describe, expect, it } from "vitest";

import {
  adminThresholdDedupKey,
  consumedUnitsFor,
  reservationDisposition,
  userStaleDataDedupKey,
  utcAccountingPeriod,
  type BudgetUsageRecord,
} from "../../supabase/functions/copernicus-data/budget-domain";
import { FakeBudgetStore, fakePolicy } from "./be10-budget-store-fixture";

const DAY_ONE = new Date("2026-10-08T02:30:00.000Z");
const DAY_TWO = new Date("2026-10-09T02:30:00.000Z");

function usageRecord(
  requestId: string,
  now: Date,
  overrides: Partial<BudgetUsageRecord> = {},
): BudgetUsageRecord {
  return {
    requestId,
    occurredAt: now.toISOString(),
    accountingPeriod: utcAccountingPeriod(now),
    policyId: "policy-1",
    reservationId: `reservation-${requestId}`,
    regionKey: "vembanad",
    sourceKey: "sentinel-2-l2a",
    polygonRef: "whole_area",
    geometrySnapshot: { bbox: [76.3, 9.48, 76.45, 9.65] },
    outcome: "success",
    httpStatus: 200,
    requestBytes: 100,
    responseBytes: 200,
    providerReportedCost: null,
    costUnit: null,
    costProvenance: "not_exposed_by_provider",
    reservedUnits: 1,
    consumedUnits: 1,
    failureClass: null,
    runReference: null,
    ...overrides,
  };
}

function store(limit = 10): FakeBudgetStore {
  return new FakeBudgetStore([fakePolicy(limit)]);
}

describe("BE-10 reservation accounting", () => {
  it("grants the first request against zero recorded usage", async () => {
    const budget = store(5);
    const outcome = await budget.reserve({ requestId: "req-1", units: 1, now: DAY_ONE });
    expect(outcome.granted).toBe(true);
    if (!outcome.granted) return;
    expect(outcome.reservation.usedUnits).toBe(1);
    expect(outcome.reservation.remainingUnits).toBe(4);
    expect(outcome.reservation.accountingPeriod).toBe("2026-10-08");
  });

  it("accounts one successful call as consumed", async () => {
    const budget = store(5);
    const outcome = await budget.reserve({ requestId: "req-1", units: 1, now: DAY_ONE });
    expect(outcome.granted).toBe(true);
    const disposition = reservationDisposition("success");
    expect(disposition).toBe("consume");
    if (disposition !== "retain") await budget.reconcile("req-1", disposition);
    await budget.recordUsage(
      usageRecord("req-1", DAY_ONE, { consumedUnits: consumedUnitsFor("success", 1) }),
    );

    const totals = await budget.sumUsage("policy-1", "2026-10-08");
    expect(totals.consumedUnits).toBe(1);
    expect(totals.reservedUnits).toBe(1);
    // The live counter counts the reservation once, not once per column.
    expect(await budget.committedUnits("policy-1", "2026-10-08")).toBe(1);
    expect(budget.usage).toHaveLength(1);
  });

  it("allows multiple calls below the ceiling", async () => {
    const budget = store(10);
    for (let index = 0; index < 3; index += 1) {
      const outcome = await budget.reserve({ requestId: `req-${index}`, units: 1, now: DAY_ONE });
      expect(outcome.granted).toBe(true);
    }
    expect(budget.reservations.filter((reservation) => reservation.state === "reserved")).toHaveLength(3);
  });

  it("grants the request that exactly fills the ceiling and denies the next", async () => {
    const budget = store(3);
    for (let index = 0; index < 3; index += 1) {
      expect((await budget.reserve({ requestId: `req-${index}`, units: 1, now: DAY_ONE })).granted).toBe(true);
    }
    const denied = await budget.reserve({ requestId: "req-over", units: 1, now: DAY_ONE });
    expect(denied.granted).toBe(false);
    if (denied.granted === false) {
      expect(denied.reason).toBe("exhausted");
      expect(denied.snapshot.usedUnits).toBe(3);
      expect(denied.snapshot.limitValue).toBe(3);
    }
  });

  it("reports exhaustion at 100% usage", async () => {
    const budget = store(1);
    expect((await budget.reserve({ requestId: "req-1", units: 1, now: DAY_ONE })).granted).toBe(true);
    const denied = await budget.reserve({ requestId: "req-2", units: 1, now: DAY_ONE });
    expect(denied.granted).toBe(false);
    // Explicit `=== false` because this project typechecks without
    // strictNullChecks, where truthiness narrowing on a literal is not applied.
    if (denied.granted === false) {
      expect(denied.reason).toBe("exhausted");
    }
  });

  it("fails closed with not_configured when no policy is active", async () => {
    const budget = new FakeBudgetStore([]);
    const outcome = await budget.reserve({ requestId: "req-1", units: 1, now: DAY_ONE });
    expect(outcome.granted).toBe(false);
    if (outcome.granted === false) {
      expect(outcome.reason).toBe("not_configured");
      expect(outcome.snapshot.limitValue).toBeNull();
      expect(outcome.snapshot.policyId).toBeNull();
    }
  });

  it("cannot exceed the ceiling under concurrent reservations", async () => {
    const budget = store(5);
    const attempts = await Promise.all(
      Array.from({ length: 20 }, (_value, index) =>
        budget.reserve({ requestId: `req-${index}`, units: 1, now: DAY_ONE }),
      ),
    );

    const granted = attempts.filter((outcome) => outcome.granted);
    expect(granted).toHaveLength(5);
    expect(attempts.filter((outcome) => !outcome.granted)).toHaveLength(15);
    expect(
      budget.reservations
        .filter((reservation) => reservation.state === "reserved" || reservation.state === "consumed")
        .reduce((total, reservation) => total + reservation.reservedUnits, 0),
    ).toBe(5);
  });

  it("starts a fresh counter when the UTC period rolls over", async () => {
    const budget = store(1);
    expect((await budget.reserve({ requestId: "req-1", units: 1, now: DAY_ONE })).granted).toBe(true);
    expect((await budget.reserve({ requestId: "req-2", units: 1, now: DAY_ONE })).granted).toBe(false);
    expect((await budget.reserve({ requestId: "req-3", units: 1, now: DAY_TWO })).granted).toBe(true);
  });

  it("reflects a ceiling increase and decrease without a redeploy", async () => {
    const budget = store(2);
    await budget.reserve({ requestId: "req-1", units: 1, now: DAY_ONE });
    await budget.reserve({ requestId: "req-2", units: 1, now: DAY_ONE });
    expect((await budget.reserve({ requestId: "req-3", units: 1, now: DAY_ONE })).granted).toBe(false);

    budget.setPolicyLimit(3);
    expect((await budget.reserve({ requestId: "req-3", units: 1, now: DAY_ONE })).granted).toBe(true);

    budget.setPolicyLimit(1);
    expect((await budget.reserve({ requestId: "req-4", units: 1, now: DAY_ONE })).granted).toBe(false);
  });

  it("frees capacity when a definitive rejection is released", async () => {
    const budget = store(1);
    expect((await budget.reserve({ requestId: "req-1", units: 1, now: DAY_ONE })).granted).toBe(true);
    const disposition = reservationDisposition("non_2xx");
    expect(disposition).toBe("release");
    if (disposition !== "retain") await budget.reconcile("req-1", disposition);
    expect((await budget.reserve({ requestId: "req-2", units: 1, now: DAY_ONE })).granted).toBe(true);
  });

  it("keeps capacity committed when an outcome is uncertain", async () => {
    const budget = store(1);
    expect((await budget.reserve({ requestId: "req-1", units: 1, now: DAY_ONE })).granted).toBe(true);
    // A timeout retains its reservation: the request is not reconciled at all.
    expect(reservationDisposition("timeout")).toBe("retain");
    expect(budget.reservations[0]?.state).toBe("reserved");
    expect((await budget.reserve({ requestId: "req-2", units: 1, now: DAY_ONE })).granted).toBe(false);
  });

  it("does not reserve twice for a replayed request id", async () => {
    const budget = store(5);
    await budget.reserve({ requestId: "req-1", units: 1, now: DAY_ONE });
    const replay = await budget.reserve({ requestId: "req-1", units: 1, now: DAY_ONE });
    expect(replay.granted).toBe(true);
    expect(budget.reservations).toHaveLength(1);
  });
});

describe("BE-10 usage history and gaps", () => {
  it("records append-only usage keyed by request id", async () => {
    const budget = store(10);
    await budget.recordUsage(usageRecord("req-1", DAY_ONE, { outcome: "success" }));
    await budget.recordUsage(usageRecord("req-1", DAY_ONE, { outcome: "non_2xx", httpStatus: 400 }));
    // A repeated request id is ignored rather than overwriting the attempt.
    expect(budget.usage).toHaveLength(1);
    expect(budget.usage[0]?.outcome).toBe("success");
  });

  it("records every outcome, including a timeout, for daily reconstruction", async () => {
    const budget = store(10);
    await budget.recordUsage(usageRecord("req-1", DAY_ONE, { outcome: "success" }));
    await budget.recordUsage(
      usageRecord("req-2", DAY_ONE, { outcome: "timeout", httpStatus: null, consumedUnits: 0 }),
    );
    await budget.recordUsage(
      usageRecord("req-3", DAY_ONE, { outcome: "non_2xx", httpStatus: 502, consumedUnits: 0 }),
    );

    const totals = await budget.sumUsage("policy-1", "2026-10-08");
    expect(budget.usage.map((record) => record.outcome).sort()).toEqual([
      "non_2xx",
      "success",
      "timeout",
    ]);
    expect(totals.consumedUnits).toBe(1);
  });

  it("upserts one credit_exhausted gap per indicator and period", async () => {
    const budget = store(1);
    const base = {
      policyId: "policy-1",
      accountingPeriod: "2026-10-08",
      regionKey: "vembanad",
      sourceKey: "sentinel-2-l2a",
      lastSuccessfulObservedAt: "2026-10-07T00:00:00.000Z",
      budgetSnapshot: { unit: "request_count", limit: 1, used: 1 },
      detectedAt: "2026-10-08T02:30:00.000Z",
    };
    await budget.upsertCreditGap({ ...base, indicator: "ndti" });
    await budget.upsertCreditGap({ ...base, indicator: "ndci" });
    await budget.upsertCreditGap({ ...base, indicator: "ndti" });
    await budget.upsertCreditGap({ ...base, indicator: "ndwi", accountingPeriod: "2026-10-09" });

    const gaps = await budget.findCreditGaps({ policyId: "policy-1", accountingPeriod: "2026-10-08" });
    expect(gaps.map((gap) => gap.indicator).sort()).toEqual(["ndci", "ndti"]);
    expect(gaps.every((gap) => gap.lastSuccessfulObservedAt === "2026-10-07T00:00:00.000Z")).toBe(true);
  });
});

describe("BE-10 notification dedup", () => {
  it("claims a threshold notification once per period", async () => {
    const budget = store(10);
    const claim = {
      dedupKey: adminThresholdDedupKey("policy-1", "2026-10-08"),
      policyId: "policy-1",
      accountingPeriod: "2026-10-08",
      kind: "admin_threshold" as const,
      threshold: 70,
      payload: { usagePercent: 70 },
    };

    expect(await budget.claimNotification(claim)).toBe(true);
    expect(await budget.claimNotification(claim)).toBe(false);
    expect(await budget.claimNotification({ ...claim, accountingPeriod: "2026-10-09", dedupKey: adminThresholdDedupKey("policy-1", "2026-10-09") })).toBe(true);
  });

  it("keeps the admin and user stale-data notifications independent", async () => {
    const budget = store(10);
    const admin = adminThresholdDedupKey("policy-1", "2026-10-08");
    const stale = userStaleDataDedupKey("policy-1", "2026-10-08");

    expect(
      await budget.claimNotification({
        dedupKey: stale,
        policyId: "policy-1",
        accountingPeriod: "2026-10-08",
        kind: "user_stale_data",
        threshold: 100,
        payload: {},
      }),
    ).toBe(true);
    expect(
      await budget.claimNotification({
        dedupKey: admin,
        policyId: "policy-1",
        accountingPeriod: "2026-10-08",
        kind: "admin_threshold",
        threshold: 70,
        payload: {},
      }),
    ).toBe(true);
    expect(stale).not.toBe(admin);
  });
});
