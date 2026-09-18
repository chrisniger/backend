import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAlertEvaluation } from "../../supabase/functions/baseline-alerts/alert-run";
import { buildV1Config } from "../../supabase/functions/baseline-alerts/config";
import {
  PHASE1_INDICATORS,
  PHASE2_INDICATORS,
  type IndicatorEvaluation,
  type Phase1Indicator,
} from "../../supabase/functions/baseline-alerts/domain";
import { FIXTURE_V1_MINIMUM_VALUES } from "./be5-fixtures";
import { FakeAlertStore, isoAt } from "./be5-alert-store-fixture";

const EVALUATED_AT = "2026-09-15T00:00:00Z";
const SERIES_START = "2026-08-01T00:00:00Z";
const CURRENT_AT = "2026-09-14T00:00:00Z";
const FEATURE_ID = "feature-whole-area-1";

/**
 * FIXTURE, NOT APPROVED: stand-in `observed_property.key` values. BE-2 has not
 * published the real keys, so tests use clearly synthetic placeholders.
 */
const PROPERTY_KEYS: Record<Phase1Indicator, string> = {
  turbidity: "ndti",
  chlorophyll: "ndci",
  water_extent: "ndwi",
};

/**
 * The fixture series mean is 14 with a sample standard deviation of sqrt(8),
 * so these readings score about 3.89 and about 2.12 — the High and Moderate
 * bands under the V1 defaults.
 */
const HIGH_VALUE = 25;
const MODERATE_VALUE = 20;
const BELOW_MEAN_VALUE = 3;

function request(overrides: Partial<Parameters<typeof runAlertEvaluation>[1]> = {}) {
  return { regionKey: "vembanad", sourceKey: "sentinel-2-l2a", evaluatedAt: EVALUATED_AT, ...overrides };
}

/** Seeds the fixture history for every Phase 1 indicator. */
function seedHistory(store: FakeAlertStore, values: readonly number[] = FIXTURE_V1_MINIMUM_VALUES) {
  for (const indicator of PHASE1_INDICATORS) {
    store.addSeries(PROPERTY_KEYS[indicator], FEATURE_ID, values, SERIES_START);
  }
}

