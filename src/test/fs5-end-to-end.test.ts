/**
 * FS-5 backend-chain E2E — opt-in, dev/test only.
 *
 * It proves the backend path using the approved personal project only:
 * Copernicus -> BE-4 -> persisted observations -> BE-5 -> BE-6 DTO.
 * The test creates one deterministic disposable current observation for the
 * alert leg and removes it (and its cascading alert) in afterAll. Opt in with
 * FS5_LIVE_E2E=1 and set FS5_LIVE_EXPECTED_PROJECT_REF to the approved ref.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createCopernicusIngestionProvider, runIngestion } from "../../supabase/functions/copernicus-data/ingestion";
import { SupabasePersistenceAdapter, type ObservationInsert, type PersistenceStore, type SceneInsert } from "../../supabase/functions/copernicus-data/persistence";
import { VEMBANAD_BBOX } from "../../supabase/functions/copernicus-data/processing";
import { runAlertEvaluation } from "../../supabase/functions/baseline-alerts/alert-run";
import { buildV1Config } from "../../supabase/functions/baseline-alerts/config";
import type { AlertInsert, AlertRuleInsert, AlertStore, AlertStoreResult, ObservationRow as AlertObservationRow } from "../../supabase/functions/baseline-alerts/alert-persistence";
import { loadDashboard, parseDashboardRequest } from "../../supabase/functions/dashboard-api/dashboard-service";
import type { AlertRow, DashboardStore, DashboardStoreResult, FeatureRow, ObservationRow } from "../../supabase/functions/dashboard-api/dashboard-store";
import type { Phase1PropertyKey } from "../../supabase/functions/dashboard-api/domain";
import { assertApprovedDevTestTarget, isLiveWriteOptedIn } from "./live-project-guard";
import { createBudgetGuard } from "../../supabase/functions/copernicus-data/budget-guard";
import type { IngestionProvider } from "../../supabase/functions/copernicus-data/ingestion";
import { persistCreditExhaustionGaps } from "../../supabase/functions/copernicus-data/budget-gap";
import {
  LiveBudgetStore,
  cleanupBudgetPeriods,
  createLiveCreditStatusReader,
  createLiveDashboardStore,
} from "./be10-live-budget-store";

const PROJECT_REF = "wgbdrverontxeqnaspcn";
const REGION = "vembanad";
const SOURCE = "sentinel-2-l2a";
const PROPERTIES = ["ndti", "ndci", "ndwi"] as const;
const FS5_OBSERVATION_ID = "00000000-0000-4000-8000-00000000f501";
const FS5_TARGET_AT = "2026-01-31T12:00:00.000Z";
const FS5_EVALUATED_AT = "2026-01-31T23:59:59.000Z";
const url = process.env.FS5_LIVE_SUPABASE_URL ?? process.env.SUPABASE_URL;
const EXPECTED_PROJECT_REF = process.env.FS5_LIVE_EXPECTED_PROJECT_REF;
const LIVE_OPT_IN = isLiveWriteOptedIn(process.env.FS5_LIVE_E2E);
if (LIVE_OPT_IN) {
  assertApprovedDevTestTarget({ url, expectedProjectRef: EXPECTED_PROJECT_REF, suiteName: "FS-5 live E2E" });
}
const serviceRoleKey = process.env.FS5_LIVE_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY;
const copernicusClientId = process.env.COPERNICUS_CLIENT_ID;
const copernicusClientSecret = process.env.COPERNICUS_CLIENT_SECRET;
if (LIVE_OPT_IN && (!serviceRoleKey || !copernicusClientId || !copernicusClientSecret)) {
  throw new Error("FS-5 live E2E opt-in requires dev/test service-role and Copernicus credentials");
}
const LIVE_READY = LIVE_OPT_IN && Boolean(url && serviceRoleKey && copernicusClientId && copernicusClientSecret);
/** Separate opt-in for the BE-10 budget leg, which needs the BE-10 migration applied. */
const BUDGET_ENABLED = process.env.FS5_LIVE_BUDGET === "1";
const OBSERVATION_COLUMNS = "id,property_key,feature_id,source_id,phenomenon_time,value,std_dev,sample_count,valid_fraction,scene:scene_id(scene_date)";

