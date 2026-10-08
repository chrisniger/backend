/**
 * BE-6 dashboard assembly and request validation.
 *
 * All values are sourced from persisted rows. A missing or malformed numeric
 * value cannot become a dashboard reading; it remains unavailable instead.
 */

import {
  aggregateAvailability,
  isPhase1PropertyKey,
  PHASE1_PROPERTIES,
  propertyDetails,
  type AlertDto,
  type CreditStatus,
  type CreditStatusReader,
  type DashboardRequest,
  type DashboardResponse,
  type ObservationDto,
  type Phase1PropertyKey,
} from "./domain.ts";
import type { AlertRow, DashboardStore, ObservationRow } from "./dashboard-store.ts";

export const DEFAULT_HISTORY_DAYS = 90;
export const MAX_HISTORY_DAYS = 366;
export const DEFAULT_ALERT_LIMIT = 50;
export const MAX_ALERT_LIMIT = 100;
const HISTORY_PER_INDICATOR_LIMIT = 100;

export class DashboardRequestError extends Error {}
export class DashboardDataError extends Error {}
export class DashboardNotFoundError extends Error {}

function parsePositiveInteger(value: string | null, fallback: number, maximum: number, name: string): number {
  if (value === null || value === "") return fallback;
  if (!/^\d+$/.test(value)) throw new DashboardRequestError(`${name} must be a whole number`);
  const parsed = Number(value);
  if (parsed < 1 || parsed > maximum) {
    throw new DashboardRequestError(`${name} must be between 1 and ${maximum}`);
  }
  return parsed;
}

/** Parses query input; region is required so the API never silently switches scope. */
export function parseDashboardRequest(url: URL, now = new Date().toISOString()): DashboardRequest {
  const regionId = url.searchParams.get("region")?.trim();
  if (!regionId) throw new DashboardRequestError("region is required");
  const sourceId = url.searchParams.get("source")?.trim() || undefined;
  return {
    regionId,
    sourceId,
    historyDays: parsePositiveInteger(url.searchParams.get("historyDays"), DEFAULT_HISTORY_DAYS, MAX_HISTORY_DAYS, "historyDays"),
    alertLimit: parsePositiveInteger(url.searchParams.get("alertLimit"), DEFAULT_ALERT_LIMIT, MAX_ALERT_LIMIT, "alertLimit"),
    now,
  };
}

