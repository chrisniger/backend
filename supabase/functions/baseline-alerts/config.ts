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
  BaselineMethod,
  BaselineParameters,
  BaselineQuality,
  BaselineStatistic,
  IndicatorDirection,
  Phase1Indicator,
  Phase2Indicator,
  SeasonalParameters,
  VarianceBasis,
} from "./domain.ts";
import { PHASE1_INDICATORS, PHASE2_INDICATORS } from "./domain.ts";
import {
  normalizeBaselineMethodPolicy,
  type BaselineMethodPolicy,
} from "./baseline-method.ts";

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

/**
 * V1.1 primary baseline method (V1.1 addendum: seasonal monthly baseline).
 *
 * Vembanad is monsoon driven, so a 90-day rolling window blends pre-monsoon and
 * monsoon conditions and can soften a real pollution spike or fire a false
 * alert as conditions return to normal. Same-calendar-month history is now the
 * primary Vembanad method.
 */
export const V1_1_PRIMARY_BASELINE_METHOD: BaselineMethod = "seasonal_monthly";

/**
 * V1.1 fallback baseline method (the retained V1 rolling window).
 *
 * It is used only for a feature/zone with no seasonal history yet — a zone
 * added later, or a future region such as the Arabian Sea corridor. It is not
 * used for Vembanad's three indicators while seasonal history exists.
 */
export const V1_1_FALLBACK_BASELINE_METHOD: BaselineMethod = "rolling_window";

/**
 * V1.1 quality attributed to a fallback baseline.
 *
 * V1.1 names this `baseline_quality = fallback` and disables alerting for it: a
 * fallback reading gets a provisional deviation result, not an alert. It
 * replaces the earlier "reduced confidence" wording, which collided with the
 * retired Confidence Score concept.
 */
export const V1_1_FALLBACK_BASELINE_QUALITY: BaselineQuality = "fallback";

/**
 * V1.1 seasonal span: previous same-calendar-month periods to draw on.
 *
 * Confirmed by the team: **3 years**. An evaluated September 2026 therefore
 * draws on September 2023, 2024 and 2025, excluding the evaluation year's own
 * month from its own baseline. It stays configurable, but the confirmed value
 * is 3.
 */
export const V1_1_SEASONAL_MONTH_SPAN_YEARS = 3;

/**
 * V1.1 minimum valid same-month observations for a seasonal baseline.
 *
 * **This is the one BE-5 decision still open.** The 3-year span says how far
 * back to look, not how much valid data must be found: three years of cloud
 * cover could leave only three usable September scenes.
 *
 * It is therefore explicit, overridable configuration
 * (`BE5_SEASONAL_MINIMUM_SAMPLES`), defaulted to the existing project-wide V1
 * minimum rather than to a newly invented scientific threshold. Ask the team
 * lead whether that carried-over minimum (or a different one, counted in
 * observations rather than year aggregates) should apply. Whatever the answer,
 * only this value changes.
 */
export const V1_1_SEASONAL_MINIMUM_SAMPLE_COUNT = V1_MINIMUM_SAMPLE_COUNT;

export interface BaselineConfiguration {
  readonly statistic: ConfigValue<BaselineStatistic>;
  /**
   * Primary baseline method (`baseline_method`). V1.1 default:
   * `seasonal_monthly`.
   */
  readonly method: ConfigValue<BaselineMethod>;
  /**
   * Fallback baseline method (`fallback_baseline_method`), or `null` when none.
   * V1.1 default: `rolling_window`, applied only when the primary method finds
   * no seasonal history.
   */
  readonly fallbackMethod: ConfigValue<BaselineMethod | null>;
  /** `baseline_quality` attributed to a baseline the fallback method produced. */
  readonly fallbackQuality: ConfigValue<BaselineQuality>;
  /**
   * Seasonal span in years (`seasonal_month_span_years`). Required by the
   * seasonal method; undecided means no seasonal baseline may be produced.
   */
  readonly seasonalMonthSpanYears: ConfigValue<number>;
  /**
   * Minimum valid same-month observations for a seasonal baseline
   * (`seasonal_minimum_samples`). Required by the seasonal method, and still an
   * open BE-5 item; see {@link V1_1_SEASONAL_MINIMUM_SAMPLE_COUNT}.
   */
  readonly seasonalMinimumSampleCount: ConfigValue<number>;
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
  readonly method: ConfigValue<BaselineMethod>;
  readonly fallbackMethod: ConfigValue<BaselineMethod | null>;
  readonly fallbackQuality: ConfigValue<BaselineQuality>;
  readonly seasonalMonthSpanYears: ConfigValue<number>;
  readonly seasonalMinimumSampleCount: ConfigValue<number>;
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
      method: input.method,
      fallbackMethod: input.fallbackMethod,
      fallbackQuality: input.fallbackQuality,
      seasonalMonthSpanYears: input.seasonalMonthSpanYears,
      seasonalMinimumSampleCount: input.seasonalMinimumSampleCount,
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
  /** Primary method. Omit to keep the V1.1 seasonal primary. */
  readonly baselineMethod?: BaselineMethod;
  /**
   * Fallback method, or `null` for none. Omit to keep the V1.1 rolling
   * fallback; a fallback equal to the primary is normalized to `null`.
   */
  readonly fallbackBaselineMethod?: BaselineMethod | null;
  readonly fallbackQuality?: BaselineQuality;
  readonly seasonalMonthSpanYears?: number;
  readonly seasonalMinimumSampleCount?: number;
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
 * Builds the current (V1.1) configuration from defaults plus optional overrides.
 *
 * The defaults are the confirmed V1 engineering values (V1 §18) plus the V1.1
 * baseline-method defaults: `seasonal_monthly` as primary with a 3-year
 * same-month span, `rolling_window` as the fallback for a zone with no seasonal
 * history yet, and `baseline_quality = fallback` (alerting off) on any fallback
 * reading. They are pilot defaults rather than scientifically calibrated
 * environmental limits, which is precisely why every one of them can be
 * replaced through this function without touching the calculation or rule code.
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

