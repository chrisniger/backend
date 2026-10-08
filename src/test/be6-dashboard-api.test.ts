import { describe, expect, it } from "vitest";
import {
  DashboardDataError,
  DashboardNotFoundError,
  DashboardRequestError,
  loadDashboard,
  parseDashboardRequest,
} from "../../supabase/functions/dashboard-api/dashboard-service";
import type {
  AlertRow,
  DashboardStore,
  DashboardStoreError,
  DashboardStoreResult,
  FeatureRow,
  ObservationRow,
} from "../../supabase/functions/dashboard-api/dashboard-store";
import type { CreditStatusReader, Phase1PropertyKey } from "../../supabase/functions/dashboard-api/domain";

const NOW = "2026-01-31T00:00:00.000Z";
const FEATURE_A = "feature-a";
const FEATURE_B = "feature-b";

class FakeDashboardStore implements DashboardStore {
  features: FeatureRow[] = [{ id: FEATURE_A, region_id: "vembanad", kind: "whole_area" }];
  properties = ["ndti", "ndci", "ndwi"].map((key) => ({ key, active: true }));
  latest: ObservationRow[] = [];
  history: ObservationRow[] = [];
  alerts: AlertRow[] = [];
  error: DashboardStoreError | null = null;
  latestQueries: Array<{ sourceId?: string; featureId: string; propertyKey: Phase1PropertyKey }> = [];
  historyQueries: Array<{ sourceId?: string; limit: number }> = [];
  alertQueries: Array<{ sourceId?: string; limit: number }> = [];

  private result<T>(data: T): DashboardStoreResult<T> { return { data: this.error ? null : data, error: this.error }; }
  async findRegion(id: string) { return this.result(id === "vembanad" ? { id } : null); }
  async findSource(id: string) { return this.result(id === "sentinel-2-l2a" ? { id } : null); }
  async findFeatures() { return this.result(this.features); }
  async findObservedProperties() { return this.result(this.properties); }
  async findLatestObservation(query: { sourceId?: string; featureId: string; propertyKey: Phase1PropertyKey }) {
    this.latestQueries.push(query);
    return this.result(this.filterSource(this.latest, query.sourceId).filter((row) => row.feature_id === query.featureId && row.property_key === query.propertyKey)[0] ?? null);
  }
  async findObservationHistory(query: { sourceId?: string; limit: number }) { this.historyQueries.push(query); return this.result(this.filterSource(this.history, query.sourceId).slice(0, query.limit)); }
  async findRecentAlerts(query: { sourceId?: string; limit: number }) { this.alertQueries.push(query); return this.result(this.alerts.filter((alert) => !query.sourceId || alert.source_id === query.sourceId).slice(0, query.limit)); }
  private filterSource(rows: ObservationRow[], sourceId?: string) { return rows.filter((row) => !sourceId || row.source_id === sourceId); }
}

function observation(overrides: Partial<ObservationRow> = {}): ObservationRow {
  return {
    id: "observation-1", property_key: "ndti", feature_id: FEATURE_A, source_id: "sentinel-2-l2a",
    phenomenon_time: "2026-01-12T00:00:00.000Z", value: "0.25", std_dev: null, sample_count: 25500,
    valid_fraction: null, scene_date: "2026-01-12", ...overrides,
  };
}

function request(overrides: Partial<ReturnType<typeof parseDashboardRequest>> = {}) {
  return { regionId: "vembanad", historyDays: 90, alertLimit: 50, now: NOW, ...overrides };
}

