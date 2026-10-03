/**
 * Bounded BE-4 Copernicus/Supabase preflight — dev/test only.
 *
 * This deliberately persists a maximum of two small historical windows for
 * Vembanad, then reruns one unchanged to prove database idempotency. It is
 * gated by BE4_LIVE_PREFLIGHT=1 plus an exact expected dev/test project ref,
 * and must never receive production credentials or a production URL. Set
 * BE4_LIVE_EXPECTED_PROJECT_REF to the approved dev/test project ref.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createCopernicusIngestionProvider, runIngestion } from "../../supabase/functions/copernicus-data/ingestion";
import { SupabasePersistenceAdapter, type ObservationInsert, type PersistenceStore, type SceneInsert, type StoreResult } from "../../supabase/functions/copernicus-data/persistence";
import type { IngestionRequest } from "../../supabase/functions/copernicus-data/domain";
import { VEMBANAD_BBOX } from "../../supabase/functions/copernicus-data/processing";
import { assertApprovedDevTestTarget, isLiveWriteOptedIn } from "./live-project-guard";

const url = process.env.BE4_LIVE_SUPABASE_URL;
const serviceRoleKey = process.env.BE4_LIVE_SERVICE_ROLE_KEY;
const copernicusClientId = process.env.COPERNICUS_CLIENT_ID;
const copernicusClientSecret = process.env.COPERNICUS_CLIENT_SECRET;
const LIVE_OPT_IN = isLiveWriteOptedIn(process.env.BE4_LIVE_PREFLIGHT);
if (LIVE_OPT_IN) {
  assertApprovedDevTestTarget({
    url,
    expectedProjectRef: process.env.BE4_LIVE_EXPECTED_PROJECT_REF,
    suiteName: "BE-4 live preflight",
  });
  if (!serviceRoleKey || !copernicusClientId || !copernicusClientSecret) {
    throw new Error("BE-4 live preflight opt-in requires the dev/test service-role and Copernicus credentials");
  }
}
const LIVE_READY = LIVE_OPT_IN && Boolean(url && serviceRoleKey && copernicusClientId && copernicusClientSecret);
const BACKFILL_ENABLED = process.env.BE4_LIVE_CONTROLLED_BACKFILL === "1";
const JANUARY_EXTENSION_ENABLED = process.env.BE4_LIVE_JANUARY_EXTENSION === "1";
const JANUARY_TARGET_ENABLED = process.env.BE4_LIVE_JANUARY_TARGET === "1";

const REGION_KEY = "vembanad";
const SOURCE_KEY = "sentinel-2-l2a";
const PROPERTY_KEYS = { ndti: "ndti", ndci: "ndci", ndwi: "ndwi" } as const;

function result<T>(data: T | null, error: { message: string; code?: string } | null): StoreResult<T> {
  return { data, error: error ? { message: error.message, code: error.code } : null };
}

class LivePersistenceStore implements PersistenceStore {
  featureLookups = 0;

  constructor(private readonly client: SupabaseClient) {}

  async upsertScene(row: SceneInsert) {
    const { data, error } = await this.client
      .from("scene")
      .upsert(row, { onConflict: "region_id,source_id,scene_date" })
      .select("id")
      .single();
    return result(data?.id ? { id: String(data.id) } : null, error);
  }

  async findWholeAreaFeatureId(regionId: string) {
    this.featureLookups += 1;
    const { data, error } = await this.client
      .from("feature_of_interest")
      .select("id")
      .eq("region_id", regionId)
      .eq("kind", "whole_area")
      .maybeSingle();
    return result(data?.id ? { id: String(data.id) } : null, error);
  }

  async insertObservationsIgnoringDuplicates(rows: readonly ObservationInsert[]) {
    const { data, error } = await this.client
      .from("observation")
      .upsert([...rows], {
        onConflict: "property_key,feature_id,source_id,phenomenon_time",
        ignoreDuplicates: true,
      })
      .select("id");
    return result(Array.isArray(data) ? data.map((row) => ({ id: String(row.id) })) : null, error);
  }
}

function request(fromDate: string, toDate: string, maxCloudCoverage = 30): IngestionRequest {
  return {
    regionKey: REGION_KEY,
    sourceKey: SOURCE_KEY,
    bbox: VEMBANAD_BBOX,
    fromDate,
    toDate,
    aggregationInterval: "P1D",
    maxCloudCoverage,
    processingVersion: "do-3-scheduled-v1",
  };
}

describe.skipIf(!LIVE_READY)("BE-4 bounded Copernicus live preflight (dev/test only)", () => {
  // Construct live dependencies only after the skip guard has been evaluated;
  // ordinary local test runs intentionally have no remote credentials.
  let client: SupabaseClient;
  let store: LivePersistenceStore;
  let adapter: SupabasePersistenceAdapter;
  let provider: ReturnType<typeof createCopernicusIngestionProvider>;

  beforeAll(() => {
    client = createClient(url ?? "", serviceRoleKey ?? "", {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    store = new LivePersistenceStore(client);
    adapter = new SupabasePersistenceAdapter({ store, observedPropertyKeys: PROPERTY_KEYS });
    provider = createCopernicusIngestionProvider({
      clientId: copernicusClientId ?? "",
      clientSecret: copernicusClientSecret ?? "",
    });
  });

  // One seven-day historical query window that yielded the 2024-01-13
  // Sentinel-2 aggregate; no broad backfill.
  const persistenceWindow = request("2024-01-10", "2024-01-16");

  it("authenticates, fetches one historical acquisition, persists Phase 1 indices, and reruns idempotently", async () => {
    const first = await runIngestion(persistenceWindow, provider, adapter);
    expect(["success", "partial"]).toContain(first.status);
    expect(first.recordsProcessed).toBeGreaterThan(0);
    expect(store.featureLookups).toBeGreaterThan(0);

    const rerun = await runIngestion(persistenceWindow, provider, adapter);
    // Idempotent rerun: every observation already exists, which is a success
    // with zero rows created, not a partial write.
    expect(rerun.status).toBe("success");
    expect(rerun.recordsProcessed).toBeGreaterThan(0);
    if (rerun.status === "success") {
      expect(rerun.persistence.created).toBe(0);
      expect(rerun.persistence.duplicatesSkipped).toBeGreaterThan(0);
    }

    const { data, error } = await client
      .from("observation")
      .select("property_key,feature_id,source_id,phenomenon_time,sample_count,valid_fraction")
      .eq("source_id", SOURCE_KEY)
      .in("property_key", ["ndti", "ndci", "ndwi"])
      .gte("phenomenon_time", "2024-01-10T00:00:00Z")
      .lt("phenomenon_time", "2024-01-17T00:00:00Z")
      .order("phenomenon_time", { ascending: true })
      .order("property_key", { ascending: true });
    expect(error).toBeNull();
    expect(data?.length).toBeGreaterThan(0);
    expect(data?.every((row) => row.source_id === SOURCE_KEY)).toBe(true);
    expect(data?.every((row) => ["ndti", "ndci", "ndwi"].includes(String(row.property_key)))).toBe(true);
    console.info("[BE-4 live preflight] persisted", data);
  }, 90_000);

  it("does not fabricate observations for a strict-cloud historical interval", async () => {
    const cloudy = request("2024-07-15", "2024-07-16", 0);
    const before = await client
      .from("observation")
      .select("id", { count: "exact", head: true })
      .eq("source_id", SOURCE_KEY)
      .gte("phenomenon_time", "2024-07-15T00:00:00Z")
      .lt("phenomenon_time", "2024-07-17T00:00:00Z");
    expect(before.error).toBeNull();

    const outcome = await runIngestion(cloudy, provider, adapter);
    expect(outcome.status).toBe("no_data");

    const after = await client
      .from("observation")
      .select("id", { count: "exact", head: true })
      .eq("source_id", SOURCE_KEY)
      .gte("phenomenon_time", "2024-07-15T00:00:00Z")
      .lt("phenomenon_time", "2024-07-17T00:00:00Z");
    expect(after.error).toBeNull();
    expect(after.count).toBe(before.count);
    console.info("[BE-4 live preflight] no-data", { reason: outcome.noDataReason });
  }, 90_000);

  it.skipIf(!BACKFILL_ENABLED)("runs the bounded January 2023–2025 seasonal-history backfill and stops on failure", async () => {
    const windows = [
      request("2023-01-10", "2023-01-16"),
      request("2023-01-20", "2023-01-26"),
      request("2024-01-10", "2024-01-16"),
      request("2024-01-20", "2024-01-26"),
      request("2025-01-10", "2025-01-16"),
      request("2025-01-20", "2025-01-26"),
    ];
    const outcomes: Array<{ from: string; to: string; status: string; records: number; noDataReason?: string }> = [];

    for (const window of windows) {
      const outcome = await runIngestion(window, provider, adapter);
      outcomes.push({
        from: window.fromDate,
        to: window.toDate,
        status: outcome.status,
        records: outcome.recordsProcessed,
        ...(outcome.status === "no_data" ? { noDataReason: outcome.noDataReason } : {}),
      });
      // A failed provider or persistence operation is a hard stop. Do not
      // continue into later windows and risk masking an operational defect.
      if (outcome.status === "failed") {
        throw new Error(`bounded backfill stopped at ${window.fromDate}: ${outcome.failure.category}`);
      }
    }

    expect(outcomes).toHaveLength(windows.length);
    console.info("[BE-4 controlled January backfill]", outcomes);
  }, 180_000);

  it.skipIf(!JANUARY_EXTENSION_ENABLED)("extends January history only until every active property reaches the seasonal minimum", async () => {
    const windows = [
      request("2023-01-01", "2023-01-09"),
      request("2024-01-01", "2024-01-09"),
      request("2025-01-01", "2025-01-09"),
    ];
    const outcomes: Array<{ from: string; to: string; status: string; records: number; noDataReason?: string }> = [];

    const januaryCounts = async () => {
      const { data, error } = await client
        .from("observation")
        .select("property_key,phenomenon_time")
        .eq("feature_id", "05de7322-7548-474d-a625-4cb5d9e4b030")
        .eq("source_id", SOURCE_KEY)
        .in("property_key", ["ndti", "ndci", "ndwi"])
        .gte("phenomenon_time", "2023-01-01T00:00:00Z")
        .lt("phenomenon_time", "2026-02-01T00:00:00Z");
      if (error) throw new Error(`January coverage query failed: ${error.message}`);
      return Object.fromEntries(["ndti", "ndci", "ndwi"].map((key) => [
        key,
        (data ?? []).filter((row) => row.property_key === key).length,
      ]));
    };

    for (const window of windows) {
      const before = await januaryCounts();
      if (Object.values(before).every((count) => count >= 6)) break;

      const outcome = await runIngestion(window, provider, adapter);
      outcomes.push({
        from: window.fromDate,
        to: window.toDate,
        status: outcome.status,
        records: outcome.recordsProcessed,
        ...(outcome.status === "no_data" ? { noDataReason: outcome.noDataReason } : {}),
      });
      if (outcome.status === "failed") {
        throw new Error(`January extension stopped at ${window.fromDate}: ${outcome.failure.category}`);
      }
    }

    const counts = await januaryCounts();
    expect(Object.values(counts).every((count) => count >= 6)).toBe(true);
    console.info("[BE-4 January extension]", { outcomes, counts });
  }, 180_000);

  it.skipIf(!JANUARY_TARGET_ENABLED)("ingests one bounded January 2026 target window for seasonal evaluation", async () => {
    const target = request("2026-01-10", "2026-01-16");
    const outcome = await runIngestion(target, provider, adapter);
    expect(["success", "partial"]).toContain(outcome.status);
    expect(outcome.recordsProcessed).toBeGreaterThan(0);
    console.info("[BE-4 January 2026 target]", {
      status: outcome.status,
      recordsProcessed: outcome.recordsProcessed,
    });
  }, 90_000);
});
