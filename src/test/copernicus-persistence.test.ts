import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runIngestion,
  type IngestionProvider,
} from "../../supabase/functions/copernicus-data/ingestion";
import type { IngestionRequest } from "../../supabase/functions/copernicus-data/domain";
import {
  MissingFeatureOfInterestError,
  OBSERVATION_CONFLICT_TARGET,
  SCENE_CONFLICT_TARGET,
  SupabasePersistenceAdapter,
  type ObservationInsert,
  type PersistenceStore,
  type PersistenceWriteSummary,
  type SceneInsert,
  type StoreError,
  type StoreResult,
} from "../../supabase/functions/copernicus-data/persistence";

/**
 * Fake of the persistence store port. It mirrors the confirmed unique
 * constraints: a repeated scene key resolves to the same row, and an
 * observation that already exists under the confirmed observation key is not
 * inserted again (the `ON CONFLICT DO NOTHING` behavior).
 */
class FakePersistenceStore implements PersistenceStore {
  readonly sceneUpserts: SceneInsert[] = [];
  readonly insertedObservations: ObservationInsert[] = [];
  readonly observationBatches: ObservationInsert[][] = [];

  featureId: string | null = "feature-whole-area-1";
  featureError: StoreError | null = null;
  sceneError: StoreError | null = null;
  observationError: StoreError | null = null;

  private readonly scenesByKey = new Map<string, string>();
  private readonly observationsByKey = new Map<string, string>();
  private nextId = 0;

  async upsertScene(row: SceneInsert): Promise<StoreResult<{ id: string }>> {
    this.sceneUpserts.push(row);
    if (this.sceneError) return { data: null, error: this.sceneError };

    const key = `${row.region_id}|${row.source_id}|${row.scene_date}`;
    let sceneId = this.scenesByKey.get(key);
    if (!sceneId) {
      sceneId = this.newId("scene");
      this.scenesByKey.set(key, sceneId);
    }
    return { data: { id: sceneId }, error: null };
  }

  async findWholeAreaFeatureId(): Promise<StoreResult<{ id: string }>> {
    if (this.featureError) return { data: null, error: this.featureError };
    return { data: this.featureId ? { id: this.featureId } : null, error: null };
  }

  async insertObservationsIgnoringDuplicates(rows: readonly ObservationInsert[]) {
    this.observationBatches.push([...rows]);
    if (this.observationError) return { data: null, error: this.observationError };

    const created: Array<{ id: string }> = [];
    for (const row of rows) {
      const key = `${row.property_key}|${row.feature_id}|${row.source_id}|${row.phenomenon_time}`;
      if (this.observationsByKey.has(key)) continue;
      this.observationsByKey.set(key, this.newId("observation"));
      this.insertedObservations.push(row);
      created.push({ id: this.observationsByKey.get(key)! });
    }
    return { data: created, error: null };
  }

  get sceneRowCount(): number {
    return this.scenesByKey.size;
  }

  get observationRowCount(): number {
    return this.observationsByKey.size;
  }

  private newId(prefix: string): string {
    this.nextId += 1;
    return `${prefix}-${this.nextId}`;
  }
}

/** Adapter wrapper that captures the write summary normally only logged. */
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

/**
 * Confirmed Phase 1 `observed_property.key` values used by the Vembanad
 * reference data.
 */
const TEST_PROPERTY_KEYS = {
  ndti: "ndti",
  ndci: "ndci",
  ndwi: "ndwi",
};

