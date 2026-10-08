/**
 * BE-10 budget domain tests.
 *
 * These cover the pure accounting rules the guard depends on: the UTC
 * accounting period, the outcome-to-reservation disposition, the 70% threshold
 * boundary, the notification dedup keys, and usage-record validation.
 */

import { describe, expect, it } from "vitest";

import {
  ADMIN_USAGE_THRESHOLD_PERCENT,
  adminThresholdCrossed,
  adminThresholdDedupKey,
  assertValidUsageRecord,
  consumedUnitsFor,
  reservationDisposition,
  reservationOutcomeFromRpc,
  usagePercent,
  userStaleDataDedupKey,
  utcAccountingPeriod,
  utcPeriodResetsAt,
  type BudgetUsageRecord,
} from "../../supabase/functions/copernicus-data/budget-domain";

function usageRecord(overrides: Partial<BudgetUsageRecord> = {}): BudgetUsageRecord {
  return {
    requestId: "req-1",
    occurredAt: "2026-10-08T02:30:00.000Z",
    accountingPeriod: "2026-10-08",
    policyId: "policy-1",
    reservationId: "reservation-1",
    regionKey: "vembanad",
    sourceKey: "sentinel-2-l2a",
    polygonRef: "whole_area",
    geometrySnapshot: { bbox: [76.3, 9.48, 76.45, 9.65] },
    outcome: "success",
    httpStatus: 200,
    requestBytes: 1024,
    responseBytes: 2048,
    providerReportedCost: null,
    costUnit: null,
    costProvenance: "not_exposed_by_provider",
    reservedUnits: 1,
    consumedUnits: 1,
    failureClass: null,
    runReference: "run-1",
    ...overrides,
  };
}

describe("UTC accounting period", () => {
  it("uses the UTC calendar day, not a local day", () => {
    expect(utcAccountingPeriod(new Date("2026-10-08T00:00:00.000Z"))).toBe("2026-10-08");
    expect(utcAccountingPeriod(new Date("2026-10-08T23:59:59.999Z"))).toBe("2026-10-08");
    expect(utcAccountingPeriod(new Date("2026-10-09T00:00:00.000Z"))).toBe("2026-10-09");
  });

  it("resets at the next UTC midnight, strictly after the instant", () => {
    expect(utcPeriodResetsAt(new Date("2026-10-08T02:30:00.000Z"))).toBe("2026-10-09T00:00:00.000Z");
    expect(utcPeriodResetsAt(new Date("2026-10-08T23:59:59.999Z"))).toBe("2026-10-09T00:00:00.000Z");
    expect(utcPeriodResetsAt(new Date("2026-10-09T00:00:00.000Z"))).toBe("2026-10-10T00:00:00.000Z");
  });
});

describe("reservation disposition", () => {
  it("consumes a successful attempt", () => {
    expect(reservationDisposition("success")).toBe("consume");
  });

  it("releases a definitive non-2XX rejection", () => {
    // The provider documents that only a 2XX response reduces the balance.
    expect(reservationDisposition("non_2xx")).toBe("release");
  });

  it("releases when no chargeable request was issued", () => {
    expect(reservationDisposition("not_attempted")).toBe("release");
  });

  it("retains a reservation when no response was received", () => {
    expect(reservationDisposition("timeout")).toBe("retain");
    expect(reservationDisposition("transport_error")).toBe("retain");
    expect(reservationDisposition("uncertain")).toBe("retain");
  });

  it("consumes capacity only for a success", () => {
    expect(consumedUnitsFor("success", 3)).toBe(3);
    expect(consumedUnitsFor("timeout", 3)).toBe(0);
    expect(consumedUnitsFor("non_2xx", 3)).toBe(0);
  });
});

