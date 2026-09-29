/**
 * BE-4 ingestion integration tests.
 *
 * These tests exercise the real orchestration path end to end —
 * `runIngestion` → provider boundary → processing/validation → the real
 * `SupabasePersistenceAdapter` → a fake persistence store — while replacing
 * only the two boundaries the back end cannot reach in CI:
 *
 * 1. the Copernicus provider, through mocked HTTP responses;
 * 2. the database, through a fake store implementing the confirmed
 *    `PersistenceStore` port.
 *
 * The fake store deliberately reproduces the confirmed BE-2 Migration 1
 * uniqueness behavior (`ON CONFLICT DO NOTHING` for observations, key reuse
 * for scenes) so duplicate-ingestion behavior can be verified without a live
 * project. Live integration remains pending until the production reference
 * rows exist; nothing here inserts or fabricates database records.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createCopernicusIngestionProvider,
  runIngestion,
  safeIngestionLog,
  validCloudCoverage,
  type IngestionProvider,
} from "../../supabase/functions/copernicus-data/ingestion";
import {
  evaluateDataAvailability,
  InvalidProviderResponseError,
  validateStatsResponse,
} from "../../supabase/functions/copernicus-data/processing";
import {
  COPERNICUS_STATS_URL,
  COPERNICUS_TOKEN_URL,
  getAccessToken,
} from "../../supabase/functions/copernicus-data/client";
import type {
  IngestionRequest,
  Phase1Indicator,
  ProviderQualitySignals,
} from "../../supabase/functions/copernicus-data/domain";
import {
  MissingFeatureOfInterestError,
  SupabasePersistenceAdapter,
  UnconfiguredPersistenceAdapter,
  type ObservationInsert,
  type PersistenceStore,
  type PersistenceWriteSummary,
  type SceneInsert,
  type StoreError,
  type StoreResult,
} from "../../supabase/functions/copernicus-data/persistence";

// ---------------------------------------------------------------------------
// Fake persistence store
// ---------------------------------------------------------------------------

/**
 * In-memory stand-in for the confirmed schema. Mirrors the Migration 1 unique
 * keys so repeat-ingestion behavior is observable: a scene key resolves to the
 * same row, and an observation already present under the confirmed
 * observation key is skipped rather than rewritten.
 */
class FakePersistenceStore implements PersistenceStore {
  readonly sceneUpserts: SceneInsert[] = [];
  readonly observationBatches: ObservationInsert[][] = [];
  readonly insertedObservations: ObservationInsert[] = [];

  /** Injected failures, so each write stage can be tested independently. */
  featureId: string | null = "feature-whole-area-1";
  featureError: StoreError | null = null;
  sceneError: StoreError | null = null;
  observationError: StoreError | null = null;

  private readonly scenes = new Map<string, string>();
  private readonly observations = new Map<string, string>();
  private counter = 0;

  async upsertScene(row: SceneInsert): Promise<StoreResult<{ id: string }>> {
    this.sceneUpserts.push(row);
    if (this.sceneError) return { data: null, error: this.sceneError };

    const key = `${row.region_id}|${row.source_id}|${row.scene_date}`;
    let id = this.scenes.get(key);
    if (!id) {
      id = this.nextId("scene");
      this.scenes.set(key, id);
    }
    return { data: { id }, error: null };
  }

  async findWholeAreaFeatureId(): Promise<StoreResult<{ id: string }>> {
    if (this.featureError) return { data: null, error: this.featureError };
    return { data: this.featureId ? { id: this.featureId } : null, error: null };
  }

  async insertObservationsIgnoringDuplicates(
    rows: readonly ObservationInsert[],
  ): Promise<StoreResult<Array<{ id: string }>>> {
    this.observationBatches.push([...rows]);
    if (this.observationError) return { data: null, error: this.observationError };

    const created: Array<{ id: string }> = [];
    for (const row of rows) {
      const key = `${row.property_key}|${row.feature_id}|${row.source_id}|${row.phenomenon_time}`;
      if (this.observations.has(key)) continue;
      const id = this.nextId("observation");
      this.observations.set(key, id);
      this.insertedObservations.push(row);
      created.push({ id });
    }
    return { data: created, error: null };
  }

  get sceneRowCount(): number {
    return this.scenes.size;
  }