describe("BE-6 dashboard API service", () => {
  it("returns healthy readings, provenance, bounded history, and unknown pipeline health", async () => {
    const store = new FakeDashboardStore();
    store.latest = [observation(), observation({ id: "observation-2", property_key: "ndci", value: "0.5" }), observation({ id: "observation-3", property_key: "ndwi", value: "-0.2" })];
    store.history = [observation({ id: "history-1", phenomenon_time: "2025-12-15T00:00:00.000Z" })];

    const result = await loadDashboard(store, request());

    expect(result.availability).toBe("available");
    expect(result.pipeline).toEqual({ status: "unknown", latestObservationAt: "2026-01-12T00:00:00.000Z", unavailableReason: null, reasonSource: "not_persisted", creditExhausted: false, budget: null });
    expect(result.features[0].indicators.map((item) => item.key)).toEqual(["ndti", "ndci", "ndwi"]);
    expect(result.features[0].indicators[2].label).toBe("Water Extent");
    expect(result.features[0].indicators[0].latest).toMatchObject({ value: 0.25, sourceId: "sentinel-2-l2a", validFraction: null });
    expect(result.features[0].indicators[0].history).toHaveLength(1);
  });

  it("keeps missing indicators null and derives partial feature/overall availability", async () => {
    const store = new FakeDashboardStore();
    store.latest = [observation()];
    const result = await loadDashboard(store, request());
    expect(result.availability).toBe("partial");
    expect(result.features[0].availability).toBe("partial");
    expect(result.features[0].indicators[1]).toMatchObject({ availability: { status: "unavailable", unavailableReason: null }, latest: null, history: [] });
  });

  it("reports unavailable without inventing a reason when no valid observation exists", async () => {
    const store = new FakeDashboardStore();
    const result = await loadDashboard(store, request());
    expect(result.availability).toBe("unavailable");
    expect(result.pipeline.latestObservationAt).toBeNull();
    expect(result.features[0].indicators.every((indicator) => indicator.latest === null && indicator.history.length === 0)).toBe(true);
  });

  it("retains empty history for a healthy latest reading", async () => {
    const store = new FakeDashboardStore();
    store.latest = [observation()];
    const result = await loadDashboard(store, request());
    expect(result.features[0].indicators[0].history).toEqual([]);
  });

  it("maps only persisted alert fields and returns no status field", async () => {
    const store = new FakeDashboardStore();
    store.alerts = [{ id: "alert-1", observation_id: "observation-1", rule_id: "chlorophyll-v1-moderate", feature_id: FEATURE_A, indicator: "chlorophyll", severity: "moderate", current_value: "0.23", baseline_value: "0.20", deviation_score: "2.3", observed_at: "2026-01-12T00:00:00.000Z", message: "Chlorophyll elevated", created_at: "2026-01-31T00:00:00.000Z", source_id: "sentinel-2-l2a" }];
    const result = await loadDashboard(store, request());
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]).toMatchObject({ ruleId: "chlorophyll-v1-moderate", sourceId: "sentinel-2-l2a", currentValue: 0.23 });
    expect("status" in result.alerts[0]).toBe(false);
  });

  it("returns no alerts as an empty list", async () => {
    const result = await loadDashboard(new FakeDashboardStore(), request());
    expect(result.alerts).toEqual([]);
  });

  it("supports multiple features and computes availability per feature", async () => {
    const store = new FakeDashboardStore();
    store.features.push({ id: FEATURE_B, region_id: "vembanad", kind: "monitoring_zone" });
    store.latest = [observation(), observation({ id: "feature-b-ndti", feature_id: FEATURE_B }), observation({ id: "feature-b-ndci", feature_id: FEATURE_B, property_key: "ndci" }), observation({ id: "feature-b-ndwi", feature_id: FEATURE_B, property_key: "ndwi" })];
    const result = await loadDashboard(store, request());
    expect(result.features).toHaveLength(2);
    expect(result.features[0].availability).toBe("partial");
    expect(result.features[1].availability).toBe("available");
    expect(result.availability).toBe("partial");
  });

  it("applies source filtering to current/history/alerts", async () => {
    const store = new FakeDashboardStore();
    store.latest = [observation({ source_id: "other-source" }), observation({ id: "matching", source_id: "sentinel-2-l2a" })];
    await loadDashboard(store, request({ sourceId: "sentinel-2-l2a" }));
    expect(store.latestQueries[0].sourceId).toBe("sentinel-2-l2a");
    expect(store.historyQueries[0].sourceId).toBe("sentinel-2-l2a");
    expect(store.alertQueries[0].sourceId).toBe("sentinel-2-l2a");
  });

  it("rejects malformed requests", () => {
    expect(() => parseDashboardRequest(new URL("https://example.test"), NOW)).toThrow(DashboardRequestError);
    expect(() => parseDashboardRequest(new URL("https://example.test?region=vembanad&historyDays=0"), NOW)).toThrow("historyDays must be between 1 and 366");
    expect(() => parseDashboardRequest(new URL("https://example.test?region=vembanad&alertLimit=bad"), NOW)).toThrow("alertLimit must be a whole number");
  });

  it("rejects an unknown region or source without reading observations", async () => {
    await expect(loadDashboard(new FakeDashboardStore(), request({ regionId: "unknown" }))).rejects.toThrow(DashboardNotFoundError);
    await expect(loadDashboard(new FakeDashboardStore(), request({ sourceId: "unknown" }))).rejects.toThrow(DashboardNotFoundError);
  });

  it("surfaces database failures without substituting fabricated values", async () => {
    const store = new FakeDashboardStore();
    store.error = { message: "connection refused" };
    await expect(loadDashboard(store, request())).rejects.toThrow(DashboardDataError);
  });

  it("exposes credit_exhausted freshness for an exhausted-budget indicator", async () => {
    const store = new FakeDashboardStore();
    store.latest = [observation({ property_key: "ndci" }), observation({ id: "ndwi-latest", property_key: "ndwi" })];
    const creditStatus: CreditStatusReader = {
      async currentStatus() {
        return {
          policyId: "policy-1",
          accountingPeriod: "2026-01-31",
          limitValue: 10,
          committedUnits: 10,
          usagePercent: 100,
          exhaustedIndicators: ["ndti"],
        };
      },
    };

    const result = await loadDashboard(store, request(), creditStatus);

    expect(result.pipeline.creditExhausted).toBe(true);
    expect(result.pipeline.budget).toMatchObject({ policyId: "policy-1", committedUnits: 10, usagePercent: 100 });
    const ndti = result.features[0].indicators.find((indicator) => indicator.key === "ndti");
    // No reading exists and the reason is the exhausted budget, not a cloud gap.
    expect(ndti?.availability).toEqual({ status: "unavailable", unavailableReason: "credit_exhausted" });
    const ndci = result.features[0].indicators.find((indicator) => indicator.key === "ndci");
    expect(ndci?.availability.unavailableReason).toBeNull();
  });

  it("degrades to no credit status when the reader fails", async () => {
    const store = new FakeDashboardStore();
    store.latest = [observation()];
    const failing: CreditStatusReader = {
      async currentStatus() {
        throw new Error("budget tables are not deployed");
      },
    };

    const result = await loadDashboard(store, request(), failing);

    expect(result.pipeline.creditExhausted).toBe(false);
    expect(result.pipeline.budget).toBeNull();
    expect(result.availability).toBe("partial");
  });

  it("rejects non-finite stored values instead of presenting them as readings", async () => {
    const store = new FakeDashboardStore();
    store.latest = [observation({ value: "NaN" })];
    const result = await loadDashboard(store, request());
    expect(result.features[0].indicators[0].latest).toBeNull();
    expect(result.availability).toBe("unavailable");
  });
});
