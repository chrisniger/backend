/**
 * BE-10 budget guard tests.
 *
 * These cover the guard in isolation and through the BE-4 orchestration: the
 * provider call is skipped when the ceiling is reached, a success consumes its
 * reservation, a timeout retains it, a non-2XX releases it, and a missing policy
 * fails closed. A DO-3 case confirms exhaustion is not reported as a provider
 * outage. Console output is silenced so the assertions read cleanly.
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
import type { BudgetUsageRecord } from "../../supabase/functions/copernicus-data/budget-domain";
import { FakeBudgetStore, fakePolicy } from "./be10-budget-store-fixture";
import {
  runScheduledIngestion,
  type ScheduledStageInvoker,
} from "../../supabase/functions/scheduled-ingestion/orchestrator";
import type { RunNotification, ScheduledNotifier } from "../../supabase/functions/scheduled-ingestion/notifier";
import type { StageResponse } from "../../supabase/functions/scheduled-ingestion/domain";

const REQUEST: IngestionRequest = {
  regionKey: "vembanad",
  sourceKey: "sentinel-2-l2a",
  bbox: VEMBANAD_BBOX,
  fromDate: "2026-10-07",
  toDate: "2026-10-08",
  aggregationInterval: "P1D",
  maxCloudCoverage: 30,
};

function usableResponse() {
  return {
    data: [
      {
        interval: { from: "2026-10-07T00:00:00Z", to: "2026-10-08T00:00:00Z" },
        outputs: {
          default: {
            bands: {
              B0: { stats: { mean: 0.2, sampleCount: 10 } },
              B1: { stats: { mean: 0.1, sampleCount: 10 } },
              B2: { stats: { mean: 0.4, sampleCount: 10 } },
              B3: { stats: { mean: 0.3, sampleCount: 10 } },
              B5: { stats: { mean: 0.8, sampleCount: 10 } },
            },
          },
        },
      },
    ],
  };
}

class MemoryPersistence implements IngestionPersistenceAdapter {
  readonly completed: IngestionResult[] = [];
  async beginRun(_request: IngestionRequest): Promise<PersistenceRunHandle> {
    return { opaqueId: "run-1" };
  }
  async saveObservations(
    _run: PersistenceRunHandle,
    observations: readonly DomainObservation[],
  ): Promise<PersistenceWriteSummary> {
    return {
      recordsCreated: observations.length,
      duplicatesSkipped: 0,
      unresolvedIndicators: [],
    };
  }
  async completeRun(
    _run: PersistenceRunHandle,
    result: IngestionResult,
  ): Promise<void> {
    this.completed.push(result);
  }
}

class FakeProviderError extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, status?: number) {
    super(`provider failed: ${code}`);
    this.name = "CopernicusProviderError";
    this.code = code;
    this.status = status;
  }
}

function succeedingProvider(response: unknown, metrics?: { requestBytes: number; responseBytes: number; httpStatus: number }): IngestionProvider {
  return { fetchStatistics: async () => (metrics ? { response, metrics } : { response }) };
}

function failingProvider(error: Error): IngestionProvider {
  return {
    fetchStatistics: async () => {
      throw error;
    },
  };
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("BE-10 budget guard in BE-4", () => {
  it("skips the provider call and returns credit_exhausted when the ceiling is reached", async () => {
    const budget = new FakeBudgetStore([fakePolicy(1)]);
    await budget.reserve({ requestId: "pre-fill", units: 1, now: new Date() });

    let providerCalls = 0;
    const provider: IngestionProvider = {
      async fetchStatistics() {
        providerCalls += 1;
        return { response: usableResponse() };
      },
    };

    const result = await runIngestion(REQUEST, provider, new MemoryPersistence(), createBudgetGuard(budget));

    expect(result.status).toBe("credit_exhausted");
    expect(providerCalls).toBe(0);
    if (result.status === "credit_exhausted") {
      expect(result.reason).toBe("exhausted");
      expect(result.affectedIndicators).toEqual(["ndti", "ndci", "ndwi"]);
      expect(result.budgetSnapshot.limitValue).toBe(1);
      expect(result.observations).toEqual([]);
    }
  });

  it("records usage and consumes the reservation for a successful call", async () => {
    const budget = new FakeBudgetStore([fakePolicy(5)]);
    const persistence = new MemoryPersistence();

    const result = await runIngestion(
      REQUEST,
      succeedingProvider(usableResponse(), { requestBytes: 512, responseBytes: 4096, httpStatus: 200 }),
      persistence,
      createBudgetGuard(budget),
    );

    expect(result.status).toBe("success");
    expect(budget.usage).toHaveLength(1);
    const usage = budget.usage[0] as BudgetUsageRecord;
    expect(usage.outcome).toBe("success");
    expect(usage.consumedUnits).toBe(1);
    expect(usage.reservedUnits).toBe(1);
    // Response payload size accounting is populated when the client measures it.
    expect(usage.requestBytes).toBe(512);
    expect(usage.responseBytes).toBe(4096);
    expect(usage.httpStatus).toBe(200);
    expect(usage.costProvenance).toBe("not_exposed_by_provider");
    expect(budget.reservations[0]?.state).toBe("consumed");
  });

  it("retains the reservation when the provider times out", async () => {
    const budget = new FakeBudgetStore([fakePolicy(1)]);
    const persistence = new MemoryPersistence();

    const result = await runIngestion(
      REQUEST,
      failingProvider(new FakeProviderError("timeout")),
      persistence,
      createBudgetGuard(budget),
    );

    expect(result.status).toBe("failed");
    if (result.status === "failed") expect(result.failure.category).toBe("timeout");
    expect(budget.usage[0]?.outcome).toBe("timeout");
    expect(budget.usage[0]?.consumedUnits).toBe(0);
    // Retained: capacity stays committed, so the next request is denied.
    expect(budget.reservations[0]?.state).toBe("reserved");
    const next = await budget.reserve({ requestId: "next", units: 1, now: new Date() });
    expect(next.granted).toBe(false);
  });

  it("releases the reservation for a definitive non-2XX response", async () => {
    const budget = new FakeBudgetStore([fakePolicy(1)]);
    const persistence = new MemoryPersistence();

    const result = await runIngestion(
      REQUEST,
      failingProvider(new FakeProviderError("http", 400)),
      persistence,
      createBudgetGuard(budget),
    );

    expect(result.status).toBe("failed");
    expect(budget.usage[0]?.outcome).toBe("non_2xx");
    expect(budget.reservations[0]?.state).toBe("released");
    const replacement = await budget.reserve({ requestId: "replacement", units: 1, now: new Date() });
    expect(replacement.granted).toBe(true);
  });

  it("issues no chargeable request for an authentication failure and records not_attempted", async () => {
    const budget = new FakeBudgetStore([fakePolicy(1)]);
    const persistence = new MemoryPersistence();

    const result = await runIngestion(
      REQUEST,
      failingProvider(new FakeProviderError("authentication", 401)),
      persistence,
      createBudgetGuard(budget),
    );

    expect(result.status).toBe("failed");
    expect(budget.usage[0]?.outcome).toBe("not_attempted");
    expect(budget.reservations[0]?.state).toBe("released");
  });

  it("fails closed with a configuration error when no policy is configured", async () => {
    const budget = new FakeBudgetStore([]);
    let providerCalls = 0;
    const provider: IngestionProvider = {
      async fetchStatistics() {
        providerCalls += 1;
        return { response: usableResponse() };
      },
    };

    const result = await runIngestion(REQUEST, provider, new MemoryPersistence(), createBudgetGuard(budget));

    expect(result.status).toBe("failed");
    if (result.status === "failed") expect(result.failure.category).toBe("configuration");
    expect(providerCalls).toBe(0);
    expect(budget.usage).toHaveLength(0);
  });

  it("keeps the run outcome when no guard is supplied", async () => {
    const result = await runIngestion(REQUEST, succeedingProvider(usableResponse()), new MemoryPersistence());
    expect(result.status).toBe("success");
  });

  it("still reports no_data for unusable imagery while accounting the 2XX call", async () => {
    const budget = new FakeBudgetStore([fakePolicy(5)]);
    const noPixel = {
      data: [
        {
          interval: { from: "2026-10-07T00:00:00Z", to: "2026-10-08T00:00:00Z" },
          outputs: {
            default: {
              bands: {
                B0: { stats: { sampleCount: 0 } },
                B1: { stats: { sampleCount: 0 } },
                B2: { stats: { sampleCount: 0 } },
                B5: { stats: { sampleCount: 0 } },
              },
            },
          },
        },
      ],
    };

    const result = await runIngestion(REQUEST, succeedingProvider(noPixel), new MemoryPersistence(), createBudgetGuard(budget));

    expect(result.status).toBe("no_data");
    // A 2XX response bills even when the pixels are unusable.
    expect(budget.usage[0]?.outcome).toBe("success");
  });
});

describe("DO-3 budget exhaustion handling", () => {
  class ExhaustedInvoker implements ScheduledStageInvoker {
    be5Calls = 0;
    async invokeBe4(): Promise<StageResponse> {
      return { httpStatus: 200, status: "credit_exhausted", errorCode: null, alertsCreated: null };
    }
    async invokeBe5(): Promise<StageResponse> {
      this.be5Calls += 1;
      throw new Error("BE-5 must not run when the budget is exhausted");
    }
  }

  class CountingNotifier implements ScheduledNotifier {
    readonly events: RunNotification[] = [];
    async notify(event: RunNotification): Promise<void> {
      this.events.push(event);
    }
  }

  it("classifies exhaustion as its own status, not a failure, and never runs BE-5", async () => {
    const invoker = new ExhaustedInvoker();
    const notifier = new CountingNotifier();

    const run = await runScheduledIngestion({
      invoker,
      notifier,
      environment: "test",
      now: () => new Date("2026-10-08T02:30:00.000Z"),
    });

    expect(run.status).toBe("credit_exhausted");
    expect(run.failure).toBeUndefined();
    expect(invoker.be5Calls).toBe(0);
    expect(notifier.events).toHaveLength(0);
  });
});