function numberOrNull(value: number | string | null): number | null {
  if (value === null) return null;
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function observationDto(row: ObservationRow): ObservationDto | null {
  const value = numberOrNull(row.value);
  if (value === null || !Number.isFinite(Date.parse(row.phenomenon_time))) return null;
  return {
    value,
    observedAt: row.phenomenon_time,
    sceneDate: row.scene_date,
    sourceId: row.source_id,
    sampleCount: row.sample_count,
    validFraction: numberOrNull(row.valid_fraction),
    stdDev: numberOrNull(row.std_dev),
  };
}

function newestByFeatureAndProperty(rows: readonly ObservationRow[]): Map<string, ObservationDto> {
  const latest = new Map<string, ObservationDto>();
  for (const row of rows) {
    if (!isPhase1PropertyKey(row.property_key)) continue;
    const observation = observationDto(row);
    if (!observation) continue;
    const key = `${row.feature_id}|${row.property_key}`;
    const existing = latest.get(key);
    if (!existing || Date.parse(observation.observedAt) > Date.parse(existing.observedAt)) latest.set(key, observation);
  }
  return latest;
}

function historyByFeatureAndProperty(rows: readonly ObservationRow[]): Map<string, ObservationDto[]> {
  const history = new Map<string, ObservationDto[]>();
  for (const row of rows) {
    if (!isPhase1PropertyKey(row.property_key)) continue;
    const observation = observationDto(row);
    if (!observation) continue;
    const key = `${row.feature_id}|${row.property_key}`;
    const entries = history.get(key) ?? [];
    entries.push(observation);
    history.set(key, entries);
  }
  for (const entries of history.values()) entries.sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
  return history;
}

function alertDto(row: AlertRow): AlertDto | null {
  if (
    (row.indicator !== "turbidity" && row.indicator !== "chlorophyll" && row.indicator !== "water_extent") ||
    (row.severity !== "low" && row.severity !== "moderate" && row.severity !== "high")
  ) return null;
  const currentValue = numberOrNull(row.current_value);
  const baselineValue = numberOrNull(row.baseline_value);
  const deviationScore = numberOrNull(row.deviation_score);
  if (currentValue === null || baselineValue === null || deviationScore === null) return null;
  return {
    id: row.id,
    ruleId: row.rule_id,
    featureId: row.feature_id,
    indicator: row.indicator,
    severity: row.severity,
    observationId: row.observation_id,
    observedAt: row.observed_at,
    createdAt: row.created_at,
    currentValue,
    baselineValue,
    deviationScore,
    message: row.message,
    sourceId: row.source_id,
  };
}

function requireData<T>(result: { data: T | null; error: { message: string } | null }, operation: string): T {
  if (result.error) throw new DashboardDataError(`${operation} failed: ${result.error.message}`);
  if (result.data === null) throw new DashboardDataError(`${operation} returned no data`);
  return result.data;
}

function optionalData<T>(result: { data: T | null; error: { message: string } | null }, operation: string): T | null {
  if (result.error) throw new DashboardDataError(`${operation} failed: ${result.error.message}`);
  return result.data;
}

/**
 * Assembles one stable, read-only dashboard response from current persisted
 * contracts.
 *
 * When a credit-status reader is supplied (the production path), the response
 * reports which indicators are missing because the Copernicus budget is
 * exhausted. A reader failure degrades to no credit status rather than failing
 * the whole dashboard.
 */
export async function loadDashboard(
  store: DashboardStore,
  request: DashboardRequest,
  creditStatus?: CreditStatusReader,
): Promise<DashboardResponse> {
  const regionResult = await store.findRegion(request.regionId);
  if (regionResult.error) throw new DashboardDataError(`region lookup failed: ${regionResult.error.message}`);
  if (!regionResult.data) throw new DashboardNotFoundError(`region '${request.regionId}' was not found`);
  const region = regionResult.data;
  if (request.sourceId) {
    const sourceResult = await store.findSource(request.sourceId);
    if (sourceResult.error) throw new DashboardDataError(`source lookup failed: ${sourceResult.error.message}`);
    if (!sourceResult.data) throw new DashboardNotFoundError(`source '${request.sourceId}' was not found`);
  }
  const features = requireData(await store.findFeatures(request.regionId), "feature lookup");
  const properties = requireData(await store.findObservedProperties(PHASE1_PROPERTIES), "observed-property lookup");
  const activeKeys = new Set(properties.filter((property) => property.active).map((property) => property.key));
  const featureIds = features.map((feature) => feature.id);
  const empty = featureIds.length === 0;
  const latestQueries = features.flatMap((feature) =>
    PHASE1_PROPERTIES.map(async (propertyKey) => {
      const result = await store.findLatestObservation({ featureId: feature.id, propertyKey, sourceId: request.sourceId });
      return optionalData(result, "latest-observation lookup");
    })
  );
  const latestRows = empty
    ? []
    : (await Promise.all(latestQueries)).filter((row): row is ObservationRow => row !== null);
  const from = new Date(Date.parse(request.now) - request.historyDays * 24 * 60 * 60 * 1000).toISOString();
  const historyRows = empty ? [] : requireData(await store.findObservationHistory({ featureIds, propertyKeys: PHASE1_PROPERTIES, sourceId: request.sourceId, from, to: request.now, limit: Math.min(HISTORY_PER_INDICATOR_LIMIT * featureIds.length * PHASE1_PROPERTIES.length, 1000) }), "observation-history lookup");
  const alerts = empty ? [] : requireData(await store.findRecentAlerts({ featureIds, sourceId: request.sourceId, limit: request.alertLimit }), "alert lookup");
  const latest = newestByFeatureAndProperty(latestRows);
  const histories = historyByFeatureAndProperty(historyRows);

  let credit: CreditStatus | null = null;
  if (creditStatus) {
    try {
      credit = await creditStatus.currentStatus(request.now);
    } catch {
      credit = null;
    }
  }
  const exhaustedIndicators = new Set<Phase1PropertyKey>(credit?.exhaustedIndicators ?? []);

  const responseFeatures = features.map((feature) => {
    const indicators = PHASE1_PROPERTIES.map((key) => {
      const rowKey = `${feature.id}|${key}`;
      const current = activeKeys.has(key) ? latest.get(rowKey) ?? null : null;
      return {
        ...propertyDetails(key),
        availability: {
          status: current ? "available" as const : "unavailable" as const,
          unavailableReason: exhaustedIndicators.has(key) ? "credit_exhausted" as const : null,
        },
        latest: current,
        history: histories.get(rowKey) ?? [],
      };
    });
    return { id: feature.id, kind: feature.kind, availability: aggregateAvailability(indicators.map((indicator) => indicator.availability.status)), indicators };
  });
  const availability = aggregateAvailability(responseFeatures.flatMap((feature) => feature.indicators.map((indicator) => indicator.availability.status)));
  const latestObservationAt = [...latest.values()].reduce<string | null>((newest, observation) => !newest || Date.parse(observation.observedAt) > Date.parse(newest) ? observation.observedAt : newest, null);

  return {
    version: "v1",
    generatedAt: request.now,
    region: { id: region.id },
    source: request.sourceId ? { id: request.sourceId } : null,
    availability,
    pipeline: {
      status: "unknown",
      latestObservationAt,
      unavailableReason: null,
      reasonSource: "not_persisted",
      creditExhausted: exhaustedIndicators.size > 0,
      budget:
        credit === null
          ? null
          : {
              policyId: credit.policyId,
              accountingPeriod: credit.accountingPeriod,
              limitValue: credit.limitValue,
              committedUnits: credit.committedUnits,
              usagePercent: credit.usagePercent,
            },
    },
    features: responseFeatures,
    alerts: alerts.map(alertDto).filter((alert): alert is AlertDto => alert !== null),
  };
}