export function dashboardHistoryContainsFixture(
  history: readonly { value: number; observedAt: string; sourceId: string }[],
  fixture: { value: number; observedAt: string; sourceId: string },
): boolean {
  return history.some((sample) =>
    sample.value === fixture.value &&
    sample.sourceId === fixture.sourceId &&
    Date.parse(sample.observedAt) === Date.parse(fixture.observedAt),
  );
}

describe("FS-5 fixture assertion", () => {
  it("finds its fixture even when newer unrelated observations exist", () => {
    const fixture = { value: 0.5, observedAt: FS5_TARGET_AT, sourceId: SOURCE };
    expect(dashboardHistoryContainsFixture([
      fixture,
      { value: 0.7, observedAt: "2026-03-01T00:00:00.000Z", sourceId: SOURCE },
    ], fixture)).toBe(true);
  });

  it("fails when the expected fixture is absent", () => {
    expect(dashboardHistoryContainsFixture([
      { value: 0.7, observedAt: "2026-03-01T00:00:00.000Z", sourceId: SOURCE },
    ], { value: 0.5, observedAt: FS5_TARGET_AT, sourceId: SOURCE })).toBe(false);
  });
});

function result<T>(data: T | null, error: { message: string; code?: string } | null) {
  return { data, error: error ? { message: error.message, code: error.code } : null };
}

class Fs5PersistenceStore implements PersistenceStore {
  lastInserted = 0;
  lastAttempted = 0;
  constructor(private readonly client: SupabaseClient) {}
  async upsertScene(row: SceneInsert) { const { data, error } = await this.client.from("scene").upsert(row, { onConflict: "region_id,source_id,scene_date" }).select("id").single(); return result(data?.id ? { id: String(data.id) } : null, error); }
  async findWholeAreaFeatureId(regionId: string) { const { data, error } = await this.client.from("feature_of_interest").select("id").eq("region_id", regionId).eq("kind", "whole_area").maybeSingle(); return result(data?.id ? { id: String(data.id) } : null, error); }
  async insertObservationsIgnoringDuplicates(rows: readonly ObservationInsert[]) { this.lastAttempted = rows.length; const { data, error } = await this.client.from("observation").upsert([...rows], { onConflict: "property_key,feature_id,source_id,phenomenon_time", ignoreDuplicates: true }).select("id"); this.lastInserted = Array.isArray(data) ? data.length : 0; return result(Array.isArray(data) ? data.map((row) => ({ id: String(row.id) })) : null, error); }
}

