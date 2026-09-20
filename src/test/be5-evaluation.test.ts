import { describe, expect, it } from "vitest";
import { evaluateIndicators } from "../../supabase/functions/baseline-alerts/evaluation";
import { InMemoryAlertSink, type AlertSink } from "../../supabase/functions/baseline-alerts/alerts";
import {
  BE5_CONFIG_UNCONFIGURED,
  buildV1Config,
  requiresApproval,
  resolveBaselineParameters,
  resolveThresholds,
  V1_BASELINE_WINDOW_DAYS,
  V1_HIGH_THRESHOLD,
  V1_MINIMUM_SAMPLE_COUNT,
  V1_MODERATE_THRESHOLD,
} from "../../supabase/functions/baseline-alerts/config";
import {
  PHASE1_INDICATORS,
  PHASE2_INDICATORS,
  type AlertRule,
  type CurrentObservation,
  type IndicatorEvaluation,
  type Phase1Indicator,
} from "../../supabase/functions/baseline-alerts/domain";
import {
  FIXTURE_BASELINE_PARAMETERS,
  FIXTURE_BASELINE_VALUES,
  FIXTURE_EVALUATED_AT,
  FIXTURE_FEATURE_ID,
  FIXTURE_OTHER_FEATURE_ID,
  FIXTURE_V1_MINIMUM_VALUES,
  fixtureConfig,
  fixtureCurrent,
  fixtureHistory,
  fixtureRule,
} from "./be5-fixtures";

/**
 * FIXTURE current reading. Against the shared fixture series (mean 14,
 * sample sd sqrt(10)) this scores about 3.48, which breaches the fixture
 * threshold of 2. It is not an approved operational threshold.
 */
const FIXTURE_BREACHING_VALUE = 25;

function rulesFor(indicator: Phase1Indicator) {
  return [fixtureRule({ indicator, threshold: 2, severity: "high" })];
}

/** Builds a configuration carrying a single indicator's fixture rule. */
function configWithRuleFor(indicator: Phase1Indicator) {
  const rules: Partial<Record<Phase1Indicator, readonly AlertRule[]>> = {};
  rules[indicator] = rulesFor(indicator);
  return fixtureConfig({ rules });
}

/** A fully configured, fixture-backed input whose three indicators all breach. */
function breachingInput(config = fixtureConfig({
  rules: {
    turbidity: rulesFor("turbidity"),
    chlorophyll: rulesFor("chlorophyll"),
    water_extent: rulesFor("water_extent"),
  },
})) {
  const sink = new InMemoryAlertSink();
  return {
    sink,
    input: {
      config,
      featureId: FIXTURE_FEATURE_ID,
      history: PHASE1_INDICATORS.flatMap((indicator) =>
        fixtureHistory(indicator, FIXTURE_BASELINE_VALUES),
      ),
      currentObservations: PHASE1_INDICATORS.map((indicator) =>
        fixtureCurrent(indicator, FIXTURE_BREACHING_VALUE),
      ),
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    },
  };
}

function reasonFor(evaluations: readonly IndicatorEvaluation[], indicator: string) {
  const evaluation = evaluations.find((entry) => entry.indicator === indicator);
  if (evaluation === undefined) return null;
  if (evaluation.evaluated === true) return null;
  return evaluation.reason;
}

/**
 * BE-5 acceptance criterion 2: an out-of-range reading creates exactly one
 * alert, and re-processing the same observation does not duplicate it.
 */
describe("BE-5 acceptance criterion 2 — exactly one alert", () => {
  it.each(PHASE1_INDICATORS)(
    "creates exactly one %s alert and none on re-run",
    async (indicator) => {
      const { sink, input } = breachingInput(configWithRuleFor(indicator));

      const first = await evaluateIndicators(input);
      expect(first.alertsCreated).toBe(1);
      expect(first.alertsAlreadyPresent).toBe(0);
      expect(first.alerts[0].indicator).toBe(indicator);

      const second = await evaluateIndicators(input);
      expect(second.alertsCreated).toBe(0);
      expect(second.alertsAlreadyPresent).toBe(1);
      expect(second.alerts).toHaveLength(1);

      // The sink is the idempotency boundary: one observation/rule pair, one alert.
      expect(sink.alerts).toHaveLength(1);
      expect(sink.alerts[0].dedupKey).toBe(first.alerts[0].dedupKey);
    },
  );

  it("creates one alert per indicator when three indicators breach", async () => {
    const { sink, input } = breachingInput();

    const result = await evaluateIndicators(input);

    expect(result.alertsCreated).toBe(3);
    expect(sink.alerts).toHaveLength(3);
    expect(new Set(sink.alerts.map((alert) => alert.indicator)).size).toBe(3);
  });

  it("creates no alert when the breach is within the configured threshold", async () => {
    const { sink, input } = breachingInput();
    const withinRange = {
      ...input,
      currentObservations: PHASE1_INDICATORS.map((indicator) =>
        fixtureCurrent(indicator, FIXTURE_BASELINE_VALUES[2]),
      ),
    };

    const result = await evaluateIndicators(withinRange);

    // A reading equal to the baseline scores zero, so nothing should fire.
    expect(result.alertsCreated).toBe(0);
    expect(sink.alerts).toHaveLength(0);
  });

  it("survives a repeated evaluation of the same observation and rule", async () => {
    const { sink, input } = breachingInput();
    const first = await evaluateIndicators(input);
    const second = await evaluateIndicators(input);
    const third = await evaluateIndicators(input);

    expect(first.alertsCreated).toBe(3);
    expect(second.alertsCreated).toBe(0);
    expect(third.alertsCreated).toBe(0);
    expect(sink.alerts).toHaveLength(3);
  });
});

