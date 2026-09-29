/**
 * DO-3 concurrency / overlap tests (audit F-06).
 *
 * `net.http_post` is asynchronous, so the proposed cron job can overlap with a
 * still-running invocation. Overlap is intentionally allowed — no application
 * locking is introduced — and is safe because BE-4, BE-5 and BE-6 depend on
 * database-enforced unique keys rather than a read-then-write check.
 *
 * These tests force genuine interleaving at the write boundary with a barrier,
 * so both runs are past their "have I already seen this?" step before either
 * writes. Two failing runs are also shown to produce two notifications: there
 * is deliberately no run-window de-duplication.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  runIngestion,
  type IngestionProvider,
} from "../../supabase/functions/copernicus-data/ingestion";
import {
  SupabasePersistenceAdapter,
  type ObservationInsert,
  type PersistenceStore,
  type SceneInsert,
  type StoreResult,
} from "../../supabase/functions/copernicus-data/persistence";
import type { IngestionRequest, IngestionResult } from "../../supabase/functions/copernicus-data/domain";
import { VEMBANAD_BBOX } from "../../supabase/functions/copernicus-data/processing";
import {
  SupabaseAlertSink,
  type AlertInsert,
  type AlertStoreResult,
} from "../../supabase/functions/baseline-alerts/alert-persistence";
import type { AlertCandidate } from "../../supabase/functions/baseline-alerts/domain";
import { FakeAlertStore } from "./be5-alert-store-fixture";
import {
  runScheduledIngestion,
  type ScheduledStageInvoker,
} from "../../supabase/functions/scheduled-ingestion/orchestrator";
import type { RunNotification, ScheduledNotifier } from "../../supabase/functions/scheduled-ingestion/notifier";
import type { StageResponse } from "../../supabase/functions/scheduled-ingestion/domain";

const NOW = new Date("2026-09-29T02:30:00.000Z");
const DAY_ONE = { from: "2026-09-01T00:00:00Z", to: "2026-09-02T00:00:00Z" };

const REQUEST: IngestionRequest = {
  regionKey: "vembanad",
  sourceKey: "sentinel-2-l2a",
  bbox: VEMBANAD_BBOX,
  fromDate: "2026-09-01",
  toDate: "2026-09-01",
  aggregationInterval: "P1D",
  maxCloudCoverage: 30,
};

const PROPERTY_KEYS = { ndti: "ndti", ndci: "ndci", ndwi: "ndwi" } as const;

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// BE-4: overlapping ingestion of the same window
// ---------------------------------------------------------------------------

/**
 * Mirrors the confirmed Migration 1 unique keys and holds both runs at the
 * observation insert until both have arrived, so the second write genuinely
 * races the first instead of running strictly after it.
 */
class BarrierPersistenceStore implements PersistenceStore {
  readonly scenes = new Map<string, string>();
  readonly observations = new Map<string, string>();
  readonly insertedRows: ObservationInsert[] = [];
  arrived = 0;

  private release!: () => void;
  private readonly gate = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  private counter = 0;

  constructor(private readonly expectedArrivals: number) {}

  async upsertScene(row: SceneInsert): Promise<StoreResult<{ id: string }>> {
    const key = `${row.region_id}|${row.source_id}|${row.scene_date}`;
    let id = this.scenes.get(key);
    if (!id) {
      this.counter += 1;
      id = `scene-${this.counter}`;
      this.scenes.set(key, id);
    }
    return { data: { id }, error: null };
  }

  async findWholeAreaFeatureId(): Promise<StoreResult<{ id: string }>> {
    return { data: { id: "feature-whole-area-1" }, error: null };
  }

  async insertObservationsIgnoringDuplicates(
    rows: readonly ObservationInsert[],
  ): Promise<StoreResult<Array<{ id: string }>>> {
    this.arrived += 1;
    if (this.arrived >= this.expectedArrivals) this.release();
    await this.gate;

    const created: Array<{ id: string }> = [];
    for (const row of rows) {
      const key = `${row.property_key}|${row.feature_id}|${row.source_id}|${row.phenomenon_time}`;
      if (this.observations.has(key)) continue;
      this.counter += 1;
      this.observations.set(key, `observation-${this.counter}`);
      this.insertedRows.push(row);
      created.push({ id: `observation-${this.counter}` });
    }
    return { data: created, error: null };
  }
}

