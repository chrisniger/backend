import { describe, expect, it } from "vitest";
import { resolveIndicatorBaseline } from "../../supabase/functions/baseline-alerts/baseline-selection";
import { evaluateIndicators } from "../../supabase/functions/baseline-alerts/evaluation";
import { InMemoryAlertSink } from "../../supabase/functions/baseline-alerts/alerts";
import {
  BE5_CONFIG_UNCONFIGURED,
  buildV1Config,
  requiresApproval,
} from "../../supabase/functions/baseline-alerts/config";
import type {
  AlertRule,
  IndicatorEvaluation,
  Phase1Indicator,
  SeasonalEstimator,
} from "../../supabase/functions/baseline-alerts/domain";
import {
  FIXTURE_BASELINE_MEAN,
  FIXTURE_BASELINE_SAMPLE_STD_DEV,
  FIXTURE_BASELINE_VALUES,
  FIXTURE_EVALUATED_AT,
  FIXTURE_FEATURE_ID,
  FIXTURE_SEASONAL_BASELINE_VALUE,
  FIXTURE_V1_MINIMUM_VALUES,
  fixtureConfig,
  fixtureCurrent,
  fixtureHistory,
  fixtureRule,
  fixtureSeasonalHistory,
} from "./be5-fixtures";

/** FIXTURE breaching reading; see `be5-evaluation.test.ts`. */
const FIXTURE_BREACHING_VALUE = 25;

/** August history — deliberately *not* the evaluated calendar month (September). */
const AUGUST_HISTORY = fixtureHistory("turbidity", FIXTURE_BASELINE_VALUES);

/** September history across the previous three years (mean 13, sample sd 1). */
const SEPTEMBER_HISTORY = fixtureSeasonalHistory("turbidity", {
  2023: [12],
  2024: [13],
  2025: [14],
});

/** A configuration whose primary method is the V1.1 seasonal baseline. */
function seasonalConfig(options: Parameters<typeof fixtureConfig>[0] = {}) {
  return fixtureConfig({
    baselineMethod: "seasonal_monthly",
    fallbackBaselineMethod: "rolling_window",
    ...options,
  });
}

function reasonFor(evaluations: readonly IndicatorEvaluation[], indicator: string) {
  const evaluation = evaluations.find((entry) => entry.indicator === indicator);
  if (evaluation === undefined) return null;
  if (evaluation.evaluated === true) return null;
  return evaluation.reason;
}

function rulesFor(indicator: Phase1Indicator): readonly AlertRule[] {
  return [fixtureRule({ indicator, threshold: 2, severity: "high" })];
}