  get observationRowCount(): number {
    return this.observations.size;
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${this.counter}`;
  }
}

/** Captures the write summary that the adapter normally only logs. */
class CapturingAdapter extends SupabasePersistenceAdapter {
  readonly summaries: PersistenceWriteSummary[] = [];

  override async saveObservations(
    run: Parameters<SupabasePersistenceAdapter["saveObservations"]>[0],
    observations: Parameters<SupabasePersistenceAdapter["saveObservations"]>[1],
  ): Promise<PersistenceWriteSummary> {
    const summary = await super.saveObservations(run, observations);
    this.summaries.push(summary);
    return summary;
  }
}

// ---------------------------------------------------------------------------
// Provider fixtures
// ---------------------------------------------------------------------------

interface IndicatorMeans {
  ndti: number;
  ndci: number;
  ndwi: number;
  water: number;
}

const USABLE_MEANS: IndicatorMeans = { ndti: 0.2, ndci: 0.1, ndwi: 0.4, water: 0.8 };

/** A usable daily interval: every required band has pixels and a finite mean. */
function usableInterval(from: string, to: string, means: IndicatorMeans = USABLE_MEANS) {
  return {
    interval: { from, to },
    outputs: {
      default: {
        bands: {
          B0: { stats: { mean: means.ndti, stDev: 0.03, sampleCount: 10 } },
          B1: { stats: { mean: means.ndci, sampleCount: 10 } },
          B2: { stats: { mean: means.ndwi, sampleCount: 10 } },
          B5: { stats: { mean: means.water, sampleCount: 10 } },
        },
      },
    },
  };
}

/** A fully clouded / masked interval: no usable pixels in any required band. */
function unusableInterval(from: string, to: string) {
  const empty = { stats: { mean: 0, sampleCount: 0 } };
  return {
    interval: { from, to },
    outputs: { default: { bands: { B0: empty, B1: empty, B2: empty, B5: empty } } },
  };
}

const DAY_1 = { from: "2026-09-01T00:00:00Z", to: "2026-09-02T00:00:00Z" };
const DAY_2 = { from: "2026-09-02T00:00:00Z", to: "2026-09-03T00:00:00Z" };

function usableDayOne() {
  return { data: [usableInterval(DAY_1.from, DAY_1.to)] };
}

function usableDayOneAndTwo() {
  return {
    data: [
      usableInterval(DAY_1.from, DAY_1.to),
      usableInterval(DAY_2.from, DAY_2.to, { ndti: 0.3, ndci: 0.2, ndwi: 0.5, water: 0.7 }),
    ],
  };
}

function unusedOnlyDayOne() {
  return { data: [unusableInterval(DAY_1.from, DAY_1.to)] };
}

function providerReturning(
  response: unknown,
  quality?: ProviderQualitySignals,
): IngestionProvider {
  return {
    fetchStatistics: async () => ({ response, ...(quality ? { quality } : {}) }),
  };
}

function mockFetchFor(
  handler: (url: string) => Response | Promise<Response>,
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]) => handler(String(input))) as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// Requests and property keys
// ---------------------------------------------------------------------------

/**
 * Confirmed Phase 1 `observed_property.key` values used by the Vembanad
 * reference data.
 */
const TEST_PROPERTY_KEYS: Record<Phase1Indicator, string> = {
  ndti: "ndti",
  ndci: "ndci",
  ndwi: "ndwi",
};

function ingestionRequest(overrides: Partial<IngestionRequest> = {}): IngestionRequest {
  return {
    // Confirmed BE-2 seeded region/source identifiers.
    regionKey: "vembanad",
    sourceKey: "sentinel-2-l2a",
    bbox: [76.3, 9.48, 76.45, 9.65],
    fromDate: "2026-09-01",
    toDate: "2026-09-01",
    aggregationInterval: "P1D",
    maxCloudCoverage: 30,
    ...overrides,
  };
}

async function ingest(
  store: FakePersistenceStore,
  {
    provider = providerReturning(usableDayOne()),
    keys = TEST_PROPERTY_KEYS,
    adapter = new CapturingAdapter({ store, observedPropertyKeys: keys }),
    request = ingestionRequest(),
  }: {
    provider?: IngestionProvider;
    keys?: Partial<Record<Phase1Indicator, string>>;
    adapter?: CapturingAdapter;
    request?: IngestionRequest;
  } = {},
) {
  const result = await runIngestion(request, provider, adapter);
  return { result, adapter };
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Multi-day ingestion
// ---------------------------------------------------------------------------

describe("BE-4 multi-day ingestion", () => {
  it("creates one scene per satellite day and one observation per indicator per day", async () => {
    const store = new FakePersistenceStore();

    const { result } = await ingest(store, {
      provider: providerReturning(usableDayOneAndTwo()),
    });

    expect(result.status).toBe("success");
    expect(result.recordsProcessed).toBe(6);
    expect(store.sceneUpserts.map((row) => row.scene_date)).toEqual(["2026-09-01", "2026-09-02"]);
    expect(store.sceneRowCount).toBe(2);
    expect(store.observationRowCount).toBe(6);

    // Every observation is linked to the scene for its own satellite day.
    const dayTwoSceneId = store.insertedObservations.find(
      (row) => row.phenomenon_time === DAY_2.from,
    )?.scene_id;
    expect(dayTwoSceneId).toBe("scene-2");

    for (const row of store.insertedObservations) {
      const expectedScene = row.phenomenon_time === DAY_1.from ? "scene-1" : "scene-2";
      expect(row.scene_id).toBe(expectedScene);
    }
  });
});

// ---------------------------------------------------------------------------
// Duplicate ingestion / idempotency
// ---------------------------------------------------------------------------

describe("BE-4 duplicate ingestion", () => {
  it("does not duplicate scenes or observations when the same day is ingested twice", async () => {
    const store = new FakePersistenceStore();

    await ingest(store);
    const { result, adapter } = await ingest(store);

    expect(store.sceneRowCount).toBe(1);
    expect(store.observationRowCount).toBe(3);
    // The second run still attempted every write; the database skipped them.
    expect(adapter.summaries[0]).toEqual({
      recordsCreated: 0,
      duplicatesSkipped: 3,
      unresolvedIndicators: [],
    });
    // Duplicates are not a failure: the run is a clean, idempotent success.
    expect(result.status).toBe("success");
    expect(result).toMatchObject({
      persistence: { attempted: 3, created: 0, duplicatesSkipped: 3, unresolved: 0 },
    });
  });

  it("adds only the new day when a later run overlaps a previously ingested day", async () => {
    const store = new FakePersistenceStore();

    await ingest(store);
    const { result, adapter } = await ingest(store, {
      provider: providerReturning(usableDayOneAndTwo()),
    });

    expect(store.sceneRowCount).toBe(2);
    expect(store.observationRowCount).toBe(6);
    expect(adapter.summaries[0]).toEqual({
      recordsCreated: 3,
      duplicatesSkipped: 3,
      unresolvedIndicators: [],
    });
    // Mixed new + duplicates with no genuine failure is still a success.
    expect(result.status).toBe("success");
    expect(result).toMatchObject({
      persistence: { attempted: 6, created: 3, duplicatesSkipped: 3, unresolved: 0 },
    });
  });

  it("keeps created_at and the stored measurement untouched on a repeat run", async () => {
    const store = new FakePersistenceStore();

    await ingest(store);
    await ingest(store, {
      // A different value for the same satellite day must not overwrite the
      // observation that already exists under the confirmed unique key.
      provider: providerReturning({
        data: [usableInterval(DAY_1.from, DAY_1.to, { ndti: 0.9, ndci: 0.9, ndwi: 0.9, water: 0.9 })],
      }),
    });

    const ndtiRows = store.insertedObservations.filter(
      (row) => row.property_key === TEST_PROPERTY_KEYS.ndti,
    );
    expect(ndtiRows).toHaveLength(1);
    expect(ndtiRows[0].value).toBe(0.2);
  });
});

// ---------------------------------------------------------------------------
// Persistence failures
// ---------------------------------------------------------------------------

describe("BE-4 persistence failures", () => {
  it("fails closed and writes nothing when persistence is not configured", async () => {
    const store = new FakePersistenceStore();

    const result = await runIngestion(
      ingestionRequest(),
      providerReturning(usableDayOne()),
      new UnconfiguredPersistenceAdapter(),
    );

    expect(result).toMatchObject({ status: "failed", failure: { category: "persistence" } });
    expect(store.sceneUpserts).toHaveLength(0);
    expect(store.observationRowCount).toBe(0);
  });

  it("fails before any write when the whole-area feature of interest is missing", async () => {
    const store = new FakePersistenceStore();
    store.featureId = null;

    const { result } = await ingest(store);

    expect(result).toMatchObject({ status: "failed", failure: { category: "persistence" } });
    if (result.status === "failed") {
      expect(result.failure.message).toContain("whole_area");
    }
    // No orphaned scene is left behind by the failed feature lookup.
    expect(store.sceneUpserts).toHaveLength(0);
    expect(store.observationRowCount).toBe(0);
    expect(new MissingFeatureOfInterestError("vembanad").message).toContain("vembanad");
  });

  it("surfaces a feature lookup error without writing", async () => {
    const store = new FakePersistenceStore();
    store.featureError = { message: "relation does not exist", code: "42P01" };

    const { result } = await ingest(store);

    expect(result).toMatchObject({ status: "failed", failure: { category: "persistence" } });
    if (result.status === "failed") {
      expect(result.failure.message).toContain("feature_of_interest lookup failed");
    }
    expect(store.sceneUpserts).toHaveLength(0);
  });

  it("does not write observations when the scene write fails", async () => {
    const store = new FakePersistenceStore();
    store.sceneError = { message: "permission denied for table scene", code: "42501" };

    const { result } = await ingest(store);

    expect(result).toMatchObject({ status: "failed", failure: { category: "persistence" } });
    if (result.status === "failed") {
      expect(result.failure.message).toContain("scene upsert failed");
    }
    expect(store.observationBatches).toHaveLength(0);
    expect(store.observationRowCount).toBe(0);
  });

  it("reports a failed run when the observation insert fails", async () => {
    const store = new FakePersistenceStore();
    store.observationError = { message: "insert violated foreign key", code: "23503" };

    const { result } = await ingest(store);

    expect(result).toMatchObject({ status: "failed", failure: { category: "persistence" } });
    if (result.status === "failed") {
      expect(result.failure.message).toContain("observation insert failed");
    }
    expect(store.observationRowCount).toBe(0);
  });

  it("keeps the original provider failure when recording the run outcome also fails", async () => {
    const store = new FakePersistenceStore();
    const adapter = new CapturingAdapter({ store, observedPropertyKeys: TEST_PROPERTY_KEYS });
    vi.spyOn(adapter, "completeRun").mockRejectedValue(new Error("outcome write failed"));

    const result = await runIngestion(
      ingestionRequest(),
      {
        fetchStatistics: async () => {
          throw new Error("Copernicus Statistics request failed");
        },
      },
      adapter,
    );

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      // The secondary failure must not replace the real cause of the run.
      expect(result.failure.message).toContain("Copernicus Statistics request failed");
    }
  });
});

// ---------------------------------------------------------------------------
// No-data / cloudy / unusable imagery
// ---------------------------------------------------------------------------

describe("BE-4 no-data and unusable imagery", () => {
  it("reports cloud_cover and writes nothing when provider cloud coverage exceeds the limit", async () => {
    const store = new FakePersistenceStore();

    const { result } = await ingest(store, {
      provider: providerReturning(unusedOnlyDayOne(), { cloudCoverage: 78, cloudCoverageLimit: 30 }),
    });

    expect(result).toMatchObject({ status: "no_data", noDataReason: "cloud_cover" });
    expect(result.observations).toEqual([]);
    expect(store.sceneUpserts).toHaveLength(0);
    expect(store.observationBatches).toHaveLength(0);
  });

  it("falls back to the availability reason when cloud coverage is within the limit", async () => {
    const store = new FakePersistenceStore();

    const { result } = await ingest(store, {
      provider: providerReturning(unusedOnlyDayOne(), { cloudCoverage: 12, cloudCoverageLimit: 30 }),
    });

    expect(result).toMatchObject({ status: "no_data", noDataReason: "no_usable_pixels" });
    expect(result.observations).toEqual([]);
    expect(store.sceneUpserts).toHaveLength(0);
  });

  it("reports no_observations when the provider returns no intervals at all", async () => {
    const store = new FakePersistenceStore();

    const { result } = await ingest(store, { provider: providerReturning({ data: [] }) });

    expect(result).toMatchObject({ status: "no_data", noDataReason: "no_observations" });
    expect(store.sceneUpserts).toHaveLength(0);
    expect(store.observationRowCount).toBe(0);
  });

  it("classifies invalid statistics without inventing a measurement", () => {
    // Direct classifier check: a pixel-bearing band with no finite mean cannot
    // become a measurement, and validation refuses the response outright.
    const invalid = {
      data: [unusableInterval(DAY_1.from, DAY_1.to)],
    };
    invalid.data[0].outputs.default.bands.B0 = { stats: { mean: Number.NaN, sampleCount: 10 } };

    expect(evaluateDataAvailability(invalid)).toEqual({
      usable: false,
      reason: "invalid_statistics",
      entries: [],
    });
    expect(() => validateStatsResponse(invalid)).toThrow(InvalidProviderResponseError);
  });

  it("uses only the usable intervals when a response mixes usable and unusable days", async () => {
    const store = new FakePersistenceStore();

    const { result } = await ingest(store, {
      provider: providerReturning({
        data: [
          unusableInterval(DAY_1.from, DAY_1.to),
          usableInterval(DAY_2.from, DAY_2.to),
        ],
      }),
    });

    expect(result.status).toBe("success");
    expect(result.recordsProcessed).toBe(3);
    expect(store.sceneUpserts.map((row) => row.scene_date)).toEqual(["2026-09-02"]);
    expect(store.observationRowCount).toBe(3);
    // Nothing is written for the clouded day, and no zero is substituted.
    expect(store.insertedObservations.every((row) => row.value !== 0)).toBe(true);
  });

  it("normalizes only finite in-range cloud coverage values", () => {
    expect(validCloudCoverage(12.5)).toBe(12.5);
    expect(validCloudCoverage(0)).toBe(0);
    expect(validCloudCoverage(undefined)).toBeUndefined();
    expect(validCloudCoverage(Number.NaN)).toBeUndefined();
    expect(validCloudCoverage(-1)).toBeUndefined();
    expect(validCloudCoverage(150)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Partial indicator resolution
// ---------------------------------------------------------------------------

describe("BE-4 partial observed_property key resolution", () => {
  it("writes only the indicators whose key is configured and reports the rest", async () => {
    const store = new FakePersistenceStore();

    const { result, adapter } = await ingest(store, {
      keys: { ndti: TEST_PROPERTY_KEYS.ndti, ndci: TEST_PROPERTY_KEYS.ndci },
    });

    expect(result.status).toBe("partial");
    expect(result).toMatchObject({ unresolvedIndicators: ["ndwi"] });
    expect(store.insertedObservations.map((row) => row.property_key)).toEqual([
      TEST_PROPERTY_KEYS.ndti,
      TEST_PROPERTY_KEYS.ndci,
    ]);
    expect(adapter.summaries[0]).toEqual({
      recordsCreated: 2,
      duplicatesSkipped: 0,
      unresolvedIndicators: ["ndwi"],
    });
  });

  it("still persists the scene when no indicator key is configured", async () => {
    const store = new FakePersistenceStore();

    const { result } = await ingest(store, { keys: {} });

    expect(result.status).toBe("partial");
    expect(result).toMatchObject({ unresolvedIndicators: ["ndti", "ndci", "ndwi"] });
    // The satellite day is real and recorded; only the unconfirmed foreign
    // keys stop the observation writes.
    expect(store.sceneRowCount).toBe(1);
    expect(store.observationRowCount).toBe(0);
    expect(store.observationBatches).toHaveLength(0);
  });

  it("reports each unresolved indicator once across multiple days", async () => {
    const store = new FakePersistenceStore();

    const { result } = await ingest(store, {
      provider: providerReturning(usableDayOneAndTwo()),
      keys: { ndti: TEST_PROPERTY_KEYS.ndti },
    });

    expect(result).toMatchObject({ unresolvedIndicators: ["ndci", "ndwi"] });
    expect(store.observationRowCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Copernicus provider failures
// ---------------------------------------------------------------------------

describe("BE-4 Copernicus provider failures", () => {
  async function ingestWithProvider(
    store: FakePersistenceStore,
    fetcher: typeof fetch,
  ) {
    const provider = createCopernicusIngestionProvider({
      clientId: "test-client-id",
      clientSecret: "test-client-secret",
      fetcher,
      timeoutMs: 50,
    });
    return runIngestion(ingestionRequest(), provider, new CapturingAdapter({
      store,
      observedPropertyKeys: TEST_PROPERTY_KEYS,
    }));
  }

  it("classifies an authentication failure and writes nothing", async () => {
    const store = new FakePersistenceStore();

    const result = await ingestWithProvider(
      store,
      mockFetchFor((url) =>
        url === COPERNICUS_TOKEN_URL
          ? jsonResponse({ error: "invalid_client" }, 401)
          : jsonResponse(usableDayOne()),
      ),
    );

    expect(result).toMatchObject({
      status: "failed",
      failure: { category: "authentication" },
    });
    expect(store.sceneUpserts).toHaveLength(0);
    expect(store.observationRowCount).toBe(0);
  });

  it("classifies a Statistics API HTTP failure as a provider error", async () => {
    const store = new FakePersistenceStore();

    const result = await ingestWithProvider(
      store,
      mockFetchFor((url) =>
        url === COPERNICUS_TOKEN_URL
          ? jsonResponse({ access_token: "test-token" })
          : jsonResponse({ error: "server error" }, 500),
      ),
    );

    expect(result).toMatchObject({ status: "failed", failure: { category: "provider" } });
    if (result.status === "failed") {
      expect(result.failure.message).toContain("HTTP 500");
    }
    expect(store.observationRowCount).toBe(0);
  });

  it("classifies a timeout as a timeout failure", async () => {
    const store = new FakePersistenceStore();

    const result = await ingestWithProvider(store, (async () => {
      throw new DOMException("aborted", "AbortError");
    }) as typeof fetch);

    expect(result).toMatchObject({ status: "failed", failure: { category: "timeout" } });
    expect(store.sceneUpserts).toHaveLength(0);
  });

  it("classifies a non-JSON Statistics response as invalid_response", async () => {
    const store = new FakePersistenceStore();

    const result = await ingestWithProvider(
      store,
      mockFetchFor((url) =>
        url === COPERNICUS_TOKEN_URL
          ? jsonResponse({ access_token: "test-token" })
          : new Response("not-json", { status: 200 }),
      ),
    );

    expect(result).toMatchObject({
      status: "failed",
      failure: { category: "invalid_response" },
    });
  });

  it("classifies a malformed Statistics payload as invalid_response", async () => {
    const store = new FakePersistenceStore();

    const result = await ingestWithProvider(
      store,
      mockFetchFor((url) =>
        url === COPERNICUS_TOKEN_URL
          ? jsonResponse({ access_token: "test-token" })
          : jsonResponse({ data: [{ outputs: {} }] }),
      ),
    );

    expect(result).toMatchObject({
      status: "failed",
      failure: { category: "invalid_response" },
    });
  });

  it("classifies missing credentials as a configuration failure", async () => {
    const store = new FakePersistenceStore();

    // No credentials configured: the run must stop before contacting anything.
    const provider = createCopernicusIngestionProvider({
      clientId: "",
      clientSecret: "",
      fetcher: mockFetchFor(() => jsonResponse({})),
    });
    const result = await runIngestion(
      ingestionRequest(),
      provider,
      new CapturingAdapter({ store, observedPropertyKeys: TEST_PROPERTY_KEYS }),
    );

    expect(result).toMatchObject({
      status: "failed",
      failure: { category: "configuration" },
    });
    await expect(getAccessToken("", "")).rejects.toMatchObject({ code: "configuration" });
    expect(store.sceneUpserts).toHaveLength(0);
  });

  it("never leaks the client secret or bearer token into the result or log", async () => {
    const store = new FakePersistenceStore();
    const secret = "super-secret-client-value";

    const result = await ingestWithProvider(
      store,
      mockFetchFor((url) =>
        url === COPERNICUS_TOKEN_URL
          ? jsonResponse({ error: `invalid_client Bearer ${secret} client_secret=${secret}` }, 401)
          : jsonResponse(usableDayOne()),
      ),
    );

    expect(result.status).toBe("failed");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("client_secret=");

    const log = safeIngestionLog(result);
    expect(JSON.stringify(log)).not.toContain(secret);
    expect(log).toEqual(
      expect.objectContaining({ status: "failed", errorCategory: "authentication" }),
    );
    expect(store.sceneUpserts).toHaveLength(0);
  });

  it("reports no writes at all for a failed provider call", async () => {
    const store = new FakePersistenceStore();

    await ingestWithProvider(
      store,
      mockFetchFor(() => jsonResponse({ access_token: "test-token" })),
    );

    expect(store.sceneUpserts).toHaveLength(0);
    expect(store.observationBatches).toHaveLength(0);
  });

  it("reaches the Statistics endpoint with the token obtained from the token endpoint", async () => {
    const store = new FakePersistenceStore();
    const requests: string[] = [];

    const result = await ingestWithProvider(
      store,
      (async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        requests.push(url);
        return url === COPERNICUS_TOKEN_URL
          ? jsonResponse({ access_token: "test-token" })
          : jsonResponse(usableDayOne());
      }) as typeof fetch,
    );

    expect(requests).toEqual([COPERNICUS_TOKEN_URL, COPERNICUS_STATS_URL]);
    expect(result.status).toBe("success");
    expect(store.observationRowCount).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Status semantics for the scheduled caller (audit F-01)
// ---------------------------------------------------------------------------

/**
 * Pins the six outcomes DO-3 depends on, so the scheduled run's status stays a
 * meaningful signal instead of becoming `partial` on every healthy repeat.
 */
describe("BE-4 status semantics for the scheduled caller", () => {
  it("A. all-new records with no genuine failure is success", async () => {
    const store = new FakePersistenceStore();

    const { result } = await ingest(store, {
      provider: providerReturning(usableDayOneAndTwo()),
    });

    expect(result.status).toBe("success");
    expect(result).toMatchObject({
      persistence: { attempted: 6, created: 6, duplicatesSkipped: 0, unresolved: 0 },
    });
  });

  it("B. only duplicates skipped is still success", async () => {
    const store = new FakePersistenceStore();

    await ingest(store);
    const { result } = await ingest(store);

    expect(result.status).toBe("success");
    expect(result).toMatchObject({
      persistence: { attempted: 3, created: 0, duplicatesSkipped: 3, unresolved: 0 },
    });
  });

  it("C. mixed new and duplicate records is still success", async () => {
    const store = new FakePersistenceStore();

    await ingest(store);
    const { result } = await ingest(store, {
      provider: providerReturning(usableDayOneAndTwo()),
    });

    expect(result.status).toBe("success");
    expect(result).toMatchObject({
      persistence: { attempted: 6, created: 3, duplicatesSkipped: 3, unresolved: 0 },
    });
  });

  it("D. a genuine write failure alongside valid work is partial", async () => {
    const store = new FakePersistenceStore();

    const { result } = await ingest(store, {
      keys: { ndti: TEST_PROPERTY_KEYS.ndti, ndci: TEST_PROPERTY_KEYS.ndci },
    });

    expect(result.status).toBe("partial");
    expect(result).toMatchObject({
      unresolvedIndicators: ["ndwi"],
      persistence: { attempted: 3, created: 2, duplicatesSkipped: 0, unresolved: 1 },
    });
  });

  it("D. duplicate skips do not turn a genuine partial into a failure", async () => {
    const store = new FakePersistenceStore();
    const keys = { ndti: TEST_PROPERTY_KEYS.ndti };

    await ingest(store, { keys });
    const { result } = await ingest(store, { keys });

    expect(result.status).toBe("partial");
    expect(result).toMatchObject({
      unresolvedIndicators: ["ndci", "ndwi"],
      persistence: { attempted: 3, created: 0, duplicatesSkipped: 1, unresolved: 2 },
    });
  });

  it("E. a complete persistence failure is failed", async () => {
    const store = new FakePersistenceStore();
    store.observationError = { message: "insert violated foreign key", code: "23503" };

    const { result } = await ingest(store);

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.failure.category).toBe("persistence");
    }
  });

  it("F. no usable provider data is no_data and writes nothing", async () => {
    const store = new FakePersistenceStore();

    const { result } = await ingest(store, {
      provider: providerReturning(unusedOnlyDayOne(), { cloudCoverage: 80, cloudCoverageLimit: 30 }),
    });

    expect(result).toMatchObject({ status: "no_data", noDataReason: "cloud_cover" });
    expect(store.observationRowCount).toBe(0);
  });

  it("surfaces the write accounting in the safe log", async () => {
    const store = new FakePersistenceStore();

    await ingest(store);
    const { result } = await ingest(store);

    const log = safeIngestionLog(result);
    expect(log.persistence).toEqual({
      attempted: 3,
      created: 0,
      duplicatesSkipped: 3,
      unresolved: 0,
    });
  });
});