  const primary = overrides.baselineMethod ?? V1_1_PRIMARY_BASELINE_METHOD;
  let fallback =
    overrides.fallbackBaselineMethod === undefined
      ? V1_1_FALLBACK_BASELINE_METHOD
      : overrides.fallbackBaselineMethod;
  // A method cannot fall back to itself; store `null` so the configuration is
  // honest instead of claiming a fallback that could never apply.
  if (fallback === primary) fallback = null;

  return buildAlertConfiguration({
    method: configured(primary),
    fallbackMethod: configured(fallback),
    fallbackQuality: configured(
      overrides.fallbackQuality ?? V1_1_FALLBACK_BASELINE_QUALITY,
    ),
    seasonalMonthSpanYears: configured(
      overrides.seasonalMonthSpanYears ?? V1_1_SEASONAL_MONTH_SPAN_YEARS,
    ),
    seasonalMinimumSampleCount: configured(
      overrides.seasonalMinimumSampleCount ?? V1_1_SEASONAL_MINIMUM_SAMPLE_COUNT,
    ),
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
  method: requiresApproval<BaselineMethod>(),
  fallbackMethod: requiresApproval<BaselineMethod | null>(),
  fallbackQuality: requiresApproval<BaselineQuality>(),
  seasonalMonthSpanYears: requiresApproval<number>(),
  seasonalMinimumSampleCount: requiresApproval<number>(),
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

/**
 * Builds the resolved V1.1 method policy, or `null` while any part is undecided.
 *
 * A fallback equal to the primary is normalized to no fallback rather than
 * being silently relabelled as a fallback.
 */
export function resolveBaselineMethodPolicy(
  config: BaselineConfiguration,
): BaselineMethodPolicy | null {
  if (
    !isConfigured(config.method) ||
    !isConfigured(config.fallbackMethod) ||
    !isConfigured(config.fallbackQuality)
  ) {
    return null;
  }

  return normalizeBaselineMethodPolicy({
    primary: config.method.value,
    fallback: config.fallbackMethod.value,
    fallbackQuality: config.fallbackQuality.value,
  });
}

/**
 * Builds the resolved seasonal parameters, or `null` while undecided/invalid.
 *
 * The aggregation rule is *not* here: it is the shipped strategy in
 * `seasonal-baseline.ts`, overridable through the estimator port.
 */
export function resolveSeasonalParameters(
  config: BaselineConfiguration,
): SeasonalParameters | null {
  const {
    seasonalMonthSpanYears,
    seasonalMinimumSampleCount,
    varianceBasis,
    normalRangeMultiplier,
  } = config;
  if (
    !isConfigured(seasonalMonthSpanYears) ||
    !isConfigured(seasonalMinimumSampleCount) ||
    !isConfigured(varianceBasis) ||
    !isConfigured(normalRangeMultiplier)
  ) {
    return null;
  }

  const span = seasonalMonthSpanYears.value;
  if (!Number.isInteger(span) || span < 1) return null;

  const minimumSampleCount = seasonalMinimumSampleCount.value;
  // Sample variance divides by n-1, so a minimum below two could never yield a
  // standard deviation; that is arithmetic, not a scientific threshold.
  if (!Number.isInteger(minimumSampleCount) || minimumSampleCount < 2) return null;

  if (!Number.isFinite(normalRangeMultiplier.value) || normalRangeMultiplier.value < 0) {
    return null;
  }

  return {
    monthSpanYears: span,
    minimumSampleCount,
    varianceBasis: varianceBasis.value,
    normalRangeMultiplier: normalRangeMultiplier.value,
  };
}

/**
 * Observation lookback, in days, a run must read for the primary method.
 *
 * Rolling reads exactly its configured window. Seasonal deliberately
 * over-fetches: the seasonal filter narrows to one calendar month, but the
 * query must still reach past every contributing year, including leap years.
 * Returns `null` when the policy or the primary method's parameters are
 * undecided, so the run fails configuration instead of reading a guessed span.
 */
export function resolveBaselineLookbackDays(config: BaselineConfiguration): number | null {
  const policy = resolveBaselineMethodPolicy(config);
  if (policy === null) return null;

  if (policy.primary === "rolling_window") {
    const parameters = resolveBaselineParameters(config);
    return parameters === null ? null : parameters.windowDays;
  }

  const seasonal = resolveSeasonalParameters(config);
  if (seasonal === null) return null;
  return (seasonal.monthSpanYears + 1) * 366;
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