describe("BE-5 V1.1 baseline selection", () => {
  it("uses the rolling method at standard quality when it is the primary method", () => {
    const outcome = resolveIndicatorBaseline({
      config: fixtureConfig(),
      indicator: "turbidity",
      featureId: FIXTURE_FEATURE_ID,
      windowEnd: FIXTURE_EVALUATED_AT,
      history: AUGUST_HISTORY,
    });

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;
    expect(outcome.baseline.method).toBe("rolling_window");
    expect(outcome.baseline.quality).toBe("standard");
    expect(outcome.baseline.baselineValue).toBe(FIXTURE_BASELINE_MEAN);
  });

  it("uses the seasonal method when same-month history exists", () => {
    const outcome = resolveIndicatorBaseline({
      config: seasonalConfig(),
      indicator: "turbidity",
      featureId: FIXTURE_FEATURE_ID,
      windowEnd: FIXTURE_EVALUATED_AT,
      history: SEPTEMBER_HISTORY,
    });

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;
    expect(outcome.baseline.method).toBe("seasonal_monthly");
    expect(outcome.baseline.quality).toBe("standard");
    expect(outcome.baseline.baselineValue).toBe(FIXTURE_SEASONAL_BASELINE_VALUE);
  });

  it("selects the rolling fallback, at fallback quality, with no seasonal history", () => {
    const outcome = resolveIndicatorBaseline({
      config: seasonalConfig(),
      indicator: "turbidity",
      featureId: FIXTURE_FEATURE_ID,
      windowEnd: FIXTURE_EVALUATED_AT,
      history: AUGUST_HISTORY,
    });

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;
    // A zone with no seasonal history yet is the one case V1.1 permits the
    // retained rolling method — as a provisional fallback baseline.
    expect(outcome.baseline.method).toBe("rolling_window");
    expect(outcome.baseline.quality).toBe("fallback");
    expect(outcome.baseline.baselineValue).toBe(FIXTURE_BASELINE_MEAN);
  });

  it("reports no_seasonal_history when the fallback is explicitly disabled", () => {
    const outcome = resolveIndicatorBaseline({
      config: seasonalConfig({ fallbackBaselineMethod: null }),
      indicator: "turbidity",
      featureId: FIXTURE_FEATURE_ID,
      windowEnd: FIXTURE_EVALUATED_AT,
      history: AUGUST_HISTORY,
    });

    expect(outcome).toEqual({ available: false, reason: "no_seasonal_history" });
  });

  it("does not fall back when the seasonal history is merely thin", () => {
    const outcome = resolveIndicatorBaseline({
      config: seasonalConfig(),
      indicator: "turbidity",
      featureId: FIXTURE_FEATURE_ID,
      windowEnd: FIXTURE_EVALUATED_AT,
      // One September scene is below the minimum; the August readings would
      // otherwise give the rolling fallback plenty of history.
      history: [
        ...fixtureSeasonalHistory("turbidity", { 2025: [14] }),
        ...AUGUST_HISTORY,
      ],
    });

    expect(outcome).toEqual({
      available: false,
      reason: "insufficient_seasonal_history",
    });
  });

  it("does not fall back when an injected strategy cannot resolve", () => {
    const unresolved: SeasonalEstimator = () => ({
      resolved: false,
      reason: "seasonal_aggregation_unresolved",
    });

    const outcome = resolveIndicatorBaseline({
      config: seasonalConfig(),
      indicator: "turbidity",
      featureId: FIXTURE_FEATURE_ID,
      windowEnd: FIXTURE_EVALUATED_AT,
      history: SEPTEMBER_HISTORY,
      estimator: unresolved,
    });

    expect(outcome).toEqual({
      available: false,
      reason: "seasonal_aggregation_unresolved",
    });
  });

  it("honours a standard-quality fallback configuration", () => {
    const outcome = resolveIndicatorBaseline({
      config: seasonalConfig({ fallbackQuality: "standard" }),
      indicator: "turbidity",
      featureId: FIXTURE_FEATURE_ID,
      windowEnd: FIXTURE_EVALUATED_AT,
      history: AUGUST_HISTORY,
    });

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;
    expect(outcome.baseline.method).toBe("rolling_window");
    expect(outcome.baseline.quality).toBe("standard");
  });

  it("reports configuration_incomplete instead of falling back while the span is undecided", () => {
    const config = seasonalConfig();
    const outcome = resolveIndicatorBaseline({
      config: {
        ...config,
        baseline: {
          ...config.baseline,
          seasonalMonthSpanYears: requiresApproval<number>(),
        },
      },
      indicator: "turbidity",
      featureId: FIXTURE_FEATURE_ID,
      windowEnd: FIXTURE_EVALUATED_AT,
      history: AUGUST_HISTORY,
    });

    expect(outcome).toEqual({ available: false, reason: "configuration_incomplete" });
  });

  it("reports configuration_incomplete instead of falling back while the minimum is undecided", () => {
    const config = seasonalConfig();
    const outcome = resolveIndicatorBaseline({
      config: {
        ...config,
        baseline: {
          ...config.baseline,
          seasonalMinimumSampleCount: requiresApproval<number>(),
        },
      },
      indicator: "turbidity",
      featureId: FIXTURE_FEATURE_ID,
      windowEnd: FIXTURE_EVALUATED_AT,
      history: AUGUST_HISTORY,
    });

    expect(outcome).toEqual({ available: false, reason: "configuration_incomplete" });
  });

  it("reports configuration_incomplete while the method is undecided", () => {
    const outcome = resolveIndicatorBaseline({
      config: BE5_CONFIG_UNCONFIGURED,
      indicator: "turbidity",
      featureId: FIXTURE_FEATURE_ID,
      windowEnd: FIXTURE_EVALUATED_AT,
      history: SEPTEMBER_HISTORY,
    });

    expect(outcome).toEqual({ available: false, reason: "configuration_incomplete" });
  });
});

