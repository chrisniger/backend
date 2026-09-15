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
  BaselineParameters,
  CurrentObservation,
  IndicatorDirection,
  ObservationSample,
  Phase1Indicator,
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
