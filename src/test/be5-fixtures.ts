/**
 * Shared BE-5 test fixtures.
 *
 * Every number in this file is a deterministic fixture chosen to make the
 * arithmetic checkable by hand. None of it is an approved scientific value:
 * these fixtures must never be copied into production configuration. The
 * production defaults live in `baseline-alerts/config.ts`.
 */

import type {
  AlertRule,
  BaselineMethod,
  BaselineParameters,
  BaselineQuality,
  CurrentObservation,
  IndicatorDirection,
  ObservationSample,
  Phase1Indicator,
  SeasonalParameters,
} from "../../supabase/functions/baseline-alerts/domain";
import {
  configured,
  requiresApproval,
  type AlertConfiguration,
  type ConfigValue,
} from "../../supabase/functions/baseline-alerts/config";

/** Evaluation instant used by every fixture-driven test. */
export const FIXTURE_EVALUATED_AT = "2026-09-15T00:00:00Z";

/**
 * FIXTURE monitoring feature. V1 §4 scopes baselines per `property_key +
 * feature_id`; this label exists only so tests can prove that scope is applied.
 */
export const FIXTURE_FEATURE_ID = "fixture-feature-vembanad";

/** A second fixture feature, used to prove per-feature isolation. */
export const FIXTURE_OTHER_FEATURE_ID = "fixture-feature-other";

/** FIXTURE, NOT APPROVED: a 365-day window is convenient for tests, not a policy. */
export const FIXTURE_BASELINE_PARAMETERS: BaselineParameters = {
  statistic: "mean",
  windowDays: 365,
  minimumSampleCount: 3,
  varianceBasis: "sample",
  normalRangeMultiplier: 2,
};

/** FIXTURE indicator direction. V1 confirms upward adversity for turbidity. */
export const FIXTURE_DIRECTION: IndicatorDirection = 1;

/**
 * FIXTURE seasonal span. V1.1 states "2 to 3 years"; this is a test value.
 * The production engineering default is in `baseline-alerts/config.ts`.
 */
export const FIXTURE_SEASONAL_MONTH_SPAN_YEARS = 3;

/**
 * FIXTURE minimum same-month observations. The minimum seasonal sample count is
 * still an open BE-5 decision, so tests state their own instead of relying on
 * the carried-over production default.
 */
export const FIXTURE_SEASONAL_MINIMUM_SAMPLES = 3;

/**
 * FIXTURE seasonal parameters. The aggregation rule is V1.1-confirmed, so these
 * drive the shipped estimator: all valid same-month observations across the
 * 3-year span.
 */
export const FIXTURE_SEASONAL_PARAMETERS: SeasonalParameters = {
  monthSpanYears: 3,
  minimumSampleCount: FIXTURE_SEASONAL_MINIMUM_SAMPLES,
  varianceBasis: "sample",
  normalRangeMultiplier: 2,
};

/**
 * FIXTURE seasonal baseline: mean of the [12, 13, 14] September series used by
 * {@link fixtureSeasonalHistory} in the shared V1.1 tests.
 *
 * Manually: (12+13+14)/3 = 13; sample variance ((1+0+1)/2) = 1; sd = 1.
 */
export const FIXTURE_SEASONAL_BASELINE_VALUE = 13;

/** Sample standard deviation of the same [12, 13, 14] September series. */
export const FIXTURE_SEASONAL_BASELINE_STD_DEV = 1;

/**
 * Calendar month used by {@link fixtureSeasonalHistory}; matches the month of
 * {@link FIXTURE_EVALUATED_AT} (2026-09-15).
 */
export const FIXTURE_SEASONAL_MONTH = "09";

/**
 * Builds same-calendar-month observations across previous years.
 *
 * `valuesByYear` is keyed by calendar year, e.g. `{ 2023: [12, 13], 2024: [14] }`.
 */