function usableResponse() {
  return {
    data: [
      {
        interval: { from: "2026-09-01T00:00:00Z", to: "2026-09-02T00:00:00Z" },
        outputs: {
          default: {
            bands: {
              B0: { stats: { mean: 0.2, stDev: 0.03, sampleCount: 10 } },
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

/** A valid Copernicus response whose scene contains no usable pixels. */
function unusableResponse() {
  return {
    data: [
      {
        interval: { from: "2026-09-01T00:00:00Z", to: "2026-09-02T00:00:00Z" },
        outputs: {
          default: {
            bands: {
              B0: { stats: { mean: 0, sampleCount: 0 } },
              B1: { stats: { mean: 0, sampleCount: 0 } },
              B2: { stats: { mean: 0, sampleCount: 0 } },
              B5: { stats: { mean: 0, sampleCount: 0 } },
            },
          },
        },
      },
    ],
  };
}

function ingestionRequest(): IngestionRequest {
  return {
    regionKey: "vembanad",
    sourceKey: "sentinel-2-l2a",
    bbox: [76.3, 9.48, 76.45, 9.65],
    fromDate: "2026-09-01",
    toDate: "2026-09-02",
    aggregationInterval: "P1D",
    maxCloudCoverage: 30,
  };
}

function providerReturning(response: unknown): IngestionProvider {
  return { fetchStatistics: async () => ({ response }) };
}

async function ingest(
  store: FakePersistenceStore,
  {
    provider = providerReturning(usableResponse()),
    keys = TEST_PROPERTY_KEYS,
    adapter = new CapturingAdapter({ store, observedPropertyKeys: keys }),
  }: {
    provider?: IngestionProvider;
    keys?: Partial<Record<"ndti" | "ndci" | "ndwi", string>>;
    adapter?: CapturingAdapter;
  } = {},
) {
  const result = await runIngestion(ingestionRequest(), provider, adapter);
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

describe("BE-4 confirmed-schema data contract", () => {
  it("uses the unique constraints confirmed by BE-2 Migration 1 for idempotency", () => {
    expect(SCENE_CONFLICT_TARGET).toBe("region_id,source_id,scene_date");
    expect(OBSERVATION_CONFLICT_TARGET).toBe(
      "property_key,feature_id,source_id,phenomenon_time",
    );
  });
});

describe("BE-4 scene persistence", () => {
  it("inserts one scene row for a first ingestion of a satellite day", async () => {
    const store = new FakePersistenceStore();

    const { result } = await ingest(store);

    expect(result.status).toBe("success");
    expect(store.sceneUpserts).toHaveLength(1);
    expect(store.sceneUpserts[0]).toMatchObject({
      region_id: "vembanad",
      source_id: "sentinel-2-l2a",
      scene_date: "2026-09-01",
    });
    expect(store.sceneRowCount).toBe(1);
  });

  it("reuses the same scene row when the same satellite day is ingested again", async () => {
    const store = new FakePersistenceStore();

    const first = await ingest(store);
    const second = await ingest(store);

    // The upsert is issued twice, but the confirmed unique key keeps one row.
    expect(store.sceneUpserts).toHaveLength(2);
    expect(store.sceneRowCount).toBe(1);

    const firstSceneId = store.insertedObservations[0].scene_id;
    // A duplicate-only repeat is an idempotent no-op, not a partial write.
    expect(second.result.status).toBe("success");
    expect(firstSceneId).toBe("scene-1");
    expect(store.insertedObservations.every((row) => row.scene_id === firstSceneId)).toBe(true);
    expect(first.adapter.summaries[0]).toMatchObject({ recordsCreated: 3, duplicatesSkipped: 0 });
  });
});

describe("BE-4 observation persistence", () => {
  it("persists one observation per Phase 1 indicator against the whole-area feature", async () => {
    const store = new FakePersistenceStore();

    const { result, adapter } = await ingest(store);

    expect(result.status).toBe("success");
    expect(store.insertedObservations).toHaveLength(3);
    expect(store.observationRowCount).toBe(3);

    expect(store.insertedObservations[0]).toEqual({
      property_key: "ndti",
      feature_id: "feature-whole-area-1",
      source_id: "sentinel-2-l2a",
      scene_id: "scene-1",
      phenomenon_time: "2026-09-01T00:00:00Z",
      value: 0.2,
      // Provider-supplied standard deviation is preserved; NDCI/NDWI had none.
      std_dev: 0.03,
      sample_count: 10,
      // Migration 1 has no confirmed denominator for a valid-pixel fraction.
      valid_fraction: null,
    });

    expect(store.insertedObservations.map((row) => row.property_key)).toEqual([
      "ndti",
      "ndci",
      "ndwi",
    ]);
    expect(store.insertedObservations.map((row) => row.value)).toEqual([0.2, 0.1, 0.4]);
    expect(adapter.summaries[0]).toEqual({
      recordsCreated: 3,
      duplicatesSkipped: 0,
      unresolvedIndicators: [],
    });
  });

  it("does not create duplicate observations when the same ingestion is repeated", async () => {
    const store = new FakePersistenceStore();

    await ingest(store);
    const { result, adapter } = await ingest(store);

    expect(store.observationBatches).toHaveLength(2);
    expect(store.observationRowCount).toBe(3);
    expect(store.insertedObservations).toHaveLength(3);
    // The second run attempted all three writes and the database skipped them.
    expect(adapter.summaries[0]).toEqual({
      recordsCreated: 0,
      duplicatesSkipped: 3,
      unresolvedIndicators: [],
    });
    // Skipped duplicates are the database enforcing idempotency, not a failure.
    expect(result.status).toBe("success");
    expect(result).toMatchObject({
      persistence: { attempted: 3, created: 0, duplicatesSkipped: 3, unresolved: 0 },
    });
  });
});

describe("BE-4 persistence failures", () => {
  it("fails the run instead of silently succeeding when the scene write fails", async () => {
    const store = new FakePersistenceStore();
    store.sceneError = { message: "permission denied for table scene", code: "42501" };

    const { result } = await ingest(store);

    expect(result).toMatchObject({ status: "failed", failure: { category: "persistence" } });
    if (result.status === "failed") {
      expect(result.failure.message).toContain("scene upsert failed");
    }
    expect(store.observationRowCount).toBe(0);
  });

  it("fails the run and surfaces the database error when the observation write fails", async () => {
    const store = new FakePersistenceStore();
    store.observationError = { message: "insert violated foreign key", code: "23503" };

    const { result } = await ingest(store);

    expect(result).toMatchObject({ status: "failed", failure: { category: "persistence" } });
    if (result.status === "failed") {
      expect(result.failure.message).toContain("observation insert failed");
    }
    expect(store.observationRowCount).toBe(0);
  });

  it("fails before writing anything when the whole-area feature of interest is missing", async () => {
    const store = new FakePersistenceStore();
    store.featureId = null;

    const { result } = await ingest(store);

    expect(result).toMatchObject({ status: "failed", failure: { category: "persistence" } });
    if (result.status === "failed") {
      expect(result.failure.message).toContain("whole_area");
    }
    // No scene row is left behind by a failed feature lookup.
    expect(store.sceneUpserts).toHaveLength(0);
    expect(store.observationRowCount).toBe(0);
  });

  it("models the missing feature-of-interest failure explicitly", () => {
    expect(new MissingFeatureOfInterestError("vembanad").message).toContain("vembanad");
  });
});

describe("BE-4 unresolved observed_property keys", () => {
  it("reports every indicator as unresolved and writes no observation when no keys are configured", async () => {
    const store = new FakePersistenceStore();

    const { result, adapter } = await ingest(store, { keys: {} });

    expect(result.status).toBe("partial");
    expect(result).toMatchObject({ unresolvedIndicators: ["ndti", "ndci", "ndwi"] });
    expect(adapter.summaries[0]).toEqual({
      recordsCreated: 0,
      duplicatesSkipped: 0,
      unresolvedIndicators: ["ndti", "ndci", "ndwi"],
    });
    // Scenes still persist; only the observations with unknown foreign keys stop.
    expect(store.sceneRowCount).toBe(1);
    expect(store.observationRowCount).toBe(0);
    expect(store.observationBatches).toHaveLength(0);
  });

  it("persists only the indicators whose key is configured", async () => {
    const store = new FakePersistenceStore();

    const { result, adapter } = await ingest(store, {
      keys: { ndti: TEST_PROPERTY_KEYS.ndti },
    });

    expect(result.status).toBe("partial");
    expect(result).toMatchObject({ unresolvedIndicators: ["ndci", "ndwi"] });
    expect(store.observationRowCount).toBe(1);
    expect(store.insertedObservations[0].property_key).toBe("ndti");
    expect(adapter.summaries[0]).toEqual({
      recordsCreated: 1,
      duplicatesSkipped: 0,
      unresolvedIndicators: ["ndci", "ndwi"],
    });
  });
});

describe("BE-4 unusable imagery", () => {
  it("records no_data and no numeric observation when the scene has no usable pixels", async () => {
    const store = new FakePersistenceStore();

    const { result } = await ingest(store, {
      provider: providerReturning(unusableResponse()),
    });

    expect(result).toMatchObject({ status: "no_data", noDataReason: "no_usable_pixels" });
    expect(result.observations).toEqual([]);
    // No zero, no fabricated measurement: nothing is written at all.
    expect(store.sceneUpserts).toHaveLength(0);
    expect(store.observationBatches).toHaveLength(0);
    expect(store.observationRowCount).toBe(0);
    expect(store.insertedObservations).toHaveLength(0);
  });
});
