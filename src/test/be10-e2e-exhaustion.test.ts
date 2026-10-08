/**
 * BE-10 end-to-end: exhaustion and recovery.
 *
 * Chains the guard, BE-4 ingestion, gap persistence and notifications with
 * fakes to prove the whole flow: a successful run persists observations and
 * consumes capacity; the next run in the same period is skipped with a
 * credit_exhausted result, records gaps for every affected indicator and leaves
 * the existing observations untouched; a new UTC period resumes ingestion.
 *
 * This is the local half of the FS-5 extension. The live FS-5 budget leg needs
 * the BE-10 migration applied to the dev/test project, which is a Phase 7
 * prerequisite and is not applied by this branch.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  runIngestion,
  type IngestionProvider,
} from "../../supabase/functions/copernicus-data/ingestion";
import type {
  DomainObservation,
  IngestionRequest,
  IngestionResult,
} from "../../supabase/functions/copernicus-data/domain";
import type {
  IngestionPersistenceAdapter,
  PersistenceRunHandle,
  PersistenceWriteSummary,
} from "../../supabase/functions/copernicus-data/persistence";
import { VEMBANAD_BBOX } from "../../supabase/functions/copernicus-data/processing";
import { createBudgetGuard } from "../../supabase/functions/copernicus-data/budget-guard";
import {
  persistCreditExhaustionGaps,
  type LatestObservationLookup,
} from "../../supabase/functions/copernicus-data/budget-gap";
import {
  evaluateBudgetNotifications,
  type BudgetNotification,
  type BudgetNotificationSink,
} from "../../supabase/functions/copernicus-data/budget-notifications";
import type { Phase1Indicator } from "../../supabase/functions/copernicus-data/domain";
import { FakeBudgetStore, fakePolicy } from "./be10-budget-store-fixture";

const DAY_ONE = new Date("2026-10-08T02:30:00.000Z");
const DAY_TWO = new Date("2026-10-09T02:30:00.000Z");
const REGION = "vembanad";
const SOURCE = "sentinel-2-l2a";

function requestFor(fromDate: string, toDate: string): IngestionRequest {
  return {
    regionKey: REGION,
    sourceKey: SOURCE,
    bbox: VEMBANAD_BBOX,
    fromDate,
    toDate,
    aggregationInterval: "P1D",
    maxCloudCoverage: 30,
  };
}

function responseFor(request: IngestionRequest) {
  return {
    data: [
      {
        interval: { from: `${request.fromDate}T00:00:00Z`, to: `${request.fromDate}T23:59:59Z` },
        outputs: {
          default: {
            bands: {
              B0: { stats: { mean: 0.2, sampleCount: 10 } },
              B1: { stats: { mean: 0.1, sampleCount: 10 } },
              B2: { stats: { mean: 0.4, sampleCount: 10 } },
              B5: { stats: { mean: 0.8, sampleCount: 10 } },
            },
          },
        },
      },
    ],
  };
}

/** In-memory persistence that mirrors the confirmed observation unique key. */
class RecordingPersistence implements IngestionPersistenceAdapter {
  readonly stored: DomainObservation[] = [];
  private readonly keys = new Set<string>();

  async beginRun(): Promise<PersistenceRunHandle> {
    return { opaqueId: "run-1" };
  }

  async saveObservations(
    _run: PersistenceRunHandle,
    observations: readonly DomainObservation[],
  ): Promise<PersistenceWriteSummary> {
    let recordsCreated = 0;
    let duplicatesSkipped = 0;
    for (const observation of observations) {
      const key = `${observation.indicator}|${observation.observedFrom}`;
      if (this.keys.has(key)) {
        duplicatesSkipped += 1;
        continue;
      }
      this.keys.add(key);
      this.stored.push(observation);
      recordsCreated += 1;
    }
    return { recordsCreated, duplicatesSkipped, unresolvedIndicators: [] };
  }

  async completeRun(_run: PersistenceRunHandle, _result: IngestionResult): Promise<void> {}