describe("BE-5 V1.1 method selection end to end", () => {
  it("scores a reading against the seasonal baseline and allows an alert", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: seasonalConfig({ rules: { turbidity: rulesFor("turbidity") } }),
      featureId: FIXTURE_FEATURE_ID,
      history: SEPTEMBER_HISTORY,
      currentObservations: [fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;

    expect(evaluation.method).toBe("seasonal_monthly");
    expect(evaluation.reportedMethod).toBe("seasonal_monthly");
    expect(evaluation.quality).toBe("standard");
    expect(evaluation.alertsEnabled).toBe(true);
    expect(result.alertsCreated).toBe(1);
    expect(result.alerts[0].baselineValue).toBe(FIXTURE_SEASONAL_BASELINE_VALUE);
  });

  it("scores a fallback reading provisionally but raises no alert for it", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: seasonalConfig({ rules: { turbidity: rulesFor("turbidity") } }),
      featureId: FIXTURE_FEATURE_ID,
      history: AUGUST_HISTORY,
      currentObservations: [fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;

    expect(evaluation.method).toBe("rolling_window");
    expect(evaluation.reportedMethod).toBe("rolling_fallback");
    expect(evaluation.quality).toBe("fallback");
    expect(evaluation.alertsEnabled).toBe(false);
    expect(evaluation.baseline.baselineValue).toBe(FIXTURE_BASELINE_MEAN);

    // The provisional deviation score still exists and would have breached the
    // rule, so only the alerting switch can be responsible for the empty result.
    expect(evaluation.deviationScore).toBeCloseTo(
      (FIXTURE_BREACHING_VALUE - FIXTURE_BASELINE_MEAN) / FIXTURE_BASELINE_SAMPLE_STD_DEV,
      12,
    );
    expect(result.alertsCreated).toBe(0);
    expect(result.alerts).toHaveLength(0);
    expect(sink.alerts).toHaveLength(0);
    expect(result.skippedRules).toEqual([
      { indicator: "turbidity", ruleId: "rule-turbidity", reason: "fallback_alerts_disabled" },
    ]);
  });

  it("keeps the shipped V1.1 configuration alert-free where only the fallback applies", async () => {
    // The shipped default is the seasonal primary. With no September history the
    // run falls back, and fallback baselines must not alert.
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: buildV1Config(),
      featureId: FIXTURE_FEATURE_ID,
      // Six values meet the shipped V1 minimum of six, so the rolling fallback
      // baseline is usable for this reading.
      history: fixtureHistory("turbidity", FIXTURE_V1_MINIMUM_VALUES),
      currentObservations: [fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;

    expect(evaluation.reportedMethod).toBe("rolling_fallback");
    expect(evaluation.quality).toBe("fallback");
    expect(result.alertsCreated).toBe(0);
  });

  it("produces no alert while the seasonal history is too thin", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: seasonalConfig({ rules: { turbidity: rulesFor("turbidity") } }),
      featureId: FIXTURE_FEATURE_ID,
      history: [
        ...fixtureSeasonalHistory("turbidity", { 2025: [14] }),
        ...AUGUST_HISTORY,
      ],
      currentObservations: [fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    expect(reasonFor(result.indicatorEvaluations, "turbidity")).toBe(
      "insufficient_seasonal_history",
    );
    expect(result.alertsCreated).toBe(0);
    expect(sink.alerts).toHaveLength(0);
  });
});
