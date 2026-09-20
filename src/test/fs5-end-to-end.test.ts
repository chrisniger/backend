/**
 * FS-5 backend-chain E2E — opt-in, dev/test only.
 *
 * It proves the backend path using an explicitly approved dev/test project:
 * Copernicus -> BE-4 -> persisted observations -> BE-5 -> BE-6 DTO.
 * The test creates one deterministic disposable current observation for the
 * alert leg and removes only rows recorded as created by this execution.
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
import { canRunLiveDevTestWrites } from "../../supabase/functions/_shared/security";

const REGION = "vembanad";
const SOURCE = "sentinel-2-l2a";
const PROPERTIES = ["ndti", "ndci", "ndwi"] as const;
const FS5_OBSERVATION_ID = "00000000-0000-4000-8000-00000000f501";
const FS5_TARGET_AT = "2026-01-31T12:00:00.000Z";
const FS5_EVALUATED_AT = "2026-01-31T23:59:59.000Z";
const url = process.env.FS5_LIVE_SUPABASE_URL ?? process.env.SUPABASE_URL;
const serviceRoleKey = process.env.FS5_LIVE_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY;
const copernicusClientId = process.env.COPERNICUS_CLIENT_ID;
const copernicusClientSecret = process.env.COPERNICUS_CLIENT_SECRET;
const LIVE_READY = process.env.FS5_LIVE_E2E === "1" && Boolean(url && serviceRoleKey && copernicusClientId && copernicusClientSecret) &&
  canRunLiveDevTestWrites(process.env, url);
const OBSERVATION_COLUMNS = "id,property_key,feature_id,source_id,phenomenon_time,value,std_dev,sample_count,valid_fraction,scene:scene_id(scene_date)";

function result<T>(data: T | null, error: { message: string; code?: string } | null) {
  return { data, error: error ? { message: error.message, code: error.code } : null };
}

class Fs5PersistenceStore implements PersistenceStore {
  lastInserted = 0;
  lastAttempted = 0;
  readonly createdObservationIds: string[] = [];
  readonly createdSceneIds: string[] = [];
  constructor(private readonly client: SupabaseClient) {}
  async upsertScene(row: SceneInsert) {
    const { data: existing, error: lookupError } = await this.client.from("scene").select("id").eq("region_id", row.region_id).eq("source_id", row.source_id).eq("scene_date", row.scene_date).maybeSingle();
    if (lookupError) return result<{ id: string }>(null, lookupError);
    const { data, error } = await this.client.from("scene").upsert(row, { onConflict: "region_id,source_id,scene_date" }).select("id").single();
    if (!existing?.id && data?.id) this.createdSceneIds.push(String(data.id));
    return result(data?.id ? { id: String(data.id) } : null, error);
  }
  async findWholeAreaFeatureId(regionId: string) { const { data, error } = await this.client.from("feature_of_interest").select("id").eq("region_id", regionId).eq("kind", "whole_area").maybeSingle(); return result(data?.id ? { id: String(data.id) } : null, error); }
  async insertObservationsIgnoringDuplicates(rows: readonly ObservationInsert[]) { this.lastAttempted = rows.length; const { data, error } = await this.client.from("observation").upsert([...rows], { onConflict: "property_key,feature_id,source_id,phenomenon_time", ignoreDuplicates: true }).select("id"); this.lastInserted = Array.isArray(data) ? data.length : 0; const ids = Array.isArray(data) ? data.map((row) => ({ id: String(row.id) })) : []; this.createdObservationIds.push(...ids.map((row) => row.id)); return result(ids, error); }
}

class Fs5AlertStore implements AlertStore {
  readonly createdAlertIds: string[] = [];
  readonly createdRuleIds: string[] = [];
  constructor(private readonly client: SupabaseClient) {}
  async findWholeAreaFeatureId(regionId: string): Promise<AlertStoreResult<{ id: string }>> { const { data, error } = await this.client.from("feature_of_interest").select("id").eq("region_id", regionId).eq("kind", "whole_area").maybeSingle(); return result(data?.id ? { id: String(data.id) } : null, error); }
  async findObservationById(id: string): Promise<AlertStoreResult<AlertObservationRow>> { const { data, error } = await this.client.from("observation").select("id,property_key,feature_id,source_id,phenomenon_time,value").eq("id", id).maybeSingle(); return result((data as AlertObservationRow | null) ?? null, error); }
  async findLatestObservation(query: { propertyKey: string; featureId: string; sourceKey: string; atOrBefore: string }): Promise<AlertStoreResult<AlertObservationRow>> { const { data, error } = await this.client.from("observation").select("id,property_key,feature_id,source_id,phenomenon_time,value").eq("property_key", query.propertyKey).eq("feature_id", query.featureId).eq("source_id", query.sourceKey).lte("phenomenon_time", query.atOrBefore).order("phenomenon_time", { ascending: false }).limit(1).maybeSingle(); return result((data as AlertObservationRow | null) ?? null, error); }
  async findObservationHistory(query: { propertyKey: string; featureId: string; from: string; to: string; sourceKey?: string }): Promise<AlertStoreResult<AlertObservationRow[]>> { let request = this.client.from("observation").select("id,property_key,feature_id,source_id,phenomenon_time,value").eq("property_key", query.propertyKey).eq("feature_id", query.featureId).gte("phenomenon_time", query.from).lte("phenomenon_time", query.to).order("phenomenon_time", { ascending: true }); if (query.sourceKey) request = request.eq("source_id", query.sourceKey); const { data, error } = await request; return result((data as AlertObservationRow[] | null) ?? null, error); }
  async upsertAlertRules(rows: readonly AlertRuleInsert[]): Promise<AlertStoreResult<unknown>> { const { data: existing, error: lookupError } = await this.client.from("alert_rule").select("id").in("id", rows.map((row) => row.id)); if (lookupError) return result(null, lookupError); const existingIds = new Set((existing ?? []).map((row) => String(row.id))); const { error } = await this.client.from("alert_rule").upsert([...rows], { onConflict: "id" }); if (!error) this.createdRuleIds.push(...rows.filter((row) => !existingIds.has(row.id)).map((row) => row.id)); return result(null, error); }
  async insertAlertsIgnoringDuplicates(rows: readonly AlertInsert[]): Promise<AlertStoreResult<Array<{ id: string }>>> { const { data, error } = await this.client.from("alert").upsert([...rows], { onConflict: "observation_id,rule_id", ignoreDuplicates: true }).select("id"); const ids = Array.isArray(data) ? data.map((row) => ({ id: String(row.id) })) : []; this.createdAlertIds.push(...ids.map((row) => row.id)); return result(ids, error); }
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

describe.skipIf(!LIVE_READY)("FS-5 backend E2E chain (explicit dev/test target only)", () => {
  let client: SupabaseClient;
  let featureId: string;
  let cleanupRows = 0;
  let cleanedAlerts = 0;
  let persistenceStore: Fs5PersistenceStore | undefined;
  let alertStore: Fs5AlertStore | undefined;
  let createdSyntheticObservation = false;

  beforeAll(async () => {
    if (!canRunLiveDevTestWrites(process.env, url)) throw new Error("FS-5 requires the explicit dev/test write guard");
    client = createClient(url, serviceRoleKey ?? "", { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: existing, error: existingError } = await client.from("observation").select("id").eq("id", FS5_OBSERVATION_ID).maybeSingle();
    if (existingError) throw new Error(`FS-5 residue check failed: ${existingError.message}`);
    if (existing) throw new Error("FS-5 found prior residue; refusing to delete data not created by this execution");
    const { data, error } = await client.from("feature_of_interest").select("id").eq("region_id", REGION).eq("kind", "whole_area").maybeSingle();
    if (error || !data?.id) throw new Error(`FS-5 whole-area lookup failed: ${error?.message ?? "missing feature"}`);
    featureId = String(data.id);
  });

  afterAll(async () => {
    if (!client) return;
    const createdObservationIds = [
      ...(persistenceStore?.createdObservationIds ?? []),
      ...(createdSyntheticObservation ? [FS5_OBSERVATION_ID] : []),
    ];
    const createdAlertIds = alertStore?.createdAlertIds ?? [];
    if (createdAlertIds.length > 0) {
      const { error } = await client.from("alert").delete().in("id", createdAlertIds);
      if (error) throw new Error(`FS-5 created-alert cleanup failed: ${error.message}`);
    }
    const { count: alertCount, error: alertError } = await client.from("alert").delete({ count: "exact" }).in("observation_id", createdObservationIds);
    if (alertError) throw new Error(`FS-5 alert cleanup failed: ${alertError.message}`);
    const { count: observationCount, error: observationError } = await client.from("observation").delete({ count: "exact" }).in("id", createdObservationIds);
    if (observationError) throw new Error(`FS-5 observation cleanup failed: ${observationError.message}`);
    for (const sceneId of persistenceStore?.createdSceneIds ?? []) {
      const { count, error: countError } = await client.from("observation").select("id", { count: "exact", head: true }).eq("scene_id", sceneId);
      if (countError) throw new Error(`FS-5 scene cleanup check failed: ${countError.message}`);
      if ((count ?? 0) === 0) {
        const { error } = await client.from("scene").delete().eq("id", sceneId);
        if (error) throw new Error(`FS-5 scene cleanup failed: ${error.message}`);
      }
    }
    if ((alertStore?.createdRuleIds.length ?? 0) > 0) {
      const { error } = await client.from("alert_rule").delete().in("id", alertStore?.createdRuleIds ?? []);
      if (error) throw new Error(`FS-5 rule cleanup failed: ${error.message}`);
    }
    const { count: remainingObservations, error: remainingObservationError } = await client.from("observation").select("id", { count: "exact", head: true }).in("id", createdObservationIds);
    if (remainingObservationError || (remainingObservations ?? 0) !== 0) throw new Error("FS-5 left disposable observations behind");
    const createdSceneIds = persistenceStore?.createdSceneIds ?? [];
    if (createdSceneIds.length > 0) {
      const { count: remainingScenes, error: remainingSceneError } = await client.from("scene").select("id", { count: "exact", head: true }).in("id", createdSceneIds);
      if (remainingSceneError || (remainingScenes ?? 0) !== 0) throw new Error("FS-5 left disposable scenes behind");
    }
    cleanedAlerts = alertCount ?? 0;
    cleanupRows = observationCount ?? 0;
    expect(cleanedAlerts).toBeGreaterThanOrEqual(1);
    expect(cleanupRows).toBe(createdObservationIds.length);
    console.info("[FS-5 cleanup]", { observationsRemoved: cleanupRows, alertsRemoved: cleanedAlerts });
  });

  it("runs the bounded BE-4 -> BE-5 -> BE-6 backend chain without fake data", async () => {
    persistenceStore = new Fs5PersistenceStore(client);
    const persistence = new SupabasePersistenceAdapter({ store: persistenceStore, observedPropertyKeys: { ndti: "ndti", ndci: "ndci", ndwi: "ndwi" } });
    const provider = createCopernicusIngestionProvider({ clientId: copernicusClientId ?? "", clientSecret: copernicusClientSecret ?? "" });
    const knownWindow = { regionKey: REGION, sourceKey: SOURCE, bbox: VEMBANAD_BBOX, fromDate: "2024-01-10", toDate: "2024-01-16", aggregationInterval: "P1D" as const, maxCloudCoverage: 30, processingVersion: "fs5-e2e-v1" };
    const first = await runIngestion(knownWindow, provider, persistence);
    const rerun = await runIngestion(knownWindow, provider, persistence);
    expect(["success", "partial"]).toContain(first.status);
    expect(rerun.status).toBe("partial");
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
    createdSyntheticObservation = targetError === null;
    alertStore = new Fs5AlertStore(client);
    const firstAlert = await runAlertEvaluation({ store: alertStore, config: buildV1Config(), propertyKeys: { turbidity: "ndti", chlorophyll: "ndci", water_extent: "ndwi" } }, { regionKey: REGION, sourceKey: SOURCE, evaluatedAt: FS5_EVALUATED_AT });
    expect(firstAlert.status).toBe("success");
    expect(firstAlert.alertsCreated).toBe(1);
    expect(firstAlert.alerts).toHaveLength(1);
    expect(firstAlert.alerts[0]).toMatchObject({ indicator: "chlorophyll", observationId: FS5_OBSERVATION_ID });
    const repeatAlert = await runAlertEvaluation({ store: alertStore, config: buildV1Config(), propertyKeys: { turbidity: "ndti", chlorophyll: "ndci", water_extent: "ndwi" } }, { regionKey: REGION, sourceKey: SOURCE, evaluatedAt: FS5_EVALUATED_AT });
    expect(repeatAlert.alertsCreated).toBe(0);
    expect(repeatAlert.alertsAlreadyPresent).toBe(1);

    const dashboard = await loadDashboard(new Fs5DashboardStore(client), parseDashboardRequest(new URL("https://local.test/functions/v1/dashboard-api?region=vembanad&source=sentinel-2-l2a&historyDays=90&alertLimit=50"), FS5_EVALUATED_AT));
    const wholeArea = dashboard.features.find((feature) => feature.id === featureId);
    expect(wholeArea?.indicators.map((indicator) => indicator.key)).toEqual(PROPERTIES);
    expect(wholeArea?.availability).toBe("available");
    expect(dashboard.availability).toBe("available");
    expect(dashboard.pipeline).toMatchObject({ status: "unknown", unavailableReason: null, reasonSource: "not_persisted" });
    expect(Date.parse(dashboard.pipeline.latestObservationAt ?? "")).toBe(Date.parse(FS5_TARGET_AT));
    const chlorophyll = wholeArea?.indicators.find((indicator) => indicator.key === "ndci")?.latest;
    expect(chlorophyll).toMatchObject({ value: 0.5, sourceId: SOURCE });
    expect(Date.parse(chlorophyll?.observedAt ?? "")).toBe(Date.parse(FS5_TARGET_AT));
    expect(wholeArea?.indicators.every((indicator) => indicator.history.every((sample) => Number.isFinite(sample.value)))).toBe(true);
    expect(dashboard.alerts.some((alert) => alert.observationId === FS5_OBSERVATION_ID && alert.indicator === "chlorophyll")).toBe(true);
    console.info("[FS-5 evidence]", { be4: { recordsProcessed: first.recordsProcessed, rerunAttempts, rerunInserted, noData: noData.status }, be5: { alertsCreated: firstAlert.alertsCreated, alertsAlreadyPresent: repeatAlert.alertsAlreadyPresent }, be6: { indicators: wholeArea?.indicators.map((indicator) => indicator.key), availability: dashboard.availability, historyCounts: wholeArea?.indicators.map((indicator) => indicator.history.length), alertCount: dashboard.alerts.filter((alert) => alert.observationId === FS5_OBSERVATION_ID).length } });
  }, 180_000);
});