function usableProvider(): IngestionProvider {
  return {
    fetchStatistics: async () => ({
      response: {
        data: [
          {
            interval: { from: DAY_ONE.from, to: DAY_ONE.to },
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
      },
    }),
  };
}

function createdOf(result: IngestionResult): number {
  return "persistence" in result ? result.persistence.created : 0;
}

function duplicatesOf(result: IngestionResult): number {
  return "persistence" in result ? result.persistence.duplicatesSkipped : 0;
}

describe("BE-4 overlapping ingestion", () => {
  it("creates no duplicate scenes or observations when two runs overlap", async () => {
    const store = new BarrierPersistenceStore(2);
    const adapter = () =>
      new SupabasePersistenceAdapter({ store, observedPropertyKeys: PROPERTY_KEYS });

    const results = await Promise.all([
      runIngestion(REQUEST, usableProvider(), adapter()),
      runIngestion(REQUEST, usableProvider(), adapter()),
    ]);

    // Both runs wrote successfully; the database kept exactly one copy.
    expect(results.every((result) => result.status === "success")).toBe(true);
    expect(store.scenes.size).toBe(1);
    expect(store.observations.size).toBe(3);
    expect(results.reduce((total, result) => total + createdOf(result), 0)).toBe(3);
    expect(results.reduce((total, result) => total + duplicatesOf(result), 0)).toBe(3);
    // Every attempted observation is accounted for exactly once.
    expect(results.reduce((total, result) => total + createdOf(result) + duplicatesOf(result), 0)).toBe(6);
  });

  it("keeps the stored measurement unchanged when the overlapping runs disagree", async () => {
    const store = new BarrierPersistenceStore(2);
    const adapter = () =>
      new SupabasePersistenceAdapter({ store, observedPropertyKeys: PROPERTY_KEYS });
    const alternateProvider: IngestionProvider = {
      fetchStatistics: async () => ({
        response: {
          data: [
            {
              interval: { from: DAY_ONE.from, to: DAY_ONE.to },
              outputs: {
                default: {
                  bands: {
                    B0: { stats: { mean: 0.9, sampleCount: 10 } },
                    B1: { stats: { mean: 0.9, sampleCount: 10 } },
                    B2: { stats: { mean: 0.9, sampleCount: 10 } },
                    B5: { stats: { mean: 0.9, sampleCount: 10 } },
                  },
                },
              },
            },
          ],
        },
      }),
    };

    await Promise.all([
      runIngestion(REQUEST, usableProvider(), adapter()),
      runIngestion(REQUEST, alternateProvider, adapter()),
    ]);

    // First writer wins; the duplicate never overwrites it. Every stored row
    // comes from the same single run — never a mix of the two runs.
    expect(store.observations.size).toBe(3);
    expect(store.insertedRows).toHaveLength(3);
    expect(store.insertedRows.map((row) => row.property_key).sort()).toEqual([
      "ndci",
      "ndti",
      "ndwi",
    ]);
    const values = store.insertedRows.map((row) => row.value).sort((a, b) => a - b);
    const fromFirstRun = values.join(",") === "0.1,0.2,0.4";
    const fromSecondRun = values.every((value) => value === 0.9);
    expect(fromFirstRun || fromSecondRun).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// BE-5: overlapping alert writes for the same observation and rule
// ---------------------------------------------------------------------------

class BarrierAlertStore extends FakeAlertStore {
  private arrived = 0;
  private release!: () => void;
  private readonly gate = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  constructor(private readonly expectedArrivals: number) {
    super();
  }

  override async insertAlertsIgnoringDuplicates(
    rows: readonly AlertInsert[],
  ): Promise<AlertStoreResult<Array<{ id: string }>>> {
    this.arrived += 1;
    if (this.arrived >= this.expectedArrivals) this.release();
    await this.gate;
    return super.insertAlertsIgnoringDuplicates(rows);
  }
}

const CANDIDATE: AlertCandidate = {
  dedupKey: "observation-42::turbidity-v1-high",
  observationId: "observation-42",
  ruleId: "turbidity-v1-high",
  indicator: "turbidity",
  featureId: "feature-whole-area-1",
  severity: "high",
  currentValue: 25,
  baselineValue: 14,
  deviationScore: 3.889,
  observedAt: "2026-09-14T00:00:00.000Z",
  message: "Turbidity deviation score 3.89 is at or above the configured threshold 3",
};

describe("BE-5 overlapping alert evaluation", () => {
  it("creates one alert row when two runs emit the same observation/rule alert", async () => {
    const store = new BarrierAlertStore(2);
    const sink = new SupabaseAlertSink(store);

    const emitted = await Promise.all([sink.emit(CANDIDATE), sink.emit(CANDIDATE)]);

    // The database's (observation_id, rule_id) key is the concurrency guard.
    expect(store.alertBatches).toHaveLength(2);
    expect(store.alertRowCount).toBe(1);
    expect(emitted.filter((result) => result.created)).toHaveLength(1);
    expect(store.alerts[0]).toMatchObject({
      observation_id: "observation-42",
      rule_id: "turbidity-v1-high",
      severity: "high",
      current_value: 25,
    });
  });
});

// ---------------------------------------------------------------------------
// DO-3: overlapping scheduled runs
// ---------------------------------------------------------------------------

class FailingBe4Invoker implements ScheduledStageInvoker {
  be4Calls = 0;

  async invokeBe4(): Promise<StageResponse> {
    this.be4Calls += 1;
    return { httpStatus: 502, status: "failed", errorCode: "provider", alertsCreated: null };
  }

  async invokeBe5(): Promise<StageResponse> {
    throw new Error("BE-5 must not run after a failed BE-4");
  }
}

class CountingNotifier implements ScheduledNotifier {
  readonly events: RunNotification[] = [];
  async notify(event: RunNotification): Promise<void> {
    this.events.push(event);
  }
}

describe("DO-3 overlapping scheduled runs", () => {
  it("lets two overlapping failing runs each emit their own notification", async () => {
    const invoker = new FailingBe4Invoker();
    const notifier = new CountingNotifier();
    const deps = { invoker, notifier, environment: "test", now: () => NOW };

    const [first, second] = await Promise.all([
      runScheduledIngestion(deps),
      runScheduledIngestion(deps),
    ]);

    expect(first.status).toBe("failed");
    expect(second.status).toBe("failed");
    expect(invoker.be4Calls).toBe(2);
    // Overlap is allowed and there is no run-window de-duplication, so two
    // independent failures are two operational notifications.
    expect(notifier.events).toHaveLength(2);
    expect(notifier.events.every((event) => event.stage === "be4")).toBe(true);
  });
});
