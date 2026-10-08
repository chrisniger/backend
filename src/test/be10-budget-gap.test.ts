/**
 * BE-10 credit exhaustion gap tests.
 *
 * A credit_exhausted run must leave an explicit gap per affected indicator,
 * carry the last successful update timestamp when it is known, and never
 * fabricate a timestamp or an observation.
 */

import { describe, expect, it } from "vitest";

import {
  persistCreditExhaustionGaps,
  type CreditExhaustionReport,
  type LatestObservationLookup,
} from "../../supabase/functions/copernicus-data/budget-gap";
import type { Phase1Indicator } from "../../supabase/functions/copernicus-data/domain";
import { FakeBudgetStore, fakePolicy } from "./be10-budget-store-fixture";

const REPORT: CreditExhaustionReport = {
  policyId: "policy-1",
  accountingPeriod: "2026-10-08",
  regionKey: "vembanad",
  sourceKey: "sentinel-2-l2a",
  indicators: ["ndti", "ndci", "ndwi"],
  budgetSnapshot: { measurementUnit: "request_count", limitValue: 1, usedUnits: 1 },
  detectedAt: "2026-10-08T02:30:00.000Z",
};

function lookup(observedAt: Partial<Record<Phase1Indicator, string | null>>): LatestObservationLookup {
  return {
    async latestObservedAt({ indicator }) {
      return observedAt[indicator] ?? null;
    },
  };
}

describe("BE-10 credit exhaustion gaps", () => {
  it("records one gap per affected indicator with the last successful update", async () => {
    const budget = new FakeBudgetStore([fakePolicy(1)]);
    const times: Partial<Record<Phase1Indicator, string | null>> = {
      ndti: "2026-10-07T00:00:00.000Z",
      ndci: "2026-10-07T00:00:00.000Z",
      ndwi: "2026-10-07T00:00:00.000Z",
    };

    const written = await persistCreditExhaustionGaps(budget, lookup(times), REPORT);

    expect(written).toHaveLength(3);
    const gaps = await budget.findCreditGaps({ policyId: "policy-1", accountingPeriod: "2026-10-08" });
    expect(gaps.map((gap) => gap.indicator).sort()).toEqual(["ndci", "ndti", "ndwi"]);
    expect(gaps.every((gap) => gap.lastSuccessfulObservedAt === "2026-10-07T00:00:00.000Z")).toBe(true);
    expect(gaps.every((gap) => gap.budgetSnapshot.limitValue === 1)).toBe(true);
  });

  it("records null rather than inventing a last-successful timestamp", async () => {
    const budget = new FakeBudgetStore([fakePolicy(1)]);
    const failing: LatestObservationLookup = {
      async latestObservedAt() {
        throw new Error("observation read failed");
      },
    };

    const written = await persistCreditExhaustionGaps(budget, failing, REPORT);

    expect(written).toHaveLength(3);
    expect(written.every((gap) => gap.lastSuccessfulObservedAt === null)).toBe(true);
  });

  it("is idempotent per indicator and accounting period", async () => {
    const budget = new FakeBudgetStore([fakePolicy(1)]);
    const store = lookup({ ndti: "2026-10-07T00:00:00.000Z" });

    await persistCreditExhaustionGaps(budget, store, REPORT);
    await persistCreditExhaustionGaps(budget, store, REPORT);

    const gaps = await budget.findCreditGaps({ policyId: "policy-1", accountingPeriod: "2026-10-08" });
    expect(gaps).toHaveLength(3);
  });

  it("only covers the indicators the report names", async () => {
    const budget = new FakeBudgetStore([fakePolicy(1)]);
    const written = await persistCreditExhaustionGaps(budget, lookup({}), {
      ...REPORT,
      indicators: ["ndci"],
    });

    expect(written.map((gap) => gap.indicator)).toEqual(["ndci"]);
    const gaps = await budget.findCreditGaps({ policyId: "policy-1", accountingPeriod: "2026-10-08" });
    expect(gaps).toHaveLength(1);
  });
});