class Fs5AlertStore implements AlertStore {
  constructor(private readonly client: SupabaseClient) {}
  async findWholeAreaFeatureId(regionId: string): Promise<AlertStoreResult<{ id: string }>> { const { data, error } = await this.client.from("feature_of_interest").select("id").eq("region_id", regionId).eq("kind", "whole_area").maybeSingle(); return result(data?.id ? { id: String(data.id) } : null, error); }
  async findObservationById(id: string): Promise<AlertStoreResult<AlertObservationRow>> { const { data, error } = await this.client.from("observation").select("id,property_key,feature_id,source_id,phenomenon_time,value").eq("id", id).maybeSingle(); return result((data as AlertObservationRow | null) ?? null, error); }
  async findLatestObservation(query: { propertyKey: string; featureId: string; sourceKey: string; atOrBefore: string }): Promise<AlertStoreResult<AlertObservationRow>> { const { data, error } = await this.client.from("observation").select("id,property_key,feature_id,source_id,phenomenon_time,value").eq("property_key", query.propertyKey).eq("feature_id", query.featureId).eq("source_id", query.sourceKey).lte("phenomenon_time", query.atOrBefore).order("phenomenon_time", { ascending: false }).limit(1).maybeSingle(); return result((data as AlertObservationRow | null) ?? null, error); }
  async findObservationHistory(query: { propertyKey: string; featureId: string; from: string; to: string; sourceKey?: string }): Promise<AlertStoreResult<AlertObservationRow[]>> { let request = this.client.from("observation").select("id,property_key,feature_id,source_id,phenomenon_time,value").eq("property_key", query.propertyKey).eq("feature_id", query.featureId).gte("phenomenon_time", query.from).lte("phenomenon_time", query.to).order("phenomenon_time", { ascending: true }); if (query.sourceKey) request = request.eq("source_id", query.sourceKey); const { data, error } = await request; return result((data as AlertObservationRow[] | null) ?? null, error); }
  async upsertAlertRules(rows: readonly AlertRuleInsert[]): Promise<AlertStoreResult<unknown>> { const { error } = await this.client.from("alert_rule").upsert([...rows], { onConflict: "id" }); return result(null, error); }
  async insertAlertsIgnoringDuplicates(rows: readonly AlertInsert[]): Promise<AlertStoreResult<Array<{ id: string }>>> { const { data, error } = await this.client.from("alert").upsert([...rows], { onConflict: "observation_id,rule_id", ignoreDuplicates: true }).select("id"); return result(Array.isArray(data) ? data.map((row) => ({ id: String(row.id) })) : null, error); }
}

function dashboardObservations(data: unknown): ObservationRow[] {
  return Array.isArray(data) ? data.map((item) => { const row = item as Record<string, unknown>; const scene = row.scene as Record<string, unknown> | null; return { id: String(row.id), property_key: String(row.property_key), feature_id: String(row.feature_id), source_id: String(row.source_id), phenomenon_time: String(row.phenomenon_time), value: row.value as number | string, std_dev: row.std_dev as number | string | null, sample_count: row.sample_count as number | null, valid_fraction: row.valid_fraction as number | string | null, scene_date: scene?.scene_date ? String(scene.scene_date) : null }; }) : [];
}

class Fs5DashboardStore implements DashboardStore {
  constructor(private readonly client: SupabaseClient) {}
  async findRegion(id: string) { const { data, error } = await this.client.from("region").select("id").eq("id", id).maybeSingle(); return result(data?.id ? { id: String(data.id) } : null, error); }
  async findSource(id: string) { const { data, error } = await this.client.from("source").select("id").eq("id", id).maybeSingle(); return result(data?.id ? { id: String(data.id) } : null, error); }
  async findFeatures(regionId: string): Promise<DashboardStoreResult<FeatureRow[]>> { const { data, error } = await this.client.from("feature_of_interest").select("id,region_id,kind").eq("region_id", regionId); return result(Array.isArray(data) ? data.map((row) => ({ id: String(row.id), region_id: String(row.region_id), kind: String(row.kind) })) : [], error); }
  async findObservedProperties(keys: readonly Phase1PropertyKey[]) { const { data, error } = await this.client.from("observed_property").select("key,active").in("key", [...keys]); return result(Array.isArray(data) ? data.map((row) => ({ key: String(row.key), active: row.active === true })) : [], error); }
  async findLatestObservation(query: { featureId: string; propertyKey: Phase1PropertyKey; sourceId?: string }) { let request = this.client.from("observation").select(OBSERVATION_COLUMNS).eq("feature_id", query.featureId).eq("property_key", query.propertyKey).order("phenomenon_time", { ascending: false }).limit(1); if (query.sourceId) request = request.eq("source_id", query.sourceId); const { data, error } = await request; return result(dashboardObservations(data)[0] ?? null, error); }
  async findObservationHistory(query: { featureIds: readonly string[]; propertyKeys: readonly Phase1PropertyKey[]; sourceId?: string; from: string; to: string; limit: number }) { let request = this.client.from("observation").select(OBSERVATION_COLUMNS).in("feature_id", [...query.featureIds]).in("property_key", [...query.propertyKeys]).gte("phenomenon_time", query.from).lte("phenomenon_time", query.to).order("phenomenon_time", { ascending: true }).limit(query.limit); if (query.sourceId) request = request.eq("source_id", query.sourceId); const { data, error } = await request; return result(dashboardObservations(data), error); }
  async findRecentAlerts(query: { featureIds: readonly string[]; sourceId?: string; limit: number }) { let request = this.client.from("alert").select("id,observation_id,rule_id,feature_id,indicator,severity,current_value,baseline_value,deviation_score,observed_at,message,created_at,observation!inner(source_id)").in("feature_id", [...query.featureIds]).order("observed_at", { ascending: false }).limit(query.limit); if (query.sourceId) request = request.eq("observation.source_id", query.sourceId); const { data, error } = await request; const rows: AlertRow[] = Array.isArray(data) ? data.map((item) => { const row = item as Record<string, unknown>; const observation = row.observation as Record<string, unknown> | null; return { id: String(row.id), observation_id: String(row.observation_id), rule_id: String(row.rule_id), feature_id: String(row.feature_id), indicator: String(row.indicator), severity: String(row.severity), current_value: row.current_value as number | string, baseline_value: row.baseline_value as number | string, deviation_score: row.deviation_score as number | string, observed_at: String(row.observed_at), message: String(row.message), created_at: String(row.created_at), source_id: observation?.source_id ? String(observation.source_id) : null }; }) : []; return result(rows, error); }
}

