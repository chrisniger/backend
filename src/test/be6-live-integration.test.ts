/**
 * BE-6 read-only dev/test integration validation.
 *
 * Opt in with BE6_LIVE_VALIDATE=1 and local server-side credentials. This
 * suite never inserts, updates, deletes, deploys, or accesses production.
 */

import { beforeAll, describe, expect, it } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { DashboardNotFoundError, loadDashboard, parseDashboardRequest } from "../../supabase/functions/dashboard-api/dashboard-service";
import type { AlertRow, DashboardStore, DashboardStoreResult, FeatureRow, ObservationRow } from "../../supabase/functions/dashboard-api/dashboard-store";
import type { Phase1PropertyKey } from "../../supabase/functions/dashboard-api/domain";
import { canRunLiveDevTestWrites } from "../../supabase/functions/_shared/security";

const url = process.env.BE6_LIVE_SUPABASE_URL ?? process.env.SUPABASE_URL;
const key = process.env.BE6_LIVE_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY;
const LIVE_READY = process.env.BE6_LIVE_VALIDATE === "1" && Boolean(url && key) &&
  canRunLiveDevTestWrites(process.env, url);
const OBSERVATION_COLUMNS = "id,property_key,feature_id,source_id,phenomenon_time,value,std_dev,sample_count,valid_fraction,scene:scene_id(scene_date)";
const ALERT_COLUMNS = "id,observation_id,rule_id,feature_id,indicator,severity,current_value,baseline_value,deviation_score,observed_at,message,created_at,observation!inner(source_id)";

function result<T>(data: T | null, error: { message: string; code?: string } | null): DashboardStoreResult<T> {
  return { data, error: error ? { message: error.message, code: error.code } : null };
}

function observationRows(data: unknown): ObservationRow[] {
  return Array.isArray(data) ? data.map((item) => {
    const row = item as Record<string, unknown>;
    const scene = row.scene as Record<string, unknown> | null;
    return { id: String(row.id), property_key: String(row.property_key), feature_id: String(row.feature_id), source_id: String(row.source_id), phenomenon_time: String(row.phenomenon_time), value: row.value as number | string, std_dev: row.std_dev as number | string | null, sample_count: row.sample_count as number | null, valid_fraction: row.valid_fraction as number | string | null, scene_date: scene?.scene_date ? String(scene.scene_date) : null };
  }) : [];
}

class LiveDashboardStore implements DashboardStore {
  constructor(private readonly client: SupabaseClient) {}
  async findRegion(regionId: string) { const { data, error } = await this.client.from("region").select("id").eq("id", regionId).maybeSingle(); return result(data?.id ? { id: String(data.id) } : null, error); }
  async findSource(sourceId: string) { const { data, error } = await this.client.from("source").select("id").eq("id", sourceId).maybeSingle(); return result(data?.id ? { id: String(data.id) } : null, error); }
  async findFeatures(regionId: string) { const { data, error } = await this.client.from("feature_of_interest").select("id,region_id,kind").eq("region_id", regionId); return result(Array.isArray(data) ? data.map((row) => ({ id: String(row.id), region_id: String(row.region_id), kind: String(row.kind) } satisfies FeatureRow)) : [], error); }
  async findObservedProperties(keys: readonly Phase1PropertyKey[]) { const { data, error } = await this.client.from("observed_property").select("key,active").in("key", [...keys]); return result(Array.isArray(data) ? data.map((row) => ({ key: String(row.key), active: row.active === true })) : [], error); }
  async findLatestObservation(query: { featureId: string; propertyKey: Phase1PropertyKey; sourceId?: string }) { let request = this.client.from("observation").select(OBSERVATION_COLUMNS).eq("feature_id", query.featureId).eq("property_key", query.propertyKey).order("phenomenon_time", { ascending: false }).limit(1); if (query.sourceId) request = request.eq("source_id", query.sourceId); const { data, error } = await request; return result(observationRows(data)[0] ?? null, error); }
  async findObservationHistory(query: { featureIds: readonly string[]; propertyKeys: readonly Phase1PropertyKey[]; sourceId?: string; from: string; to: string; limit: number }) { let request = this.client.from("observation").select(OBSERVATION_COLUMNS).in("feature_id", [...query.featureIds]).in("property_key", [...query.propertyKeys]).gte("phenomenon_time", query.from).lte("phenomenon_time", query.to).order("phenomenon_time", { ascending: true }).limit(query.limit); if (query.sourceId) request = request.eq("source_id", query.sourceId); const { data, error } = await request; return result(observationRows(data), error); }
  async findRecentAlerts(query: { featureIds: readonly string[]; sourceId?: string; limit: number }) { let request = this.client.from("alert").select(ALERT_COLUMNS).in("feature_id", [...query.featureIds]).order("observed_at", { ascending: false }).limit(query.limit); if (query.sourceId) request = request.eq("observation.source_id", query.sourceId); const { data, error } = await request; const rows: AlertRow[] = Array.isArray(data) ? data.map((item) => { const row = item as Record<string, unknown>; const observation = row.observation as Record<string, unknown> | null; return { id: String(row.id), observation_id: String(row.observation_id), rule_id: String(row.rule_id), feature_id: String(row.feature_id), indicator: String(row.indicator), severity: String(row.severity), current_value: row.current_value as number | string, baseline_value: row.baseline_value as number | string, deviation_score: row.deviation_score as number | string, observed_at: String(row.observed_at), message: String(row.message), created_at: String(row.created_at), source_id: observation?.source_id ? String(observation.source_id) : null }; }) : []; return result(rows, error); }
}

