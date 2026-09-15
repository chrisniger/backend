/**
 * BE-5 configuration shape, V1 defaults and approval markers.
 *
 * `docs/BE-5_BASELINE_AND_ALERT_V1.md` §13 requires the V1 values to be
 * configuration rather than scattered hard-coded numbers, and §18 confirms the
 * five baseline/threshold defaults. Those values live here as named constants
 * assembled into {@link BE5_V1_CONFIG}, so changing them is a configuration
 * edit and never a rewrite of the baseline or rule algorithms.
 *
 * A parameter that is genuinely still undecided is carried as a
 * {@link ConfigValue} reporting `requires_approval` rather than being given a
 * placeholder number, and the calculators refuse to compute from it.
 */

import type {
  AlertRule,
  BaselineParameters,
  BaselineStatistic,
  IndicatorDirection,
  Phase1Indicator,
  Phase2Indicator,
  VarianceBasis,
} from "./domain.ts";
import { PHASE1_INDICATORS, PHASE2_INDICATORS } from "./domain.ts";

/**
 * A configuration value that is either approved and usable or explicitly still
 * pending. There is no third "default" state, which is what keeps undecided
 * values from leaking into a calculation.
 */
export type ConfigValue<T> =
  | { readonly status: "requires_approval" }
  | { readonly status: "configured"; readonly value: T };

/** Marks a parameter as awaiting a decision. */
export function requiresApproval<T>(): ConfigValue<T> {
  return { status: "requires_approval" };
}

/** Marks a parameter as decided and usable. */
export function configured<T>(value: T): ConfigValue<T> {
  return { status: "configured", value };
}

export function isConfigured<T>(
  config: ConfigValue<T>,
): config is { readonly status: "configured"; readonly value: T } {
  return config.status === "configured";
}

/**
 * V1 baseline window: the previous 90 calendar days relative to the current
 * observation (V1 §4). A calendar window, not an observation count.
 */
export const V1_BASELINE_WINDOW_DAYS = 90;

/** V1 minimum valid historical observations inside the window (V1 §4). */
export const V1_MINIMUM_SAMPLE_COUNT = 6;

/** V1 baseline statistic (V1 §4). */
export const V1_BASELINE_STATISTIC: BaselineStatistic = "mean";

/** V1 variability basis (V1 §4). */
export const V1_VARIANCE_BASIS: VarianceBasis = "sample";

/** Multiplier behind the V1 reference range `mean ± 2 × std_dev` (V1 §5). */
export const V1_NORMAL_RANGE_MULTIPLIER = 2;

/**
 * V1 Moderate deviation threshold (V1 §7), aligning with the live
 * `alert_z_moderate` field. The value is consumed from configuration; it is
 * not repeated inside the rule engine.
 */
export const V1_MODERATE_THRESHOLD = 2.0;

/** V1 High deviation threshold (V1 §7), aligning with the live `alert_z_high` field. */
export const V1_HIGH_THRESHOLD = 3.0;

/**
 * Adverse-movement direction for the three Phase 1 indicators.
 *
 * Turbidity/NDTI and chlorophyll/NDCI: rising above the historical baseline is
 * adverse. The water extent/NDWI sign is a **V1 engineering interpretation for
 * the Vembanad flood/storm-risk use case** — an increase in NDWI-derived water
 * extent above the historical baseline is treated as the adverse direction.
 *
 * This is a pilot alerting convention, not a universal environmental claim:
 * NDWI water extent responds to tide, inflow and seasonal inundation, so a
 * rise is not inherently adverse in every context. It resolves the direction
 * left open by V1 §6 and stays fully configurable per indicator, so a
 * hydrologist can invert it (or disable the indicator) without any code change.
 */
export const V1_INDICATOR_DIRECTIONS: Partial<Record<Phase1Indicator, IndicatorDirection>> = {
  turbidity: 1,
  chlorophyll: 1,
  water_extent: 1,
};

export interface BaselineConfiguration {
  readonly statistic: ConfigValue<BaselineStatistic>;
  /** Rolling history length in days (`baseline_window_days`). */
  readonly windowDays: ConfigValue<number>;
  /** Minimum valid observations (`minimum_samples`). */
  readonly minimumSampleCount: ConfigValue<number>;
  readonly varianceBasis: ConfigValue<VarianceBasis>;
  /** Multiplier behind the reference range. */
  readonly normalRangeMultiplier: ConfigValue<number>;
  /**
   * How often baselines are refreshed. V1 §4 recalculates on every evaluation,
   * so scheduling remains DO-3 scope and is recorded but not acted on here.
   */
  readonly recalculationFrequency: ConfigValue<string>;
  /** Additional data-quality eligibility rule, beyond numeric usability. */
  readonly qualityEligibility: ConfigValue<string>;
}