describe.skipIf(!LIVE_READY)("FS-5 backend E2E chain (blue-sentinel-dev_TEST only)", () => {
  let client: SupabaseClient;
  let featureId: string;
  let cleanupRows = 0;
  let cleanedAlerts = 0;

  beforeAll(async () => {
    // The exact approved project was checked before the suite can construct a
    // privileged client; keep this local guard adjacent to construction too.
    if (!url || EXPECTED_PROJECT_REF !== PROJECT_REF) throw new Error("FS-5 refuses any project other than blue-sentinel-dev_TEST");
    client = createClient(url, serviceRoleKey ?? "", { auth: { persistSession: false, autoRefreshToken: false } });
    // A prior interrupted run may leave only this deterministic FS-5 row.
    const { error: alertError } = await client.from("alert").delete().eq("observation_id", FS5_OBSERVATION_ID);
    if (alertError) throw new Error(`FS-5 alert residue cleanup failed: ${alertError.message}`);
    const { error: observationError } = await client.from("observation").delete().eq("id", FS5_OBSERVATION_ID);
    if (observationError) throw new Error(`FS-5 observation residue cleanup failed: ${observationError.message}`);
    const { data, error } = await client.from("feature_of_interest").select("id").eq("region_id", REGION).eq("kind", "whole_area").maybeSingle();
    if (error || !data?.id) throw new Error(`FS-5 whole-area lookup failed: ${error?.message ?? "missing feature"}`);
    featureId = String(data.id);
  });

  afterAll(async () => {
    if (!client) return;
    const { count: alertCount, error: alertError } = await client.from("alert").delete({ count: "exact" }).eq("observation_id", FS5_OBSERVATION_ID);
    if (alertError) throw new Error(`FS-5 alert cleanup failed: ${alertError.message}`);
    const { count: observationCount, error: observationError } = await client.from("observation").delete({ count: "exact" }).eq("id", FS5_OBSERVATION_ID);
    if (observationError) throw new Error(`FS-5 observation cleanup failed: ${observationError.message}`);
    cleanedAlerts = alertCount ?? 0;
    cleanupRows = observationCount ?? 0;
    expect(cleanedAlerts).toBe(1);
    expect(cleanupRows).toBe(1);
    console.info("[FS-5 cleanup]", { observationsRemoved: cleanupRows, alertsRemoved: cleanedAlerts });
  });

  it("runs the bounded BE-4 -> BE-5 -> BE-6 backend chain without fake data", async () => {
    const persistenceStore = new Fs5PersistenceStore(client);
    const persistence = new SupabasePersistenceAdapter({ store: persistenceStore, observedPropertyKeys: { ndti: "ndti", ndci: "ndci", ndwi: "ndwi" } });
    const provider = createCopernicusIngestionProvider({ clientId: copernicusClientId ?? "", clientSecret: copernicusClientSecret ?? "" });
    const knownWindow = { regionKey: REGION, sourceKey: SOURCE, bbox: VEMBANAD_BBOX, fromDate: "2024-01-10", toDate: "2024-01-16", aggregationInterval: "P1D" as const, maxCloudCoverage: 30, processingVersion: "do-3-scheduled-v1" };
    const first = await runIngestion(knownWindow, provider, persistence);
    const rerun = await runIngestion(knownWindow, provider, persistence);
    expect(["success", "partial"]).toContain(first.status);
    // The rerun re-attempts every write and the database skips them all: an
    // idempotent success, not a partial write.
    expect(rerun.status).toBe("success");
    expect(persistenceStore.lastAttempted).toBeGreaterThan(0);
    expect(persistenceStore.lastInserted).toBe(0);
    const rerunAttempts = persistenceStore.lastAttempted;
    const rerunInserted = persistenceStore.lastInserted;

    const { data: ingested, error: ingestedError } = await client.from("observation").select("property_key,feature_id,source_id,phenomenon_time,value,valid_fraction").eq("feature_id", featureId).eq("source_id", SOURCE).in("property_key", [...PROPERTIES]).gte("phenomenon_time", "2024-01-10T00:00:00Z").lt("phenomenon_time", "2024-01-17T00:00:00Z");
    expect(ingestedError).toBeNull();
    expect(new Set((ingested ?? []).map((row) => row.property_key))).toEqual(new Set(PROPERTIES));
    expect((ingested ?? []).every((row) => row.feature_id === featureId && row.source_id === SOURCE && Number.isFinite(Number(row.value)) && row.valid_fraction === null)).toBe(true);

    const noDataWindow = { ...knownWindow, fromDate: "2024-07-15", toDate: "2024-07-16", maxCloudCoverage: 0 };
    const { count: beforeNoData } = await client.from("observation").select("id", { count: "exact", head: true }).eq("source_id", SOURCE).gte("phenomenon_time", "2024-07-15T00:00:00Z").lt("phenomenon_time", "2024-07-17T00:00:00Z");
    const noData = await runIngestion(noDataWindow, provider, persistence);
    const { count: afterNoData } = await client.from("observation").select("id", { count: "exact", head: true }).eq("source_id", SOURCE).gte("phenomenon_time", "2024-07-15T00:00:00Z").lt("phenomenon_time", "2024-07-17T00:00:00Z");
    expect(noData.status).toBe("no_data");
    expect(afterNoData).toBe(beforeNoData);

    const { error: targetError } = await client.from("observation").insert({ id: FS5_OBSERVATION_ID, property_key: "ndci", feature_id: featureId, source_id: SOURCE, phenomenon_time: FS5_TARGET_AT, value: 0.5 });
    expect(targetError).toBeNull();
    const alertStore = new Fs5AlertStore(client);
    const firstAlert = await runAlertEvaluation({ store: alertStore, config: buildV1Config(), propertyKeys: { turbidity: "ndti", chlorophyll: "ndci", water_extent: "ndwi" } }, { regionKey: REGION, sourceKey: SOURCE, evaluatedAt: FS5_EVALUATED_AT, observationIds: { chlorophyll: FS5_OBSERVATION_ID } });
    expect(firstAlert.status).toBe("success");
    expect(firstAlert.alertsCreated).toBe(1);
    expect(firstAlert.alerts).toHaveLength(1);
    expect(firstAlert.alerts[0]).toMatchObject({ indicator: "chlorophyll", observationId: FS5_OBSERVATION_ID });
    const chlorophyllEvaluation = firstAlert.indicatorEvaluations.find((evaluation) => evaluation.indicator === "chlorophyll");
    expect(chlorophyllEvaluation?.evaluated).toBe(true);
    if (chlorophyllEvaluation?.evaluated !== true) {
      throw new Error("FS-5 chlorophyll fixture was not evaluated");
    }
    expect(chlorophyllEvaluation.currentValue).toBe(0.5);
    // Postgres may serialize the same UTC instant without milliseconds or with
    // an explicit +00:00 offset; compare instants, not equivalent ISO spellings.
    expect(Date.parse(chlorophyllEvaluation.observedAt)).toBe(Date.parse(FS5_TARGET_AT));
    const repeatAlert = await runAlertEvaluation({ store: alertStore, config: buildV1Config(), propertyKeys: { turbidity: "ndti", chlorophyll: "ndci", water_extent: "ndwi" } }, { regionKey: REGION, sourceKey: SOURCE, evaluatedAt: FS5_EVALUATED_AT, observationIds: { chlorophyll: FS5_OBSERVATION_ID } });
    expect(repeatAlert.alertsCreated).toBe(0);
    expect(repeatAlert.alertsAlreadyPresent).toBe(1);

    const dashboard = await loadDashboard(new Fs5DashboardStore(client), parseDashboardRequest(new URL("https://local.test/functions/v1/dashboard-api?region=vembanad&source=sentinel-2-l2a&historyDays=90&alertLimit=50"), FS5_EVALUATED_AT));
    const wholeArea = dashboard.features.find((feature) => feature.id === featureId);
    expect(wholeArea?.indicators.map((indicator) => indicator.key)).toEqual(PROPERTIES);
    expect(wholeArea?.availability).toBe("available");
    expect(dashboard.availability).toBe("available");
    expect(dashboard.pipeline).toMatchObject({ status: "unknown", unavailableReason: null, reasonSource: "not_persisted" });
    // BE-6 defines this pipeline timestamp as the global maximum across
    // indicators; newer legitimate observations may therefore exceed FS-5.
    expect(Date.parse(dashboard.pipeline.latestObservationAt ?? "")).toBeGreaterThanOrEqual(Date.parse(FS5_TARGET_AT));
    const chlorophyllIndicator = wholeArea?.indicators.find((indicator) => indicator.key === "ndci");
    // The fixture is deliberately not required to remain the latest NDCI row:
    // later scheduled ingestion may legitimately add newer observations.
    expect(dashboardHistoryContainsFixture(chlorophyllIndicator?.history ?? [], {
      value: 0.5,
      observedAt: FS5_TARGET_AT,
      sourceId: SOURCE,
    })).toBe(true);
    expect(wholeArea?.indicators.every((indicator) => indicator.history.every((sample) => Number.isFinite(sample.value)))).toBe(true);
    expect(dashboard.alerts.some((alert) => alert.observationId === FS5_OBSERVATION_ID && alert.indicator === "chlorophyll")).toBe(true);
    console.info("[FS-5 evidence]", { be4: { recordsProcessed: first.recordsProcessed, rerunAttempts, rerunInserted, noData: noData.status }, be5: { alertsCreated: firstAlert.alertsCreated, alertsAlreadyPresent: repeatAlert.alertsAlreadyPresent }, be6: { indicators: wholeArea?.indicators.map((indicator) => indicator.key), availability: dashboard.availability, historyCounts: wholeArea?.indicators.map((indicator) => indicator.history.length), alertCount: dashboard.alerts.filter((alert) => alert.observationId === FS5_OBSERVATION_ID).length } });
  }, 180_000);

  /**
   * BE-10 budget leg.
   *
   * Uses a mock provider so it isolates the budget/persistence/freshness
   * behaviour without spending Copernicus credits or writing observations: an
   * exhausted synthetic period skips the provider and writes no row, the gap is
   * exposed through BE-6, and a new period resumes ingestion (reporting no_data
   * for the empty mock response).
   */
  it.skipIf(!BUDGET_ENABLED)("skips ingestion when the budget is exhausted and resumes next period", async () => {
    const budgetStore = new LiveBudgetStore(client);
    const persistenceAdapter = new SupabasePersistenceAdapter({
      store: new Fs5PersistenceStore(client),
      observedPropertyKeys: { ndti: "ndti", ndci: "ndci", ndwi: "ndwi" },
    });

    const budgetDay = new Date("2030-02-10T02:30:00.000Z");
    const recoveryDay = new Date("2030-02-11T02:30:00.000Z");
    const periods = ["2030-02-10", "2030-02-11"];

    const policy = await budgetStore.resolveActivePolicy({ now: budgetDay });
    if (policy === null) throw new Error("FS-5 budget leg found no active budget policy");
    await budgetStore.reserve({ requestId: `fs5-live-budget-${Date.now()}`, units: policy.limitValue, now: budgetDay });

    let providerCalls = 0;
    const mockProvider: IngestionProvider = {
      async fetchStatistics() {
        providerCalls += 1;
        return { response: { data: [] } };
      },
    };

    const { count: before } = await client.from("observation").select("id", { count: "exact", head: true }).eq("source_id", SOURCE);
    const window = {
      regionKey: REGION,
      sourceKey: SOURCE,
      bbox: VEMBANAD_BBOX,
      fromDate: "2030-02-10",
      toDate: "2030-02-10",
      aggregationInterval: "P1D" as const,
      maxCloudCoverage: 30,
    };

    const exhausted = await runIngestion(window, mockProvider, persistenceAdapter, createBudgetGuard(budgetStore, { now: () => budgetDay }));
    expect(exhausted.status).toBe("credit_exhausted");
    expect(providerCalls).toBe(0);

    const { count: after } = await client.from("observation").select("id", { count: "exact", head: true }).eq("source_id", SOURCE);
    expect(after).toBe(before);

    if (exhausted.status === "credit_exhausted") {
      const gaps = await persistCreditExhaustionGaps(
        budgetStore,
        { async latestObservedAt() { return null; } },
        {
          policyId: policy.id,
          accountingPeriod: "2030-02-10",
          regionKey: REGION,
          sourceKey: SOURCE,
          indicators: exhausted.affectedIndicators,
          budgetSnapshot: { ...exhausted.budgetSnapshot },
          detectedAt: budgetDay.toISOString(),
        },
      );
      expect(gaps).toHaveLength(3);
    }

    const dashboard = await loadDashboard(
      createLiveDashboardStore(client),
      parseDashboardRequest(new URL("https://local.test/functions/v1/dashboard-api?region=vembanad&source=sentinel-2-l2a"), budgetDay.toISOString()),
      createLiveCreditStatusReader(client),
    );
    expect(dashboard.pipeline.creditExhausted).toBe(true);

    const recovered = await runIngestion(
      { ...window, fromDate: "2030-02-11", toDate: "2030-02-11" },
      mockProvider,
      persistenceAdapter,
      createBudgetGuard(budgetStore, { now: () => recoveryDay }),
    );
    expect(providerCalls).toBe(1);
    expect(recovered.status).toBe("no_data");

    const removed = await cleanupBudgetPeriods(client, periods);
    expect(removed.reservations).toBeGreaterThan(0);
    console.info("[FS-5 budget evidence]", { exhausted: providerCalls === 1 ? "reached-provider-once-on-recovery" : "provider-skipped", gaps: 3, recovered: recovered.status, cleaned: removed });
  }, 120_000);
});