describe.skipIf(!LIVE_READY)("BE-6 live integration (explicit dev/test target only)", () => {
  let store: LiveDashboardStore;
  beforeAll(() => {
    if (!canRunLiveDevTestWrites(process.env, url)) throw new Error("BE-6 live suite requires the explicit dev/test write guard");
    store = new LiveDashboardStore(createClient(url, key ?? "", { auth: { persistSession: false, autoRefreshToken: false } }));
  });

  it("returns the real source-filtered Vembanad dashboard response without fabrication", async () => {
    const response = await loadDashboard(store, parseDashboardRequest(new URL("https://local.test/functions/v1/dashboard-api?region=vembanad&source=sentinel-2-l2a&historyDays=90&alertLimit=50")));
    const wholeArea = response.features.find((feature) => feature.kind === "whole_area");
    expect(wholeArea).toBeDefined();
    expect(wholeArea?.indicators.map((indicator) => indicator.key)).toEqual(["ndti", "ndci", "ndwi"]);
    expect(wholeArea?.indicators.every((indicator) => indicator.latest?.sourceId === "sentinel-2-l2a")).toBe(true);
    expect(response.pipeline.status).toBe("unknown");
    expect(response.pipeline.unavailableReason).toBeNull();
    expect(response.pipeline.reasonSource).toBe("not_persisted");
    expect(response.pipeline.latestObservationAt).not.toBeNull();
    expect(response.alerts.some((alert) => alert.indicator === "chlorophyll" && alert.severity === "moderate")).toBe(true);
    expect(response.alerts.every((alert) => !("status" in alert))).toBe(true);
    expect(wholeArea?.indicators.every((indicator) => indicator.latest === null || Number.isFinite(indicator.latest.value))).toBe(true);
    console.info("[BE-6 live response summary]", { indicators: wholeArea?.indicators.map((indicator) => ({ key: indicator.key, latestObservationAt: indicator.latest?.observedAt ?? null, historyCount: indicator.history.length })), alerts: response.alerts.map((alert) => ({ indicator: alert.indicator, severity: alert.severity, observedAt: alert.observedAt })), availability: response.availability, featureAvailability: wholeArea?.availability, latestObservationAt: response.pipeline.latestObservationAt });
  });

  it("rejects invalid region, source, historyDays, and alertLimit cleanly", async () => {
    await expect(loadDashboard(store, parseDashboardRequest(new URL("https://local.test?region=not-vembanad")))).rejects.toThrow(DashboardNotFoundError);
    await expect(loadDashboard(store, parseDashboardRequest(new URL("https://local.test?region=vembanad&source=not-a-source")))).rejects.toThrow(DashboardNotFoundError);
    expect(() => parseDashboardRequest(new URL("https://local.test?region=vembanad&historyDays=0"))).toThrow("historyDays must be between 1 and 366");
    expect(() => parseDashboardRequest(new URL("https://local.test?region=vembanad&alertLimit=invalid"))).toThrow("alertLimit must be a whole number");
  });
});
