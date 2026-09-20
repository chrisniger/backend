/**
 * Server-side PostgREST reads for BE-6.
 *
 * The service-role client exists only in this Edge Function graph. All queries
 * are read-only and target confirmed BE-2/BE-5 tables; `baseline_cache` is
 * intentionally never mentioned or queried.
 */

import { createClient } from "npm:@supabase/supabase-js@2";
import type {
  AlertRow,
  DashboardStore,
  DashboardStoreError,
  DashboardStoreResult,
  FeatureRow,
  ObservationRow,
  ObservedPropertyRow,
  RegionRow,
  SourceRow,
} from "./dashboard-store.ts";

interface PostgrestError { message?: string; code?: string }
const OBSERVATION_COLUMNS = "id,property_key,feature_id,source_id,phenomenon_time,value,std_dev,sample_count,valid_fraction,scene:scene_id(scene_date)";
const ALERT_COLUMNS = "id,observation_id,rule_id,feature_id,indicator,severity,current_value,baseline_value,deviation_score,observed_at,message,created_at,observation!inner(source_id)";

function errorOf(error: PostgrestError | null): DashboardStoreError | null {
  return error ? { message: error.message ?? "Supabase request failed", code: error.code } : null;
}

function observations(data: unknown): ObservationRow[] {
  if (!Array.isArray(data)) return [];
  return data.map((row) => {
    const value = row as Record<string, unknown>;
    const scene = value.scene as Record<string, unknown> | null;
    return {
      id: String(value.id), property_key: String(value.property_key), feature_id: String(value.feature_id), source_id: String(value.source_id), phenomenon_time: String(value.phenomenon_time), value: value.value as number | string,
      std_dev: value.std_dev as number | string | null, sample_count: value.sample_count as number | null,
      valid_fraction: value.valid_fraction as number | string | null, scene_date: scene?.scene_date ? String(scene.scene_date) : null,
    };
  });
}

function alerts(data: unknown): AlertRow[] {
  if (!Array.isArray(data)) return [];
  return data.map((row) => {
    const value = row as Record<string, unknown>;
    const observation = value.observation as Record<string, unknown> | null;
    return {
      id: String(value.id), observation_id: String(value.observation_id), rule_id: String(value.rule_id), feature_id: String(value.feature_id), indicator: String(value.indicator), severity: String(value.severity),
      current_value: value.current_value as number | string, baseline_value: value.baseline_value as number | string, deviation_score: value.deviation_score as number | string,
      observed_at: String(value.observed_at), message: String(value.message), created_at: String(value.created_at), source_id: observation?.source_id ? String(observation.source_id) : null,
    };
  });
}

export function createSupabaseDashboardStore(url: string, serviceRoleKey: string): DashboardStore {
  const client = createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  return {
    async findRegion(regionId): Promise<DashboardStoreResult<RegionRow>> {
      const { data, error } = await client.from("region").select("id").eq("id", regionId).maybeSingle();
      return { data: data?.id ? { id: String(data.id) } : null, error: errorOf(error) };
    },
    async findSource(sourceId): Promise<DashboardStoreResult<SourceRow>> {
      const { data, error } = await client.from("source").select("id").eq("id", sourceId).maybeSingle();
      return { data: data?.id ? { id: String(data.id) } : null, error: errorOf(error) };
    },
    async findFeatures(regionId): Promise<DashboardStoreResult<FeatureRow[]>> {
      const { data, error } = await client.from("feature_of_interest").select("id,region_id,kind").eq("region_id", regionId).order("kind");
      return { data: Array.isArray(data) ? data.map((row) => ({ id: String(row.id), region_id: String(row.region_id), kind: String(row.kind) })) : [], error: errorOf(error) };
    },
    async findObservedProperties(keys) {
      const { data, error } = await client.from("observed_property").select("key,active").in("key", [...keys]);
      return { data: Array.isArray(data) ? data.map((row) => ({ key: String(row.key), active: row.active === true })) : [], error: errorOf(error) };
    },
    async findLatestObservation(query) {
      let request = client.from("observation").select(OBSERVATION_COLUMNS).eq("feature_id", query.featureId).eq("property_key", query.propertyKey).order("phenomenon_time", { ascending: false }).limit(1);
      if (query.sourceId) request = request.eq("source_id", query.sourceId);
      const { data, error } = await request;
      return { data: observations(data)[0] ?? null, error: errorOf(error) };
    },
    async findObservationHistory(query) {
      let request = client.from("observation").select(OBSERVATION_COLUMNS).in("feature_id", [...query.featureIds]).in("property_key", [...query.propertyKeys]).gte("phenomenon_time", query.from).lte("phenomenon_time", query.to).order("phenomenon_time", { ascending: true }).limit(query.limit);
      if (query.sourceId) request = request.eq("source_id", query.sourceId);
      const { data, error } = await request;
      return { data: observations(data), error: errorOf(error) };
    },
    async findRecentAlerts(query) {
      let request = client.from("alert").select(ALERT_COLUMNS).in("feature_id", [...query.featureIds]).order("observed_at", { ascending: false }).limit(query.limit);
      if (query.sourceId) request = request.eq("observation.source_id", query.sourceId);
      const { data, error } = await request;
      return { data: alerts(data), error: errorOf(error) };
    },
  };
}