export function fixtureSeasonalHistory(
  indicator: Phase1Indicator,
  valuesByYear: Readonly<Record<number, readonly number[]>>,
  month = FIXTURE_SEASONAL_MONTH,
  featureId = FIXTURE_FEATURE_ID,
): ObservationSample[] {
  const samples: ObservationSample[] = [];
  for (const [year, values] of Object.entries(valuesByYear)) {
    values.forEach((value, index) => {
      samples.push({
        indicator,
        featureId,
        value,
        observedAt: `${year}-${month}-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
      });
    });
  }
  return samples;
}

/**
 * Five values whose mean is 14 and whose sample standard deviation is exactly
 * sqrt(10). Used for the manual-check acceptance test.
 */
export const FIXTURE_BASELINE_VALUES = [10, 12, 14, 16, 18] as const;

/**
 * Six values — the exact V1 minimum — with a hand-checkable mean and sample
 * standard deviation.
 *
 * Manually: (10+12+14+14+16+18) = 84, 84/6 = 14. Squared deviations are
 * 16+4+0+0+4+16 = 40; sample variance 40/5 = 8; sample standard deviation
 * sqrt(8) ≈ 2.828427. Reference range 14 ± 2·sqrt(8) ≈ [8.343, 19.657].
 */
export const FIXTURE_V1_MINIMUM_VALUES = [10, 12, 14, 14, 16, 18] as const;

/** Mean of {@link FIXTURE_BASELINE_VALUES} and {@link FIXTURE_V1_MINIMUM_VALUES}. */
export const FIXTURE_BASELINE_MEAN = 14;

/** Sample standard deviation of {@link FIXTURE_BASELINE_VALUES}. */
export const FIXTURE_BASELINE_SAMPLE_STD_DEV = Math.sqrt(10);

/** Population standard deviation of {@link FIXTURE_BASELINE_VALUES}. */
export const FIXTURE_BASELINE_POPULATION_STD_DEV = Math.sqrt(8);

/** Sample standard deviation of {@link FIXTURE_V1_MINIMUM_VALUES}. */
export const FIXTURE_V1_MINIMUM_SAMPLE_STD_DEV = Math.sqrt(8);

const DAY_MS = 24 * 60 * 60 * 1000;

/** Builds a daily observation series starting at `startIso`. */
export function fixtureHistory(
  indicator: Phase1Indicator,
  values: readonly number[],
  startIso = "2026-08-01T00:00:00Z",
  featureId = FIXTURE_FEATURE_ID,
): ObservationSample[] {
  const start = Date.parse(startIso);
  return values.map((value, index) => ({
    indicator,
    featureId,
    value,
    observedAt: new Date(start + index * DAY_MS).toISOString(),
  }));
}

/** Builds a current persisted observation. */
export function fixtureCurrent(
  indicator: Phase1Indicator,
  value: number,
  observationId = `obs-${indicator}-1`,
  observedAt = "2026-09-14T00:00:00Z",
  featureId = FIXTURE_FEATURE_ID,
): CurrentObservation {
  return { indicator, featureId, value, observedAt, observationId };
}

/** FIXTURE rule used only to exercise an operator; not an approved threshold. */
export function fixtureRule(options: {
  ruleId?: string;
  indicator: Phase1Indicator;
  threshold?: number;
  operator?: AlertRule["operator"];
  severity?: AlertRule["severity"];
  enabled?: boolean;
}): AlertRule {
  return {
    ruleId: options.ruleId ?? `rule-${options.indicator}`,
    indicator: options.indicator,
    operator: options.operator ?? "deviation_above",
    threshold: options.threshold ?? 2,
    severity: options.severity ?? "moderate",
    enabled: options.enabled ?? true,
  };
}

/** Wraps a fixture value for configuration. */
function fixtureValue<T>(value: T): ConfigValue<T> {
  return configured(value);
}

/**
 * Builds an alert configuration using fixture parameters.
 *
 * Fields that a test does not need remain explicitly undecided, which mirrors
 * the real configuration state and keeps undecided values from looking settled.
 */
export function fixtureConfig(
  options: {
    rules?: Partial<Record<Phase1Indicator, readonly AlertRule[]>>;
    enabled?: Partial<Record<Phase1Indicator, boolean>>;
    parameters?: BaselineParameters;
    directions?: Partial<Record<Phase1Indicator, IndicatorDirection>>;
    moderateThreshold?: number;
    highThreshold?: number;
    /** Primary method; defaults to rolling so the mechanics tests exercise it. */
    baselineMethod?: BaselineMethod;
    fallbackBaselineMethod?: BaselineMethod | null;
    /** Quality attributed to a fallback baseline; V1.1 default `fallback`. */
    fallbackQuality?: BaselineQuality;
    seasonalMonthSpanYears?: number;
    seasonalMinimumSampleCount?: number;
  } = {},
): AlertConfiguration {
  const parameters = options.parameters ?? FIXTURE_BASELINE_PARAMETERS;
  const rulesFor = (indicator: Phase1Indicator) => options.rules?.[indicator] ?? [];
  const directionFor = (indicator: Phase1Indicator) => {
    const direction = options.directions?.[indicator];
    return direction === undefined ? FIXTURE_DIRECTION : direction;
  };
  const indicatorConfig = (indicator: Phase1Indicator) => ({
    indicator,
    enabled: options.enabled?.[indicator] ?? true,
    direction: fixtureValue(directionFor(indicator)),
    rules: rulesFor(indicator),
  });

  return {
    baseline: {
      statistic: fixtureValue(parameters.statistic),
      method: fixtureValue(options.baselineMethod ?? "rolling_window"),
      fallbackMethod: fixtureValue(options.fallbackBaselineMethod ?? null),
      fallbackQuality: fixtureValue(options.fallbackQuality ?? "fallback"),
      seasonalMonthSpanYears: fixtureValue(
        options.seasonalMonthSpanYears ?? FIXTURE_SEASONAL_MONTH_SPAN_YEARS,
      ),
      seasonalMinimumSampleCount: fixtureValue(
        options.seasonalMinimumSampleCount ?? FIXTURE_SEASONAL_MINIMUM_SAMPLES,
      ),
      windowDays: fixtureValue(parameters.windowDays),
      minimumSampleCount: fixtureValue(parameters.minimumSampleCount),
      varianceBasis: fixtureValue(parameters.varianceBasis),
      normalRangeMultiplier: fixtureValue(parameters.normalRangeMultiplier),
      recalculationFrequency: requiresApproval<string>(),
      qualityEligibility: requiresApproval<string>(),
    },
    thresholds: {
      moderate: fixtureValue(options.moderateThreshold ?? 2),
      high: fixtureValue(options.highThreshold ?? 3),
    },
    indicators: {
      turbidity: indicatorConfig("turbidity"),
      chlorophyll: indicatorConfig("chlorophyll"),
      water_extent: indicatorConfig("water_extent"),
    },
    phase2: [
      { indicator: "coliform", enabled: false, phase: 2, note: "fixture" },
      { indicator: "dissolved_oxygen", enabled: false, phase: 2, note: "fixture" },
      { indicator: "salinity", enabled: false, phase: 2, note: "fixture" },
    ],
  };
}