  lastObservedAt(indicator: Phase1Indicator): string | null {
    const times = this.stored
      .filter((observation) => observation.indicator === indicator)
      .map((observation) => observation.observedFrom)
      .sort();
    return times.length > 0 ? times[times.length - 1] : null;
  }
}

class CollectingSink implements BudgetNotificationSink {
  readonly delivered: BudgetNotification[] = [];
  async deliver(notification: BudgetNotification): Promise<void> {
    this.delivered.push(notification);
  }
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("BE-10 end-to-end exhaustion and recovery", () => {
  it("skips the exhausted run without touching existing observations, then resumes", async () => {
    const budget = new FakeBudgetStore([fakePolicy(1)]);
    const persistence = new RecordingPersistence();
    const sink = new CollectingSink();
    let providerCalls = 0;
    const provider: IngestionProvider = {
      async fetchStatistics(request) {
        providerCalls += 1;
        return {
          response: responseFor(request),
          metrics: { requestBytes: 256, responseBytes: 512, httpStatus: 200 },
        };
      },
    };

    // --- run 1: allowed, persists observations and consumes the only unit ---
    const guardDayOne = createBudgetGuard(budget, { now: () => DAY_ONE });
    const first = await runIngestion(requestFor("2026-10-08", "2026-10-08"), provider, persistence, guardDayOne);
    expect(first.status).toBe("success");
    expect(providerCalls).toBe(1);
    expect(persistence.stored).toHaveLength(3);
    const snapshotOfRunOne = [...persistence.stored];

    // --- run 2: same period, exhausted ---
    const second = await runIngestion(requestFor("2026-10-08", "2026-10-08"), provider, persistence, guardDayOne);
    expect(second.status).toBe("credit_exhausted");
    expect(providerCalls).toBe(1);
    // No fabricated or overwritten observation: the stored rows are untouched.
    expect(persistence.stored).toHaveLength(3);
    expect(persistence.stored).toEqual(snapshotOfRunOne);

    if (second.status !== "credit_exhausted") throw new Error("expected credit_exhausted");
    expect(second.affectedIndicators).toEqual(["ndti", "ndci", "ndwi"]);

    // --- record explicit gaps with the last successful update ---
    const latest: LatestObservationLookup = {
      async latestObservedAt({ indicator }) {
        return persistence.lastObservedAt(indicator);
      },
    };
    const policyId = second.budgetSnapshot.policyId;
    const accountingPeriod = second.budgetSnapshot.accountingPeriod;
    if (policyId === null || accountingPeriod === null) throw new Error("expected a budget snapshot");

    const gaps = await persistCreditExhaustionGaps(budget, latest, {
      policyId,
      accountingPeriod,
      regionKey: REGION,
      sourceKey: SOURCE,
      indicators: second.affectedIndicators,
      budgetSnapshot: { ...second.budgetSnapshot },
      detectedAt: DAY_ONE.toISOString(),
    });
    expect(gaps).toHaveLength(3);
    expect(gaps.every((gap) => gap.lastSuccessfulObservedAt === "2026-10-08T00:00:00Z")).toBe(true);

    // --- notifications: 70% threshold (here 100%) and stale-data notice ---
    const outcome = await evaluateBudgetNotifications(budget, sink, {
      now: DAY_ONE,
      environment: "test",
      regionKey: REGION,
      sourceKey: SOURCE,
    });
    expect(outcome.adminNotificationClaimed).toBe(true);
    expect(outcome.staleDataNotificationClaimed).toBe(true);

    // --- recovery: a new UTC period allows ingestion again ---
    const guardDayTwo = createBudgetGuard(budget, { now: () => DAY_TWO });
    const third = await runIngestion(requestFor("2026-10-09", "2026-10-09"), provider, persistence, guardDayTwo);
    expect(third.status).toBe("success");
    expect(providerCalls).toBe(2);
    expect(persistence.stored).toHaveLength(6);
  });
});