describe("reserve_budget RPC mapping", () => {
  // PostgREST returns numeric columns as strings, so the mapper must coerce.
  const grantedRow = {
    granted: true,
    denial_reason: null,
    reservation_id: "reservation-1",
    policy_id: "policy-1",
    accounting_period: "2026-10-08",
    limit_value: "10",
    used_units: "4",
    remaining_units: "6",
    resets_at: "2026-10-09T00:00:00+00:00",
  };

  it("records the requested units as the reserved amount", () => {
    // Regression: the RPC does not return a `reserved_units` column, so reading
    // one recorded zero accounting units for every settled attempt.
    const outcome = reservationOutcomeFromRpc(grantedRow, 1);
    expect(outcome.granted).toBe(true);
    if (!outcome.granted) throw new Error("expected a granted reservation");
    expect(outcome.reservation.reservedUnits).toBe(1);
    expect(outcome.reservation.usedUnits).toBe(4);
    expect(outcome.reservation.limitValue).toBe(10);
    expect(outcome.reservation.remainingUnits).toBe(6);
    expect(outcome.reservation.accountingPeriod).toBe("2026-10-08");
    expect(outcome.reservation.policyId).toBe("policy-1");
  });

  it("reports an exhausted denial with the period snapshot", () => {
    const outcome = reservationOutcomeFromRpc(
      { ...grantedRow, granted: false, denial_reason: "exhausted", reservation_id: null },
      1,
    );
    expect(outcome).toEqual({
      granted: false,
      reason: "exhausted",
      snapshot: {
        policyId: "policy-1",
        measurementUnit: "request_count",
        limitValue: 10,
        usedUnits: 4,
        accountingPeriod: "2026-10-08",
        resetsAt: "2026-10-09T00:00:00+00:00",
      },
    });
  });

  it("reports a not_configured denial with null accounting", () => {
    const outcome = reservationOutcomeFromRpc(
      {
        granted: false,
        denial_reason: "not_configured",
        reservation_id: null,
        policy_id: null,
        accounting_period: null,
        limit_value: null,
        used_units: null,
        remaining_units: null,
        resets_at: null,
      },
      1,
    );
    expect(outcome).toEqual({
      granted: false,
      reason: "not_configured",
      snapshot: {
        policyId: null,
        measurementUnit: null,
        limitValue: null,
        usedUnits: null,
        accountingPeriod: null,
        resetsAt: null,
      },
    });
  });
});

describe("70% admin threshold", () => {
  it("computes usage as a percentage of the ceiling", () => {
    expect(usagePercent(69, 100)).toBe(69);
    expect(usagePercent(7, 10)).toBe(ADMIN_USAGE_THRESHOLD_PERCENT);
    expect(usagePercent(0, 0)).toBe(0);
  });

  it("does not cross below 70%", () => {
    expect(adminThresholdCrossed(69, 100)).toBe(false);
  });

  it("crosses at exactly 70%", () => {
    expect(adminThresholdCrossed(70, 100)).toBe(true);
    expect(adminThresholdCrossed(7, 10)).toBe(true);
  });

  it("stays crossed at 100%", () => {
    expect(adminThresholdCrossed(100, 100)).toBe(true);
    expect(adminThresholdCrossed(12, 10)).toBe(true);
  });

  it("derives stable, distinct dedup keys per period and kind", () => {
    const admin = adminThresholdDedupKey("policy-1", "2026-10-08");
    expect(admin).toBe(adminThresholdDedupKey("policy-1", "2026-10-08"));
    expect(admin).toBe("policy-1|2026-10-08|admin_threshold|70");
    expect(adminThresholdDedupKey("policy-1", "2026-10-09")).not.toBe(admin);
    expect(userStaleDataDedupKey("policy-1", "2026-10-08")).toBe(
      "policy-1|2026-10-08|user_stale_data|100",
    );
    expect(userStaleDataDedupKey("policy-1", "2026-10-08")).not.toBe(admin);
  });
});

describe("usage record validation", () => {
  it("accepts a well-formed record and a missing provider cost", () => {
    expect(() => assertValidUsageRecord(usageRecord())).not.toThrow();
    expect(() =>
      assertValidUsageRecord(usageRecord({ providerReportedCost: null, costUnit: null })),
    ).not.toThrow();
  });

  it("rejects a negative response payload size", () => {
    expect(() => assertValidUsageRecord(usageRecord({ responseBytes: -1 }))).toThrow(/responseBytes/);
  });

  it("rejects an unsupported outcome", () => {
    expect(() =>
      assertValidUsageRecord(usageRecord({ outcome: "bogus" as BudgetUsageRecord["outcome"] })),
    ).toThrow(/outcome/);
  });

  it("rejects negative consumed units and a malformed HTTP status", () => {
    expect(() => assertValidUsageRecord(usageRecord({ consumedUnits: -1 }))).toThrow(/units/);
    expect(() => assertValidUsageRecord(usageRecord({ httpStatus: 2000 }))).toThrow(/httpStatus/);
  });
});