/** Seeds same-calendar-month observations across previous years for every indicator. */
function seedSeasonalHistory(
  store: FakeAlertStore,
  valuesByYear: Readonly<Record<number, readonly number[]>>,
  month = "09",
) {
  for (const indicator of PHASE1_INDICATORS) {
    for (const [year, values] of Object.entries(valuesByYear)) {
      values.forEach((value, index) => {
        store.addObservation({
          propertyKey: PROPERTY_KEYS[indicator],
          featureId: FEATURE_ID,
          phenomenonTime: `${year}-${month}-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
          value,
        });
      });
    }
  }
}

/** Seeds a current observation for every Phase 1 indicator. */
function seedCurrent(store: FakeAlertStore, value: number, propertyKeys: Record<Phase1Indicator, string> = PROPERTY_KEYS) {
  const rows: Record<Phase1Indicator, string> = { ...propertyKeys };
  for (const indicator of PHASE1_INDICATORS) {
    store.addObservation({
      propertyKey: rows[indicator],
      featureId: FEATURE_ID,
      phenomenonTime: CURRENT_AT,
      value,
    });
  }
}

function reasonFor(evaluations: readonly IndicatorEvaluation[], indicator: string) {
  const evaluation = evaluations.find((entry) => entry.indicator === indicator);
  if (evaluation === undefined) return null;
  if (evaluation.evaluated === true) return null;
  return evaluation.reason;
}

/**
 * Runs with the rolling method as the primary method.
 *
 * These scenarios verify the retained V1 rolling mechanics directly. The V1.1
 * seasonal primary method and its fallback are exercised in the dedicated
 * "baseline method" describe block below.
 */
function run(store: FakeAlertStore, overrides: Parameters<typeof request>[0] = {}) {
  return runAlertEvaluation(
    {
      store,
      config: buildV1Config({ baselineMethod: "rolling_window" }),
      propertyKeys: PROPERTY_KEYS,
    },
    request(overrides),
  );
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("BE-5 alert run — first evaluation", () => {
  it("creates exactly one alert per breaching Phase 1 indicator", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);

    const result = await run(store);

    expect(result.status).toBe("success");
    expect(result.alertsCreated).toBe(3);
    expect(result.alertsAlreadyPresent).toBe(0);
    expect(result.alerts.map((alert) => [alert.indicator, alert.severity, alert.ruleId])).toEqual([
      ["turbidity", "high", "turbidity-v1-high"],
      ["chlorophyll", "high", "chlorophyll-v1-high"],
      ["water_extent", "high", "water_extent-v1-high"],
    ]);
    expect(store.alertRowCount).toBe(3);
  });

  it("persists the alert against the proposed V1 columns", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);

    await run(store);

    const turbidity = store.alerts.find((row) => row.indicator === "turbidity");
    expect(turbidity).toBeDefined();
    if (!turbidity) return;

    // Baseline mean 14, sample sd sqrt(8) => z = 11 / sqrt(8) = 3.889.
    expect(turbidity.rule_id).toBe("turbidity-v1-high");
    expect(turbidity.feature_id).toBe(FEATURE_ID);
    expect(turbidity.severity).toBe("high");
    expect(turbidity.current_value).toBe(HIGH_VALUE);
    expect(turbidity.baseline_value).toBe(14);
    expect(turbidity.deviation_score).toBeCloseTo(11 / Math.sqrt(8), 6);
    expect(turbidity.observed_at).toBe(CURRENT_AT);
    expect(turbidity.message).toContain("Turbidity");
    // Every persisted alert references a real observation row.
    expect(store.observations.has(turbidity.observation_id)).toBe(true);
  });

  it("syncs the configured rule catalogue, because alert.rule_id is a foreign key", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);

    await run(store);

    expect(store.ruleUpserts).toHaveLength(1);
    expect(store.ruleUpserts[0].map((rule) => rule.id)).toEqual([
      "turbidity-v1-moderate",
      "turbidity-v1-high",
      "chlorophyll-v1-moderate",
      "chlorophyll-v1-high",
      "water_extent-v1-moderate",
      "water_extent-v1-high",
    ]);
  });

  it("asks for the V1 90-day window ending at each target observation", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);

    const result = await run(store);

    expect(result.windowDays).toBe(90);
    expect(store.historyQueries).toHaveLength(3);
    for (const query of store.historyQueries) {
      expect(query.from).toBe(isoAt(CURRENT_AT, -90));
      expect(query.to).toBe(CURRENT_AT);
      expect(query.featureId).toBe(FEATURE_ID);
    }
  });

  it("excludes the evaluated observation from its own baseline", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);

    const result = await run(store);

    const turbidity = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(turbidity?.evaluated).toBe(true);
    if (turbidity?.evaluated !== true) return;

    // Seven rows fall inside the window; the current one is not its own history.
    expect(turbidity.baseline.sampleCount).toBe(6);
    expect(turbidity.baseline.baselineValue).toBe(14);
  });
});

describe("BE-5 alert run — duplicate prevention", () => {
  it("creates no second alert when the same evaluation is repeated", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);

    const first = await run(store);
    const second = await run(store);
    const third = await run(store);

    expect(first.alertsCreated).toBe(3);
    expect(second.alertsCreated).toBe(0);
    expect(second.alertsAlreadyPresent).toBe(3);
    expect(third.alertsCreated).toBe(0);
    // Three evaluations, three alerts: the database enforced the identity.
    expect(store.alertBatches).toHaveLength(9);
    expect(store.alertRowCount).toBe(3);
  });
});

describe("BE-5 alert run — severity bands", () => {
  it("raises a Moderate alert when the score breaches only the Moderate threshold", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, MODERATE_VALUE);

    const result = await run(store);

    // z = 6 / sqrt(8) = 2.121: Moderate, and not High.
    expect(result.alertsCreated).toBe(3);
    expect(new Set(result.alerts.map((alert) => alert.severity))).toEqual(new Set(["moderate"]));
    expect(result.alerts[0].ruleId).toBe("turbidity-v1-moderate");
  });

  it("escalates to a single High alert when the score crosses the High threshold", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);

    const result = await run(store);

    // One alert per observation, not a Moderate and a High.
    expect(result.alertsCreated).toBe(3);
    expect(new Set(result.alerts.map((alert) => alert.severity))).toEqual(new Set(["high"]));
    // The Moderate rules also breached this reading and were outranked.
    expect(result.skippedRules.map((entry) => [entry.ruleId, entry.reason])).toEqual([
      ["turbidity-v1-moderate", "outranked_by_higher_severity"],
      ["chlorophyll-v1-moderate", "outranked_by_higher_severity"],
      ["water_extent-v1-moderate", "outranked_by_higher_severity"],
    ]);
  });

  it("creates no alert when every reading sits on its baseline", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, 14);

    const result = await run(store);

    expect(result.alertsCreated).toBe(0);
    expect(store.alertRowCount).toBe(0);
    // The catalogue is still synced even when nothing fires.
    expect(store.ruleUpserts).toHaveLength(1);
  });
});

describe("BE-5 alert run — water extent end to end", () => {
  it("treats a rise above the baseline as the adverse direction", async () => {
    const store = new FakeAlertStore();
    store.addSeries(PROPERTY_KEYS.water_extent, FEATURE_ID, FIXTURE_V1_MINIMUM_VALUES, SERIES_START);
    store.addObservation({
      propertyKey: PROPERTY_KEYS.water_extent,
      featureId: FEATURE_ID,
      phenomenonTime: CURRENT_AT,
      value: HIGH_VALUE,
    });

    const result = await run(store);

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "water_extent",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;

    expect(evaluation.direction).toBe(1);
    expect(evaluation.deviationScore).toBeGreaterThan(0);

    const alert = result.alerts.find((entry) => entry.indicator === "water_extent");
    expect(alert?.severity).toBe("high");
    expect(alert?.featureId).toBe(FEATURE_ID);
    expect(alert?.message).toContain("Water extent");
    expect(alert?.message.toLowerCase()).not.toContain("water level");
  });

  it("creates no water extent alert for a fall of the same magnitude", async () => {
    const store = new FakeAlertStore();
    store.addSeries(PROPERTY_KEYS.water_extent, FEATURE_ID, FIXTURE_V1_MINIMUM_VALUES, SERIES_START);
    store.addObservation({
      propertyKey: PROPERTY_KEYS.water_extent,
      featureId: FEATURE_ID,
      phenomenonTime: CURRENT_AT,
      value: BELOW_MEAN_VALUE,
    });

    const result = await run(store);

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "water_extent",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;

    expect(evaluation.deviationScore).toBeLessThan(0);
    expect(result.alerts).toHaveLength(0);
  });
});

describe("BE-5 alert run — unavailable states are not alerts", () => {
  it("reports insufficient_history and creates no alert", async () => {
    const store = new FakeAlertStore();
    // Five valid observations: one short of the V1 minimum of six.
    seedHistory(store, [10, 12, 14, 16, 18]);
    seedCurrent(store, HIGH_VALUE);

    const result = await run(store);

    expect(result.alertsCreated).toBe(0);
    expect(reasonFor(result.indicatorEvaluations, "turbidity")).toBe("insufficient_history");
    expect(store.alertRowCount).toBe(0);
  });

  it("excludes the current observation from a history that is only just sufficient", async () => {
    const store = new FakeAlertStore();
    // Six rows in total, but the newest one is the observation being evaluated,
    // so only five remain as history — one short of the V1 minimum.
    seedHistory(store, FIXTURE_V1_MINIMUM_VALUES);

    const result = await run(store);

    expect(result.alertsCreated).toBe(0);
    expect(reasonFor(result.indicatorEvaluations, "turbidity")).toBe("insufficient_history");
  });

  it("reports zero_variance instead of firing on a divide-by-zero", async () => {
    const store = new FakeAlertStore();
    seedHistory(store, [14, 14, 14, 14, 14, 14]);
    seedCurrent(store, HIGH_VALUE);

    const result = await run(store);

    expect(result.alertsCreated).toBe(0);
    expect(reasonFor(result.indicatorEvaluations, "turbidity")).toBe("zero_variance");
    expect(store.alertRowCount).toBe(0);
  });

  it("reports missing_observation and never substitutes a value", async () => {
    // No observations at all: a missing measurement must not become a zero.
    const store = new FakeAlertStore();

    const result = await run(store);

    expect(result.alertsCreated).toBe(0);
    expect(reasonFor(result.indicatorEvaluations, "turbidity")).toBe("missing_observation");
    // The run did look, and found nothing rather than inventing a reading.
    expect(store.latestQueries.length).toBeGreaterThan(0);

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation).not.toHaveProperty("currentValue");
    expect(evaluation).not.toHaveProperty("deviationScore");
  });

  it("ignores a stored non-finite measurement rather than evaluating it", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    store.addObservation({
      propertyKey: PROPERTY_KEYS.turbidity,
      featureId: FEATURE_ID,
      phenomenonTime: CURRENT_AT,
      // Postgres NUMERIC cannot hold this, but a malformed read must not become a reading.
      value: "not-a-number",
    });

    const result = await run(store);

    expect(reasonFor(result.indicatorEvaluations, "turbidity")).toBe("missing_observation");
    expect(result.alertsCreated).toBe(0);
  });
});

describe("BE-5 alert run — Phase 2 indicators stay disabled", () => {
  it("never reads an observation or writes an alert for a Phase 2 indicator", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);

    const result = await run(store);

    const disabled = PHASE2_INDICATORS as readonly string[];
    for (const alert of result.alerts) {
      expect(disabled.includes(alert.indicator)).toBe(false);
    }
    expect(result.alerts).toHaveLength(3);

    // Only Phase 1 properties were ever queried.
    const queried = new Set(store.latestQueries.map((query) => query.propertyKey));
    expect([...queried].sort()).toEqual(Object.values(PROPERTY_KEYS).sort());

    const config = buildV1Config();
    expect(config.phase2.map((entry) => entry.indicator)).toEqual([...PHASE2_INDICATORS]);
    expect(config.phase2.every((entry) => entry.enabled === false)).toBe(true);
    for (const entry of config.phase2) {
      expect(entry.phase).toBe(2);
    }
  });
});

describe("BE-5 alert run — failure handling", () => {
  it("reports a persistence failure instead of a clean run", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);
    store.alertError = { message: 'relation "alert" does not exist', code: "42P01" };

    const result = await run(store);

    expect(result.status).toBe("failed");
    expect(result.failure?.category).toBe("persistence");
    expect(result.failure?.message).toContain("alert insert failed");
    expect(result.alertsCreated).toBe(0);
  });

  it("fails before writing anything when the rule catalogue cannot be synced", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);
    store.ruleError = { message: "permission denied for table alert_rule", code: "42501" };

    const result = await run(store);

    expect(result.status).toBe("failed");
    expect(result.failure?.category).toBe("persistence");
    expect(store.alertBatches).toHaveLength(0);
  });

  it("fails when the whole-area feature of interest cannot be resolved", async () => {
    const store = new FakeAlertStore();
    store.featureId = null;
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);

    const result = await run(store);

    expect(result.status).toBe("failed");
    expect(result.failure?.category).toBe("configuration");
    expect(result.failure?.message).toContain("whole_area");
    expect(store.alertRowCount).toBe(0);
  });

  it("reports a failed observation read rather than evaluating on partial data", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    store.observationReadError = { message: "connection reset", code: "08006" };

    const result = await run(store);

    expect(result.status).toBe("failed");
    expect(result.failure?.category).toBe("persistence");
  });

  it("reports a failed history read rather than computing from a short window", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);
    store.historyError = { message: "statement timeout", code: "57014" };

    const result = await run(store);

    expect(result.status).toBe("failed");
    expect(result.failure?.category).toBe("persistence");
    expect(store.alertRowCount).toBe(0);
  });

  it("rejects an invalid evaluation instant", async () => {
    const store = new FakeAlertStore();

    const result = await run(store, { evaluatedAt: "not-a-date" });

    expect(result.status).toBe("failed");
    expect(result.failure?.category).toBe("configuration");
    expect(store.latestQueries).toHaveLength(0);
  });
});

describe("BE-5 alert run — explicit observations and unresolved keys", () => {
  it("evaluates the explicitly supplied observation", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    const turbidity = store.addObservation({
      propertyKey: PROPERTY_KEYS.turbidity,
      featureId: FEATURE_ID,
      phenomenonTime: CURRENT_AT,
      value: HIGH_VALUE,
    });
    // A newer observation exists, but the explicit id must win.
    store.addObservation({
      propertyKey: PROPERTY_KEYS.turbidity,
      featureId: FEATURE_ID,
      phenomenonTime: "2026-09-14T06:00:00Z",
      value: 14,
    });

    const result = await run(store, { observationIds: { turbidity: turbidity.id } });

    expect(store.observationIdLookups).toContain(turbidity.id);
    const alert = result.alerts.find((entry) => entry.indicator === "turbidity");
    expect(alert?.observationId).toBe(turbidity.id);
    expect(alert?.currentValue).toBe(HIGH_VALUE);
  });

  it("excludes observations after an explicit historical target from its rolling baseline", async () => {
    const store = new FakeAlertStore();
    const targetAt = "2025-08-20T00:00:00Z";
    store.addSeries(PROPERTY_KEYS.turbidity, FEATURE_ID, FIXTURE_V1_MINIMUM_VALUES, "2025-07-01T00:00:00Z");
    const target = store.addObservation({
      propertyKey: PROPERTY_KEYS.turbidity,
      featureId: FEATURE_ID,
      phenomenonTime: targetAt,
      value: HIGH_VALUE,
    });
    // These values would dominate the baseline if the later execution instant
    // rather than the target observation bounded the history query.
    store.addSeries(PROPERTY_KEYS.turbidity, FEATURE_ID, [100, 100, 100, 100, 100, 100], "2025-09-01T00:00:00Z");

    const result = await run(store, {
      evaluatedAt: "2026-09-15T00:00:00Z",
      observationIds: { turbidity: target.id },
    });

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;
    expect(evaluation.baseline.sampleCount).toBe(6);
    expect(evaluation.baseline.baselineValue).toBe(14);
    const query = store.historyQueries.find(
      (entry) => entry.propertyKey === PROPERTY_KEYS.turbidity,
    );
    expect(query?.to).toBe(targetAt);
  });

  it("rejects an explicit observation after evaluatedAt", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    const future = store.addObservation({
      propertyKey: PROPERTY_KEYS.turbidity,
      featureId: FEATURE_ID,
      phenomenonTime: "2026-09-16T00:00:00Z",
      value: HIGH_VALUE,
    });

    const result = await run(store, { observationIds: { turbidity: future.id } });

    expect(result.status).toBe("failed");
    expect(result.failure).toMatchObject({
      category: "configuration",
      reason: "future_observation",
    });
    expect(result.alertsCreated).toBe(0);
  });

  it("accepts an explicit observation exactly at evaluatedAt", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    const target = store.addObservation({
      propertyKey: PROPERTY_KEYS.turbidity,
      featureId: FEATURE_ID,
      phenomenonTime: EVALUATED_AT,
      value: HIGH_VALUE,
    });

    const result = await run(store, { observationIds: { turbidity: target.id } });

    expect(result.status).toBe("success");
    expect(result.alerts.some((alert) => alert.observationId === target.id)).toBe(true);
  });

  it("selects the requested source for current observations without changing baseline scope", async () => {
    const store = new FakeAlertStore();
    store.addSeries(PROPERTY_KEYS.turbidity, FEATURE_ID, FIXTURE_V1_MINIMUM_VALUES, SERIES_START);
    store.addSeries(PROPERTY_KEYS.turbidity, FEATURE_ID, [100, 100, 100, 100, 100, 100], SERIES_START);
    for (const row of store.observations.values()) {
      if (row.value === 100) row.source_id = "alternate-source";
    }
    store.addObservation({
      propertyKey: PROPERTY_KEYS.turbidity,
      featureId: FEATURE_ID,
      phenomenonTime: CURRENT_AT,
      value: HIGH_VALUE,
      sourceId: "sentinel-2-l2a",
    });
    store.addObservation({
      propertyKey: PROPERTY_KEYS.turbidity,
      featureId: FEATURE_ID,
      // This newer alternate-source row must not win current-observation
      // selection for the requested sentinel source.
      phenomenonTime: "2026-09-14T01:00:00Z",
      value: 3,
      sourceId: "alternate-source",
    });

    const result = await run(store);
    const evaluation = result.indicatorEvaluations.find((entry) => entry.indicator === "turbidity");
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;
    expect(evaluation.currentValue).toBe(HIGH_VALUE);
    expect(evaluation.baseline.sampleCount).toBe(12);
    expect(store.latestQueries.find((query) => query.propertyKey === PROPERTY_KEYS.turbidity)?.sourceKey)
      .toBe("sentinel-2-l2a");
    expect(store.historyQueries.find((query) => query.propertyKey === PROPERTY_KEYS.turbidity)?.sourceKey)
      .toBeUndefined();
  });

  it("can opt historical baseline reads into a source filter independently", async () => {
    const store = new FakeAlertStore();
    store.addSeries(PROPERTY_KEYS.turbidity, FEATURE_ID, FIXTURE_V1_MINIMUM_VALUES, SERIES_START);
    store.addSeries(PROPERTY_KEYS.turbidity, FEATURE_ID, [100, 100, 100, 100, 100, 100], SERIES_START);
    for (const row of store.observations.values()) {
      if (row.value === 100) row.source_id = "alternate-source";
    }
    const requested = store.addObservation({
      propertyKey: PROPERTY_KEYS.turbidity,
      featureId: FEATURE_ID,
      phenomenonTime: CURRENT_AT,
      value: HIGH_VALUE,
    });

    const result = await runAlertEvaluation(
      {
        store,
        config: buildV1Config({ baselineMethod: "rolling_window" }),
        propertyKeys: PROPERTY_KEYS,
        historicalSourceKey: "sentinel-2-l2a",
      },
      request({ observationIds: { turbidity: requested.id } }),
    );
    const evaluation = result.indicatorEvaluations.find((entry) => entry.indicator === "turbidity");
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;
    expect(evaluation.baseline.sampleCount).toBe(6);
    expect(store.historyQueries.find((query) => query.propertyKey === PROPERTY_KEYS.turbidity)?.sourceKey)
      .toBe("sentinel-2-l2a");
  });

  it("treats an explicit observation from another indicator as absent", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    const chlorophyll = store.addObservation({
      propertyKey: PROPERTY_KEYS.chlorophyll,
      featureId: FEATURE_ID,
      phenomenonTime: CURRENT_AT,
      value: HIGH_VALUE,
    });

    const result = await run(store, { observationIds: { turbidity: chlorophyll.id } });

    expect(reasonFor(result.indicatorEvaluations, "turbidity")).toBe("missing_observation");
    expect(result.alerts.some((alert) => alert.indicator === "turbidity")).toBe(false);
  });

  it("reports an indicator with no configured observed_property.key as unresolved", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);

    const result = await runAlertEvaluation(
      {
        store,
        config: buildV1Config({ baselineMethod: "rolling_window" }),
        // BE-2 has not published this key, so nothing may be read for turbidity.
        propertyKeys: { chlorophyll: PROPERTY_KEYS.chlorophyll, water_extent: PROPERTY_KEYS.water_extent },
      },
      request(),
    );

    expect(result.status).toBe("partial");
    expect(result.unresolvedIndicators).toEqual(["turbidity"]);
    expect(result.alertsCreated).toBe(2);
    expect(store.latestQueries.every((query) => query.propertyKey !== PROPERTY_KEYS.turbidity)).toBe(
      true,
    );
  });
});

/**
 * V1.1 makes the 3-year seasonal monthly baseline the primary Vembanad method.
 * The retained rolling window is the fallback, used only for a zone/region with
 * no seasonal history yet — and while it is in use the reading is scored
 * provisionally (`baselineQuality: fallback`) and raises no alert.
 */
describe("BE-5 alert run — V1.1 baseline method", () => {
  /** Runs with the shipped configuration, whose primary method is seasonal. */
  function runV1_1(
    store: FakeAlertStore,
    overrides: Parameters<typeof request>[0] = {},
  ) {
    return runAlertEvaluation(
      {
        store,
        config: buildV1Config(),
        propertyKeys: PROPERTY_KEYS,
      },
      request(overrides),
    );
  }

  /**
   * Two valid scenes per September across the three contributing years.
   *
   * The shipped seasonal minimum is the carried-over V1 minimum of six
   * observations, so a single scene per year would not clear it. Manually:
   * mean 14, sample variance 40/5 = 8, sample sd sqrt(8) — the same arithmetic
   * as `FIXTURE_V1_MINIMUM_VALUES`, so the HIGH_VALUE fixture still scores High.
   */
  const SEASONAL_VALUES_BY_YEAR = { 2023: [10, 12], 2024: [14, 14], 2025: [16, 18] };

  it("reads a wider lookback for the seasonal primary method", async () => {
    const store = new FakeAlertStore();
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);

    const result = await runV1_1(store);

    // (span 3 + 1) * 366; the seasonal filter then narrows to September.
    expect(result.windowDays).toBe(1464);
    expect(result.baselineMethod).toBe("seasonal_monthly");
    for (const query of store.historyQueries) {
      expect(query.from).toBe(isoAt(CURRENT_AT, -1464));
      expect(query.to).toBe(CURRENT_AT);
    }
  });

  it("uses August seasonal history for an explicit August 2025 observation", async () => {
    const store = new FakeAlertStore();
    seedSeasonalHistory(store, { 2022: [10, 12], 2023: [14, 14], 2024: [16, 18] }, "08");
    const target = store.addObservation({
      propertyKey: PROPERTY_KEYS.turbidity,
      featureId: FEATURE_ID,
      phenomenonTime: "2025-08-20T00:00:00Z",
      value: HIGH_VALUE,
    });

    const result = await runV1_1(store, {
      evaluatedAt: "2026-09-15T00:00:00Z",
      observationIds: { turbidity: target.id },
    });

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;
    expect(evaluation.baseline.method).toBe("seasonal_monthly");
    expect(evaluation.baseline.sampleCount).toBe(6);
    expect(evaluation.baseline.baselineValue).toBe(14);
    expect(evaluation.baseline.periodStart).toContain("2022-08-");
    expect(evaluation.baseline.periodEnd).toContain("2024-08-");
  });

  it("does not let request execution time shift an explicit observation's seasonal month", async () => {
    const store = new FakeAlertStore();
    seedSeasonalHistory(store, { 2022: [10, 12], 2023: [14, 14], 2024: [16, 18] }, "08");
    // September history has a deliberately different mean. If `evaluatedAt`
    // selected the month, the result below would be 100 rather than 14.
    seedSeasonalHistory(store, { 2022: [100, 100], 2023: [100, 100], 2024: [100, 100] }, "09");
    const target = store.addObservation({
      propertyKey: PROPERTY_KEYS.turbidity,
      featureId: FEATURE_ID,
      phenomenonTime: "2025-08-20T00:00:00Z",
      value: HIGH_VALUE,
    });

    const result = await runV1_1(store, {
      evaluatedAt: "2027-09-30T23:59:59Z",
      observationIds: { turbidity: target.id },
    });

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;
    expect(evaluation.baseline.baselineValue).toBe(14);
    expect(evaluation.baseline.periodStart).toContain("-08-");
    expect(evaluation.baseline.periodEnd).toContain("-08-");
  });

  it("scores against a standard-quality seasonal baseline when same-month history exists", async () => {
    const store = new FakeAlertStore();
    seedSeasonalHistory(store, SEASONAL_VALUES_BY_YEAR);
    seedCurrent(store, HIGH_VALUE);

    const result = await runV1_1(store);

    expect(result.baselineMethod).toBe("seasonal_monthly");
    expect(result.baselineProvenance).toEqual(
      PHASE1_INDICATORS.map((indicator) => ({
        indicator,
        method: "seasonal_monthly",
        quality: "standard",
        alertsEnabled: true,
      })),
    );

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;
    expect(evaluation.method).toBe("seasonal_monthly");
    expect(evaluation.quality).toBe("standard");
    // All six same-month scenes are pooled, not one aggregate per year.
    expect(evaluation.baseline.sampleCount).toBe(6);
    expect(evaluation.baseline.baselineValue).toBe(14);
    expect(result.alertsCreated).toBe(3);
  });

  it("selects the rolling fallback and suppresses alerts when there is no seasonal history", async () => {
    const store = new FakeAlertStore();
    // August history only: a September reading has no comparables yet.
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);

    const result = await runV1_1(store);

    expect(result.baselineProvenance).toEqual(
      PHASE1_INDICATORS.map((indicator) => ({
        indicator,
        method: "rolling_fallback",
        quality: "fallback",
        alertsEnabled: false,
      })),
    );
    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;
    expect(evaluation.method).toBe("rolling_window");
    expect(evaluation.quality).toBe("fallback");
    // The provisional score is still reported and would have breached the rule;
    // only the fallback's alerting switch keeps this run quiet.
    expect(evaluation.deviationScore).toBeGreaterThan(3);
    expect(result.alertsCreated).toBe(0);
    expect(store.alertRowCount).toBe(0);
  });

  it("neither falls back nor alerts when the seasonal history is too thin", async () => {
    const store = new FakeAlertStore();
    // A single September scene, plus August history the fallback could have used.
    seedSeasonalHistory(store, { 2025: [14] });
    seedHistory(store);
    seedCurrent(store, HIGH_VALUE);

    const result = await runV1_1(store);

    expect(result.alertsCreated).toBe(0);
    expect(store.alertRowCount).toBe(0);
    for (const indicator of PHASE1_INDICATORS) {
      expect(reasonFor(result.indicatorEvaluations, indicator)).toBe(
        "insufficient_seasonal_history",
      );
    }
  });
});