/**
 * The V1 §18 defaults are configuration, not scattered constants, so an
 * operator can retune them without touching the calculation modules.
 */
describe("BE-5 V1 configuration", () => {
  it("resolves the V1 engineering defaults", () => {
    const config = buildV1Config();

    expect(resolveBaselineParameters(config.baseline)).toEqual({
      statistic: "mean",
      windowDays: V1_BASELINE_WINDOW_DAYS,
      minimumSampleCount: V1_MINIMUM_SAMPLE_COUNT,
      varianceBasis: "sample",
      normalRangeMultiplier: 2,
    });
    expect(resolveThresholds(config.thresholds)).toEqual({
      moderate: V1_MODERATE_THRESHOLD,
      high: V1_HIGH_THRESHOLD,
    });
  });

  it("accepts overridden defaults without rewriting the algorithms", () => {
    const config = buildV1Config({ windowDays: 30, moderateThreshold: 1.5, highThreshold: 2.5 });

    const parameters = resolveBaselineParameters(config.baseline);
    expect(parameters?.windowDays).toBe(30);
    expect(resolveThresholds(config.thresholds)).toEqual({ moderate: 1.5, high: 2.5 });
    expect(
      config.indicators.turbidity.rules.map((rule) => [rule.severity, rule.threshold]),
    ).toEqual([
      ["moderate", 1.5],
      ["high", 2.5],
    ]);
  });

  it("carries no weight, because V1 evaluates indicators independently", () => {
    const config = buildV1Config();

    for (const indicator of PHASE1_INDICATORS) {
      expect(config.indicators[indicator]).not.toHaveProperty("weight");
    }
  });

  it("carries a resolved adverse direction for all three Phase 1 indicators", () => {
    const config = buildV1Config();

    for (const indicator of PHASE1_INDICATORS) {
      const direction = config.indicators[indicator].direction;
      expect(direction.status).toBe("configured");
      if (direction.status !== "configured") continue;
      expect(direction.value).toBe(1);
    }
  });

  it("alerts on all three Phase 1 indicators under the V1 configuration", async () => {
    // V1.1 makes alerting depend on the baseline method: the fallback method is
    // provisional and must not alert. This test exercises the V1 band mechanics
    // for all three indicators, so the retained rolling method is selected as
    // primary; the seasonal path and fallback suppression are covered by
    // `be5-baseline-selection.test.ts`.
    const config = buildV1Config({ baselineMethod: "rolling_window" });
    const sink = new InMemoryAlertSink();

    const result = await evaluateIndicators({
      config,
      featureId: FIXTURE_FEATURE_ID,
      history: [
        ...fixtureHistory("turbidity", FIXTURE_V1_MINIMUM_VALUES),
        ...fixtureHistory("chlorophyll", FIXTURE_V1_MINIMUM_VALUES),
        ...fixtureHistory("water_extent", FIXTURE_V1_MINIMUM_VALUES),
      ],
      currentObservations: [
        fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE),
        fixtureCurrent("chlorophyll", FIXTURE_BREACHING_VALUE),
        fixtureCurrent("water_extent", FIXTURE_BREACHING_VALUE),
      ],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    // sqrt(8)-spread history and a reading of 25 give a score above 3, so the
    // High band wins and only one alert per indicator is emitted.
    expect(result.alerts.map((alert) => [alert.indicator, alert.severity])).toEqual([
      ["turbidity", "high"],
      ["chlorophyll", "high"],
      ["water_extent", "high"],
    ]);
    expect(result.alertsCreated).toBe(3);
    // Each Moderate band rule also breached the High reading and was outranked,
    // so it stays visible instead of silently disappearing.
    expect(result.skippedRules.map((entry) => [entry.ruleId, entry.reason])).toEqual([
      ["turbidity-v1-moderate", "outranked_by_higher_severity"],
      ["chlorophyll-v1-moderate", "outranked_by_higher_severity"],
      ["water_extent-v1-moderate", "outranked_by_higher_severity"],
    ]);
  });
});

/**
 * V1 §6 left the water indicator's adverse direction open. It is now resolved
 * as +1: rising NDWI water extent above the baseline is the adverse direction
 * for the Vembanad flood/storm-risk use case.
 */
describe("BE-5 water extent direction", () => {
  const history = fixtureHistory("water_extent", FIXTURE_BASELINE_VALUES);
  const config = fixtureConfig({ rules: { water_extent: rulesFor("water_extent") } });

  it("treats a rise above the baseline as adverse", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config,
      featureId: FIXTURE_FEATURE_ID,
      history,
      // Above the fixture mean of 14, so the score is positive and adverse.
      currentObservations: [fixtureCurrent("water_extent", 25)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "water_extent",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;

    expect(evaluation.direction).toBe(1);
    expect(evaluation.zScore).toBeGreaterThan(0);
    expect(evaluation.deviationScore).toBeCloseTo(evaluation.zScore, 12);
    expect(result.alertsCreated).toBe(1);
    expect(result.alerts[0].indicator).toBe("water_extent");
  });

  it("does not treat a fall of the same magnitude as adverse", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config,
      featureId: FIXTURE_FEATURE_ID,
      history,
      // Symmetrically below the mean: the same distance, the benign direction.
      currentObservations: [fixtureCurrent("water_extent", 3)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "water_extent",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;

    // Direction is +1 for water extent, so the score keeps the z-score's sign.
    expect(evaluation.deviationScore).toBeCloseTo(evaluation.zScore, 12);
    expect(evaluation.deviationScore).toBeLessThan(0);
    expect(result.alertsCreated).toBe(0);
  });
});

/**
 * BE-5 acceptance criterion 3: no coliform, dissolved oxygen or salinity alert
 * logic is active in Phase 1.
 */
describe("BE-5 acceptance criterion 3 — Phase 2 indicators are disabled", () => {
  it("lists all three Phase 2 indicators as disabled placeholders", () => {
    const config = fixtureConfig();

    expect(config.phase2.map((entry) => entry.indicator)).toEqual([...PHASE2_INDICATORS]);
    expect(config.phase2.every((entry) => entry.enabled === false)).toBe(true);
    expect(config.phase2.every((entry) => entry.phase === 2)).toBe(true);
  });

  it("ships the V1 configuration with the same three disabled placeholders", () => {
    expect(BE5_CONFIG_UNCONFIGURED.phase2.map((entry) => entry.indicator)).toEqual([
      ...PHASE2_INDICATORS,
    ]);
    expect(buildV1Config().phase2.every((entry) => entry.enabled === false)).toBe(true);
  });

  it("creates no coliform, dissolved oxygen or salinity alert even when one is supplied", async () => {
    const { sink, input } = breachingInput();

    const unsupported = PHASE2_INDICATORS.map(
      (indicator, index) =>
        ({
          indicator,
          featureId: FIXTURE_FEATURE_ID,
          value: 999,
          observedAt: "2026-09-14T00:00:00Z",
          observationId: `obs-phase2-${index}`,
        }) as unknown as CurrentObservation,
    );

    const result = await evaluateIndicators({
      ...input,
      currentObservations: [...input.currentObservations, ...unsupported],
    });

    expect(result.alertsCreated).toBe(3);
    expect(sink.alerts).toHaveLength(3);
    const disabled = PHASE2_INDICATORS as readonly string[];
    for (const alert of sink.alerts) {
      expect(disabled.includes(alert.indicator)).toBe(false);
    }
  });
});

describe("BE-5 unavailable states", () => {
  it("reports configuration_incomplete while production parameters are undecided", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: BE5_CONFIG_UNCONFIGURED,
      featureId: FIXTURE_FEATURE_ID,
      history: fixtureHistory("turbidity", FIXTURE_BASELINE_VALUES),
      currentObservations: [fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    expect(result.alertsCreated).toBe(0);
    for (const evaluation of result.indicatorEvaluations) {
      expect(evaluation.evaluated).toBe(false);
      if (evaluation.evaluated === false) {
        expect(evaluation.reason).toBe("configuration_incomplete");
      }
    }
    expect(sink.alerts).toHaveLength(0);
  });

  it("reports missing_observation without inventing a reading", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: fixtureConfig({ rules: { turbidity: rulesFor("turbidity") } }),
      featureId: FIXTURE_FEATURE_ID,
      history: fixtureHistory("turbidity", FIXTURE_BASELINE_VALUES),
      currentObservations: [],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    expect(reasonFor(result.indicatorEvaluations, "turbidity")).toBe("missing_observation");
    expect(result.alertsCreated).toBe(0);

    // A missing measurement must never be represented as a zero reading.
    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation).not.toHaveProperty("currentValue");
    expect(evaluation).not.toHaveProperty("deviationScore");
  });

  it("reports insufficient_history and creates no baseline-dependent alert", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: fixtureConfig({ rules: { turbidity: rulesFor("turbidity") } }),
      featureId: FIXTURE_FEATURE_ID,
      history: fixtureHistory("turbidity", [10, 12]),
      currentObservations: [fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    expect(reasonFor(result.indicatorEvaluations, "turbidity")).toBe("insufficient_history");
    expect(result.alertsCreated).toBe(0);
    expect(sink.alerts).toHaveLength(0);
  });

  it("reports zero_variance instead of firing on a divide-by-zero", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: fixtureConfig({ rules: { turbidity: rulesFor("turbidity") } }),
      featureId: FIXTURE_FEATURE_ID,
      history: fixtureHistory("turbidity", [10, 10, 10]),
      currentObservations: [fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    expect(reasonFor(result.indicatorEvaluations, "turbidity")).toBe("zero_variance");
    expect(result.alertsCreated).toBe(0);
  });

  it("reports indicator_disabled without evaluating rules", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: fixtureConfig({
        rules: { chlorophyll: rulesFor("chlorophyll") },
        enabled: { chlorophyll: false },
      }),
      featureId: FIXTURE_FEATURE_ID,
      history: fixtureHistory("chlorophyll", FIXTURE_BASELINE_VALUES),
      currentObservations: [fixtureCurrent("chlorophyll", FIXTURE_BREACHING_VALUE)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    expect(reasonFor(result.indicatorEvaluations, "chlorophyll")).toBe("indicator_disabled");
    expect(result.alertsCreated).toBe(0);
  });

  it("evaluates the available indicators and reports the rest as missing", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: fixtureConfig({
        rules: {
          turbidity: rulesFor("turbidity"),
          chlorophyll: rulesFor("chlorophyll"),
          water_extent: rulesFor("water_extent"),
        },
      }),
      featureId: FIXTURE_FEATURE_ID,
      history: PHASE1_INDICATORS.flatMap((indicator) =>
        fixtureHistory(indicator, FIXTURE_BASELINE_VALUES),
      ),
      // Only turbidity has a current reading, as happens when a cloudy scene
      // yields no usable observation for part of the area's indicators.
      currentObservations: [fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    expect(reasonFor(result.indicatorEvaluations, "turbidity")).toBeNull();
    expect(reasonFor(result.indicatorEvaluations, "chlorophyll")).toBe("missing_observation");
    expect(reasonFor(result.indicatorEvaluations, "water_extent")).toBe("missing_observation");
    expect(result.alertsCreated).toBe(1);
  });

  it("keeps another feature's history out of this feature's baseline", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: fixtureConfig({ rules: { turbidity: rulesFor("turbidity") } }),
      featureId: FIXTURE_FEATURE_ID,
      history: [
        ...fixtureHistory("turbidity", [10, 12, 14], "2026-08-01T00:00:00Z"),
        // V1 §4: another feature's readings must never be pooled in.
        ...fixtureHistory(
          "turbidity",
          [4000, 5000, 6000],
          "2026-08-01T00:00:00Z",
          FIXTURE_OTHER_FEATURE_ID,
        ),
      ],
      currentObservations: [fixtureCurrent("turbidity", 15)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;

    expect(evaluation.baseline.sampleCount).toBe(3);
    expect(evaluation.baseline.baselineValue).toBe(12);
  });

  it("ignores a current observation belonging to another feature", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: fixtureConfig({ rules: { turbidity: rulesFor("turbidity") } }),
      featureId: FIXTURE_FEATURE_ID,
      history: fixtureHistory("turbidity", FIXTURE_BASELINE_VALUES),
      currentObservations: [
        fixtureCurrent(
          "turbidity",
          FIXTURE_BREACHING_VALUE,
          "obs-other-feature",
          "2026-09-14T00:00:00Z",
          FIXTURE_OTHER_FEATURE_ID,
        ),
      ],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    expect(reasonFor(result.indicatorEvaluations, "turbidity")).toBe("missing_observation");
    expect(result.alertsCreated).toBe(0);
  });

  it("respects a narrowed baseline window when history is stale", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: fixtureConfig({
        rules: { turbidity: rulesFor("turbidity") },
        // FIXTURE, NOT APPROVED: a 30-day window excludes the August history.
        parameters: { ...FIXTURE_BASELINE_PARAMETERS, windowDays: 30 },
      }),
      featureId: FIXTURE_FEATURE_ID,
      history: fixtureHistory("turbidity", FIXTURE_BASELINE_VALUES),
      currentObservations: [fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    expect(reasonFor(result.indicatorEvaluations, "turbidity")).toBe("insufficient_history");
    expect(result.alertsCreated).toBe(0);
  });

  it("surfaces a disabled rule as a skipped rule instead of silence", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: fixtureConfig({
        rules: {
          turbidity: [fixtureRule({ indicator: "turbidity", ruleId: "rule-off", enabled: false })],
        },
      }),
      featureId: FIXTURE_FEATURE_ID,
      history: fixtureHistory("turbidity", FIXTURE_BASELINE_VALUES),
      currentObservations: [fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    expect(result.alertsCreated).toBe(0);
    expect(result.skippedRules).toEqual([
      { indicator: "turbidity", ruleId: "rule-off", reason: "rule_disabled" },
    ]);
  });

  it("propagates an alert-persistence failure rather than reporting a clean pass", async () => {
    const failingSink: AlertSink = {
      emit() {
        return Promise.reject(new Error("alert storage unavailable"));
      },
    };

    await expect(
      evaluateIndicators({
        config: fixtureConfig({ rules: { turbidity: rulesFor("turbidity") } }),
        featureId: FIXTURE_FEATURE_ID,
        history: fixtureHistory("turbidity", FIXTURE_BASELINE_VALUES),
        currentObservations: [fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE)],
        evaluatedAt: FIXTURE_EVALUATED_AT,
        sink: failingSink,
      }),
    ).rejects.toThrow("alert storage unavailable");
  });

  it("applies configured thresholds rather than the V1 defaults", async () => {
    const sink = new InMemoryAlertSink();
    const strict = {
      rules: {
        turbidity: [fixtureRule({ indicator: "turbidity", threshold: 10, severity: "high" })],
      },
    };
    const result = await evaluateIndicators({
      config: fixtureConfig(strict),
      featureId: FIXTURE_FEATURE_ID,
      history: fixtureHistory("turbidity", FIXTURE_BASELINE_VALUES),
      currentObservations: [fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    // A score of about 3.48 is below a configured threshold of 10.
    expect(result.alertsCreated).toBe(0);
  });

  it("keeps an approved direction change effective", async () => {
    const sink = new InMemoryAlertSink();
    const downward = fixtureConfig({
      rules: { turbidity: rulesFor("turbidity") },
      directions: { turbidity: -1 },
    });

    const result = await evaluateIndicators({
      config: downward,
      featureId: FIXTURE_FEATURE_ID,
      history: fixtureHistory("turbidity", FIXTURE_BASELINE_VALUES),
      // Below the mean, which is adverse only for a downward indicator.
      currentObservations: [fixtureCurrent("turbidity", 3)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;

    expect(evaluation.direction).toBe(-1);
    expect(evaluation.deviationScore).toBeGreaterThan(0);
    expect(result.alertsCreated).toBe(1);
  });

  it("reports an indicator whose threshold is left undecided", async () => {
    const sink = new InMemoryAlertSink();
    const result = await evaluateIndicators({
      config: fixtureConfig({
        rules: {
          turbidity: [fixtureRule({ indicator: "turbidity", ruleId: "rule-unset", threshold: Number.NaN })],
        },
      }),
      featureId: FIXTURE_FEATURE_ID,
      history: fixtureHistory("turbidity", FIXTURE_BASELINE_VALUES),
      currentObservations: [fixtureCurrent("turbidity", FIXTURE_BREACHING_VALUE)],
      evaluatedAt: FIXTURE_EVALUATED_AT,
      sink,
    });

    expect(result.alertsCreated).toBe(0);
    expect(result.skippedRules).toEqual([
      { indicator: "turbidity", ruleId: "rule-unset", reason: "configuration_incomplete" },
    ]);
  });

  it("resolves no thresholds while either band is left undecided", () => {
    const config = buildV1Config();

    expect(
      resolveThresholds({ ...config.thresholds, high: requiresApproval<number>() }),
    ).toBeNull();
    expect(
      resolveThresholds({ ...config.thresholds, moderate: requiresApproval<number>() }),
    ).toBeNull();
  });
});