/** Moderate and High deviation thresholds, both configurable (V1 §7, §13). */
export interface AlertThresholds {
  readonly moderate: ConfigValue<number>;
  readonly high: ConfigValue<number>;
}

export interface IndicatorConfiguration {
  readonly indicator: Phase1Indicator;
  /** Indicator enabled for Phase 1 (`indicator_enabled`). */
  readonly enabled: boolean;
  /** Adverse-movement direction (`indicator_direction`). */
  readonly direction: ConfigValue<IndicatorDirection>;
  /**
   * Configured rules for this indicator. V1 ships the Moderate and High band
   * rules; an empty list means no alert can fire for this indicator.
   */
  readonly rules: readonly AlertRule[];
}

/**
 * A Phase 2 indicator placeholder.
 *
 * These are deliberately inert configuration rather than commented-out logic:
 * Phase 2 can supply a real rule set behind the same interface once ground
 * sensors exist. No satellite-derived estimate may be substituted meanwhile.
 */
export interface Phase2IndicatorPlaceholder {
  readonly indicator: Phase2Indicator;
  readonly enabled: false;
  readonly phase: 2;
  readonly note: string;
}

export interface AlertConfiguration {
  readonly baseline: BaselineConfiguration;
  readonly thresholds: AlertThresholds;
  readonly indicators: Readonly<Record<Phase1Indicator, IndicatorConfiguration>>;
  readonly phase2: readonly Phase2IndicatorPlaceholder[];
}

/** Naive configuration values, used to build the shipped configurations. */
export interface AlertConfigInput {
  readonly windowDays: ConfigValue<number>;
  readonly minimumSampleCount: ConfigValue<number>;
  readonly normalRangeMultiplier: ConfigValue<number>;
  readonly thresholds: AlertThresholds;
  readonly directions: Partial<Record<Phase1Indicator, ConfigValue<IndicatorDirection>>>;
  readonly enabled: Partial<Record<Phase1Indicator, boolean>>;
  /**
   * Extra or replacement rules per indicator. Absent entries receive no rules,
   * which is what makes an unconfigured deployment alert-free by default.
   */
  readonly rules: Partial<Record<Phase1Indicator, readonly AlertRule[]>>;
}

/**
 * Builds the single Moderate rule and single High rule for one indicator.
 *
 * Both use `deviation_above`, whose comparison is inclusive, so a score of
 * exactly `2.0` is Moderate and exactly `3.0` is High (V1 §7). Because the
 * evaluator emits at most one alert per indicator per observation, a score
 * above `3.0` produces one High alert rather than a Moderate *and* a High.
 */
export function v1BandRules(
  indicator: Phase1Indicator,
  thresholds: { readonly moderate: number; readonly high: number },
): readonly AlertRule[] {
  return [
    {
      ruleId: `${indicator}-v1-moderate`,
      indicator,
      operator: "deviation_above",
      threshold: thresholds.moderate,
      severity: "moderate",
      enabled: true,
      description: `${indicator} deviation score at or above the Moderate threshold`,
    },
    {
      ruleId: `${indicator}-v1-high`,
      indicator,
      operator: "deviation_above",
      threshold: thresholds.high,
      severity: "high",
      enabled: true,
      description: `${indicator} deviation score at or above the High threshold`,
    },
  ];
}

/** Assembles an {@link AlertConfiguration} from inputs, without applying defaults. */
export function buildAlertConfiguration(input: AlertConfigInput): AlertConfiguration {
  const indicatorConfig = (indicator: Phase1Indicator): IndicatorConfiguration => ({
    indicator,
    enabled: input.enabled[indicator] ?? true,
    direction: input.directions[indicator] ?? requiresApproval<IndicatorDirection>(),
    rules: input.rules[indicator] ?? [],
  });

  return {
    baseline: {
      statistic: configured(V1_BASELINE_STATISTIC),
      windowDays: input.windowDays,
      minimumSampleCount: input.minimumSampleCount,
      varianceBasis: configured(V1_VARIANCE_BASIS),
      normalRangeMultiplier: input.normalRangeMultiplier,
      recalculationFrequency: requiresApproval<string>(),
      qualityEligibility: requiresApproval<string>(),
    },
    thresholds: input.thresholds,
    indicators: {
      turbidity: indicatorConfig("turbidity"),
      chlorophyll: indicatorConfig("chlorophyll"),
      water_extent: indicatorConfig("water_extent"),
    },
    phase2: PHASE2_INDICATORS.map((indicator) => ({
      indicator,
      enabled: false as const,
      phase: 2 as const,
      note: "Requires ground sensors; Phase 2. No satellite-derived estimate is permitted.",
    })),
  };
}

/** Overrides applied on top of the V1 engineering defaults. */
export interface V1ConfigOverrides {
  readonly windowDays?: number;
  readonly minimumSampleCount?: number;
  readonly normalRangeMultiplier?: number;
  readonly moderateThreshold?: number;
  readonly highThreshold?: number;
  readonly directions?: Partial<Record<Phase1Indicator, IndicatorDirection>>;
  readonly enabled?: Partial<Record<Phase1Indicator, boolean>>;
  readonly rules?: Partial<Record<Phase1Indicator, readonly AlertRule[]>>;
}

/**
 * Builds the V1 configuration from V1 defaults plus optional overrides.
 *
 * The defaults are the confirmed V1 engineering values (V1 §18). They are
 * pilot defaults rather than scientifically calibrated environmental limits,
 * which is precisely why every one of them can be replaced through this
 * function without touching the calculation or rule code.
 */
export function buildV1Config(overrides: V1ConfigOverrides = {}): AlertConfiguration {
  const moderate = overrides.moderateThreshold ?? V1_MODERATE_THRESHOLD;
  const high = overrides.highThreshold ?? V1_HIGH_THRESHOLD;

  const directions: Partial<Record<Phase1Indicator, ConfigValue<IndicatorDirection>>> = {};
  for (const indicator of PHASE1_INDICATORS) {
    const direction = overrides.directions?.[indicator] ?? V1_INDICATOR_DIRECTIONS[indicator];
    directions[indicator] =
      direction === undefined
        ? requiresApproval<IndicatorDirection>()
        : configured(direction);
  }

  const rules: Partial<Record<Phase1Indicator, readonly AlertRule[]>> = {};
  for (const indicator of PHASE1_INDICATORS) {
    rules[indicator] =
      overrides.rules?.[indicator] ?? v1BandRules(indicator, { moderate, high });
  }

  return buildAlertConfiguration({
    windowDays: configured(overrides.windowDays ?? V1_BASELINE_WINDOW_DAYS),
    minimumSampleCount: configured(overrides.minimumSampleCount ?? V1_MINIMUM_SAMPLE_COUNT),
    normalRangeMultiplier: configured(overrides.normalRangeMultiplier ?? V1_NORMAL_RANGE_MULTIPLIER),
    thresholds: { moderate: configured(moderate), high: configured(high) },
    directions,
    enabled: overrides.enabled ?? {},
    rules,
  });
}

/**
 * The V1 configuration as shipped.
 *
 * It resolves every V1 §18 default plus the three indicator directions,
 * including the V1 flood/storm-risk interpretation of the water extent sign
 * documented on {@link V1_INDICATOR_DIRECTIONS}.
 */
export const BE5_V1_CONFIG: AlertConfiguration = buildV1Config();

/**
 * A configuration with no approved baseline parameters.
 *
 * Used to prove that an undecided deployment reports `configuration_incomplete`
 * rather than computing a baseline from substitute numbers.
 */
export const BE5_CONFIG_UNCONFIGURED: AlertConfiguration = buildAlertConfiguration({
  windowDays: requiresApproval<number>(),
  minimumSampleCount: requiresApproval<number>(),
  normalRangeMultiplier: requiresApproval<number>(),
  thresholds: {
    moderate: requiresApproval<number>(),
    high: requiresApproval<number>(),
  },
  directions: {},
  enabled: {},
  rules: {},
});

/**
 * Builds calculator parameters from configuration.
 *
 * Returns `null` while any required parameter is undecided so the caller
 * reports `configuration_incomplete` instead of computing with a substitute
 * value.
 */
export function resolveBaselineParameters(
  config: BaselineConfiguration,
): BaselineParameters | null {
  const { statistic, windowDays, minimumSampleCount, varianceBasis, normalRangeMultiplier } =
    config;
  if (
    !isConfigured(statistic) ||
    !isConfigured(windowDays) ||
    !isConfigured(minimumSampleCount) ||
    !isConfigured(varianceBasis) ||
    !isConfigured(normalRangeMultiplier)
  ) {
    return null;
  }

  return {
    statistic: statistic.value,
    windowDays: windowDays.value,
    minimumSampleCount: minimumSampleCount.value,
    varianceBasis: varianceBasis.value,
    normalRangeMultiplier: normalRangeMultiplier.value,
  };
}

/** Resolved Moderate/High thresholds, or `null` while either is undecided. */
export function resolveThresholds(
  config: AlertThresholds,
): { readonly moderate: number; readonly high: number } | null {
  if (!isConfigured(config.moderate) || !isConfigured(config.high)) return null;
  if (!Number.isFinite(config.moderate.value) || !Number.isFinite(config.high.value)) return null;

  return { moderate: config.moderate.value, high: config.high.value };
}

/** Lists every Phase 1 indicator the configuration knows about, in a stable order. */
export function configuredPhase1Indicators(
  config: AlertConfiguration,
): readonly Phase1Indicator[] {
  return PHASE1_INDICATORS.filter((indicator) => config.indicators[indicator] !== undefined);
}
