/**
 * Schema-independent domain types for the BE-5 baseline and alert boundary.
 *
 * These types describe baselines, deviation scores, alert candidates and
 * unavailable states without assuming any table, column, enum or uniqueness
 * constraint. The confirmed BE-2 baseline/alert schema has not been published,
 * so BE-5 keeps its calculations independent of it and an adapter will map
 * these results once that schema exists.
 *
 * Scope and terminology follow `docs/BE-5_BASELINE_AND_ALERT_V1.md`.
 */

/**
 * Phase 1 indicators. These are the three the satellite pipeline produces.
 *
 * The water-related Phase 1 indicator is water extent (NDWI). It is not water
 * level: water level requires a separate confirmed hydrometric/elevation
 * source, so it must never be derived from, or relabeled as, water extent.
 */
export const PHASE1_INDICATORS = ["turbidity", "chlorophyll", "water_extent"] as const;
export type Phase1Indicator = (typeof PHASE1_INDICATORS)[number];

/**
 * Phase 2 indicators. Ground sensors do not exist yet and no satellite
 * estimate may be substituted for them, so these stay configuration-only with
 * alert logic disabled.
 */
export const PHASE2_INDICATORS = ["coliform", "dissolved_oxygen", "salinity"] as const;
export type Phase2Indicator = (typeof PHASE2_INDICATORS)[number];

export type IndicatorKey = Phase1Indicator | Phase2Indicator;

/**
 * Which way an indicator must move to be adverse.
 *
 * The alert engine normalizes direction so that a *higher* `deviation_score`
 * always means movement in the adverse direction:
 *
 * ```text
 * deviation_score = direction × z
 * ```
 *
 * `1` means an upward reading is adverse, `-1` means a downward reading is
 * adverse. Direction is configuration (V1 specification §6) and is never
 * embedded in the calculation code.
 */
export type IndicatorDirection = 1 | -1;

/**
 * Why a baseline, deviation score or alert was not produced.
 *
 * These states are deliberately distinct from a healthy result. Missing or
 * unusable input must surface as one of these reasons rather than as zero, a
 * stale value or a fabricated alert.
 */
export type UnavailableReason =
  /** A production parameter needed for the calculation is still unapproved. */
  | "configuration_incomplete"
  /** Fewer eligible historical observations than the configured minimum. */
  | "insufficient_history"
  /**
   * The primary seasonal method found no eligible same-calendar-month history
   * for this indicator/feature.
   *
   * This is the only condition that permits the configured fallback method
   * (V1.1 addendum: rolling is retained for a zone/region with no history
   * yet), so it is reported distinctly from a merely thin history.
   */
  | "no_seasonal_history"
  /**
   * The seasonal method found eligible same-month history but too little of it
   * to report a baseline.
   *
   * Deliberately distinct from `no_seasonal_history`: a thin seasonal history
   * does **not** permit the fallback method, because falling back would evaluate
   * the pilot with a method nobody selected. Only the complete absence of
   * seasonal history does that.
   */
  | "insufficient_seasonal_history"
  /**
   * An injected seasonal strategy could not resolve its inputs.
   *
   * The shipped strategy (`sameMonthObservationsEstimator`) never reports this:
   * V1.1's aggregation rule is confirmed. It remains in the contract so a
   * strategy that is waiting on a future rule decision can refuse honestly
   * instead of guessing. Like a thin history, it never triggers the fallback.
   */
  | "seasonal_aggregation_unresolved"
  /** No current BE-4 observation exists for this indicator. */
  | "missing_observation"
  /** A supplied value was not a finite number. */
  | "invalid_numeric_value"
  /** The baseline has no spread, so the configured deviation method cannot divide. */
  | "zero_variance"
  /** A baseline was required but could not be established. */
  | "baseline_unavailable"
  /** The deviation score could not be derived from the available inputs. */
  | "deviation_not_calculable"
  /** The indicator is switched off in configuration. */
  | "indicator_disabled"
  /** The rule is switched off in configuration. */
  | "rule_disabled"
  /**
   * The rule is enabled, but the reading was scored against a fallback
   * baseline, so no environmental alert may be raised for it.
   *
   * V1.1: a fallback baseline may still produce a provisional deviation result,
   * but alerts are disabled while the fallback method is in use. The deviation
   * score is reported; the alert is not.
   */
  | "fallback_alerts_disabled"
  /**
   * The rule breached its threshold but a higher-severity rule for the same
   * observation already produced the single alert V1 allows for that indicator.
   */
  | "outranked_by_higher_severity";

/**
 * A single historical or current indicator reading.
 *
 * `featureId` is the `feature_id` monitoring feature (V1 §4: a baseline is
 * calculated per `property_key + feature_id`), so readings from two different
 * features of the same indicator are never pooled into one baseline.
 */
export interface ObservationSample {
  readonly indicator: Phase1Indicator;
  readonly featureId: string;
  readonly value: number;
  /** Provider UTC instant of the measurement; used for windowing and ordering. */
  readonly observedAt: string;
  /**
   * Persisted row identifier, when the observation has one.
   *
   * Carried so a baseline can exclude the exact current observation from its
   * own history (V1 §4) instead of relying on timestamp comparison alone.
   */
  readonly observationId?: string;
}

/**
 * A current, already-persisted BE-4 observation offered to the alert engine.
 *
 * `observationId` is the persisted row identifier. Duplicate-alert protection
 * has to key off a stable observation identity rather than the measurement
 * timestamp alone, so the id is required here.
 */
export interface CurrentObservation extends ObservationSample {
  readonly observationId: string;
}

/**
 * Statistical basis used for the baseline's variability measure.
 *
 * V1 fixes this to the sample standard deviation (`variance_basis = sample`,
 * V1 §4), but it stays an explicit parameter rather than a silent convention:
 * the two bases produce different baselines, so a deployment cannot switch
 * formula by accident.
 */
export type VarianceBasis = "sample" | "population";

/**
 * Baseline statistic. V1 §4 specifies the rolling arithmetic mean
 * (`baseline_statistic = mean`), paired with a standard deviation.
 */
export type BaselineStatistic = "mean";

/**
 * How a baseline's historical condition is assembled.
 *
 * V1.1 makes `seasonal_monthly` the **primary** Vembanad method: each
 * indicator is judged against the same calendar month in previous years rather
 * than against a window that blends pre-monsoon and monsoon conditions. The
 * V1 `rolling_window` method is **not removed**; it is retained as the
 * fallback for a feature/zone with no seasonal history yet.
 *
 * This is the *calculation* identity, which is what configuration selects. The
 * name reported alongside a result is {@link ReportedBaselineMethod}, because a
 * rolling baseline serving as the fallback is reported as `rolling_fallback`.
 */
export type BaselineMethod = "seasonal_monthly" | "rolling_window";

/** Every supported baseline method, in a stable order. */
export const BASELINE_METHODS = ["seasonal_monthly", "rolling_window"] as const;

/**
 * V1.1 `baseline_quality`: how much confidence a baseline carries.
 *
 * - `standard` — produced by the configured primary method (seasonal);
 * - `fallback` — produced by the configured fallback method because the
 *   feature/zone has no seasonal history yet. A fallback baseline is scored
 *   provisionally and **must not raise environmental alerts**.
 *
 * This replaces the earlier "reduced confidence" flag. It is deliberately a
 * quality/provenance label rather than a score, so it cannot be confused with
 * the project's retired Confidence Score terminology.
 */
export type BaselineQuality = "standard" | "fallback";

/** Every baseline quality, in a stable order. */
export const BASELINE_QUALITIES = ["standard", "fallback"] as const;

/**
 * `baseline_method` as reported in the V1.1 output contract.
 *
 * `rolling_fallback` is the reported name of the retained rolling method when
 * it scored a fallback baseline, matching the V1.1 decision to name the method
 * by the role it played rather than the window it used.
 *
 * `rolling_window` remains representable because an operator *may* configure
 * the rolling method as the primary method (non-Vembanad or test setups); then
 * it is that configuration's primary result, reported under its own name.
 */
export type ReportedBaselineMethod = BaselineMethod | "rolling_fallback";

/**
 * Per-indicator baseline provenance reported by an alert run.
 *
 * V1.1 replaces the "reduced confidence" list with explicit method/quality
 * metadata, so a dashboard or BE-6 read path can say which method scored a
 * reading and whether alerting was enabled for it.
 */
export interface BaselineProvenance {
  readonly indicator: Phase1Indicator;
  /** `baseline_method`: `seasonal_monthly`, `rolling_fallback` (or `rolling_window`). */
  readonly method: ReportedBaselineMethod;
  /** `baseline_quality`: `standard` or `fallback`. */
  readonly quality: BaselineQuality;
  /** False for a fallback baseline: it is scored provisionally and never alerts. */
  readonly alertsEnabled: boolean;
}

/**
 * Parameters a baseline calculation needs.
 *
 * Every field here is a production parameter. Callers supply them from
 * configuration; no default is applied anywhere in the calculator, so an
 * unapproved value can never be assumed.
 */
export interface BaselineParameters {
  readonly statistic: BaselineStatistic;
  /** Rolling history length in days, counted back from the request's `windowEnd`. */
  readonly windowDays: number;
  /** Minimum eligible observations before a baseline may be reported. */
  readonly minimumSampleCount: number;
  readonly varianceBasis: VarianceBasis;
  /** Multiplier behind the reference normal range; V1 §5 sets it to 2. */
  readonly normalRangeMultiplier: number;
}

/**
 * Decides whether a historical observation may contribute to a baseline.
 *
 * V1 §4 requires missing, cloudy/no-data, NULL, non-finite and synthetic
 * readings to be excluded. The default rule rejects everything that cannot be
 * used arithmetically; an additional data-quality rule can be injected, and it
 * can only ever narrow the set further.
 */
export type QualityEligibility = (sample: ObservationSample) => boolean;

export interface BaselineRequest {
  readonly indicator: Phase1Indicator;
  /** The monitoring feature whose baseline is being calculated. */
  readonly featureId: string;
  /** Upper bound of the baseline window; also the evaluation instant. */
  readonly windowEnd: string;
  /** Historical observations; entries for other indicators or features are ignored. */
  readonly history: readonly ObservationSample[];
  readonly parameters: BaselineParameters;
  readonly isEligible?: QualityEligibility;
  /**
   * The observation currently being evaluated.
   *
   * V1 §4 requires the current observation to be excluded from the baseline it
   * is compared against, so the evaluator always passes it here.
   */
  readonly excludeObservationId?: string;
}

/** The reference normal range reported alongside a baseline (V1 §5). */
export interface ReferenceRange {
  readonly lowerBound: number;
  readonly upperBound: number;
}

/** A successfully calculated baseline. */
export interface BaselineValue {
  readonly baselineValue: number;
  readonly standardDeviation: number;
  readonly sampleCount: number;
  readonly periodStart: string;
  readonly periodEnd: string;
  /**
   * Reference range `baselineValue ± multiplier × standardDeviation`.
   *
   * V1 §5: explanatory only. The alert decision comes from the directional
   * deviation score and configured thresholds, not from this range.
   */
  readonly referenceRange: ReferenceRange;
  readonly referenceRangeMultiplier: number;
  /**
   * Which method produced this baseline.
   *
   * V1.1: `seasonal_monthly` is primary for Vembanad and `rolling_window` is
   * the fallback. Recording the method makes a fallback baseline traceable
   * instead of indistinguishable from a seasonal one.
   */
  readonly method: BaselineMethod;
  /**
   * Whether this baseline is a primary (`standard`) or fallback result.
   *
   * V1.1 `baseline_quality`. A `fallback` baseline is provisional: it is
   * reported with its deviation score, but alert generation is disabled for it.
   */
  readonly quality: BaselineQuality;
}

export type BaselineOutcome =
  | { readonly available: true; readonly baseline: BaselineValue }
  | { readonly available: false; readonly reason: UnavailableReason };

/**
 * Parameters for the V1.1 seasonal (month-of-year) baseline method.
 *
 * Every field is still configuration. `monthSpanYears` is the "2 to 3 years"
 * of same-month history the addendum describes; it stays a configurable
 * engineering default because the addendum itself leaves "is 2-3 years enough
 * history" as an open item.
 */
export interface SeasonalParameters {
  /** Number of previous same-calendar-month periods to draw on. */
  readonly monthSpanYears: number;
  /**
   * Minimum eligible same-month observations before a seasonal baseline may be
   * reported.
   *
   * The 3-year span says how far back to look, not how much valid data must be
   * found. The team has **not** yet confirmed which minimum applies to seasonal
   * history, so this is explicit configuration
   * (`BE5_SEASONAL_MINIMUM_SAMPLES`) with the existing project minimum carried
   * over as its default. It is not a new scientific threshold, and no
   * calculation here substitutes a value for it.
   */
  readonly minimumSampleCount: number;
  /** Variability basis handed to the seasonal estimator; V1 uses `sample`. */
  readonly varianceBasis: VarianceBasis;
  /** Multiplier behind the seasonal reference range `mean ± multiplier × sd`. */
  readonly normalRangeMultiplier: number;
}

/** One calendar year's eligible observations for the evaluated month. */
export interface SeasonalMonthGroup {
  readonly year: number;
  readonly samples: readonly ObservationSample[];
}

/**
 * Input to the seasonal aggregation strategy.
 *
 * V1.1's confirmed rule is: **all valid same-month scene observations across the
 * historical span**, not one monthly aggregate per year. That is what
 * {@link SeasonalAggregationInput.samples} carries — one flat, chronologically
 * ordered list spanning every contributing year.
 *
 * `years` supplies the same eligible observations grouped by calendar year.
 * The shipped strategy does not need it; it is retained so a reviewed strategy
 * change (or a different indicator family) can consume the grouped view without
 * re-opening the seasonal scope, deviation, rule or persistence modules.
 */
export interface SeasonalAggregationInput {
  readonly indicator: Phase1Indicator;
  readonly featureId: string;
  /** 1-12; the calendar month being evaluated. */
  readonly calendarMonth: number;
  readonly years: readonly SeasonalMonthGroup[];
  readonly samples: readonly ObservationSample[];
  readonly parameters: SeasonalParameters;
}

/**
 * Result of the seasonal aggregation strategy.
 *
 * `sampleCount` is reported by the strategy because the count differs between
 * the two candidate rules (observation count versus year-aggregate count).
 */
export type SeasonalAggregationOutcome =
  | {
      readonly resolved: true;
      readonly baselineValue: number;
      readonly standardDeviation: number;
      readonly sampleCount: number;
    }
  | { readonly resolved: false; readonly reason: UnavailableReason };

/**
 * Pluggable seasonal aggregation rule.
 *
 * The shipped rule is `sameMonthObservationsEstimator` (all valid same-month
 * observations across the span), so production needs no injection. The port
 * stays open so a reviewed change of rule can be supplied — or a test double
 * used — without touching the seasonal scope, deviation, rule or persistence
 * modules, and without re-choosing the rule inside the seasonal module.
 */
export type SeasonalEstimator = (input: SeasonalAggregationInput) => SeasonalAggregationOutcome;

export interface SeasonalBaselineRequest {
  readonly indicator: Phase1Indicator;
  /** The monitoring feature whose baseline is being calculated. */
  readonly featureId: string;
  /** Evaluation instant; its calendar month drives the seasonal window. */
  readonly windowEnd: string;
  /** Historical observations; entries for other indicators or features are ignored. */
  readonly history: readonly ObservationSample[];
  readonly parameters: SeasonalParameters;
  readonly isEligible?: QualityEligibility;
  /** The observation currently being evaluated, excluded from its own baseline. */
  readonly excludeObservationId?: string;
  /**
   * Optional replacement for the shipped aggregation strategy; omit in
   * production. See {@link SeasonalEstimator}.
   */
  readonly estimator?: SeasonalEstimator;
}

/**
 * A deviation score with the inputs it was derived from.
 *
 * `deviationScore` is directional: it is `direction × zScore`, so a higher
 * score always means movement in the adverse direction (V1 §6).
 */
export interface DeviationValue {
  readonly deviationScore: number;
  /** Undirected z-score: `(currentValue - baselineValue) / standardDeviation`. */
  readonly zScore: number;
  readonly direction: IndicatorDirection;
  readonly baselineValue: number;
  readonly standardDeviation: number;
}

export type DeviationOutcome =
  | { readonly calculable: true; readonly deviation: DeviationValue }
  | { readonly calculable: false; readonly reason: UnavailableReason };

/**
 * Comparison a rule applies to the deviation score.
 *
 * Both bounds are inclusive, matching the V1 §7 band table, where Moderate
 * begins at exactly `2.0` and High at exactly `3.0`.
 */
export type AlertOperator =
  | "deviation_above"
  | "deviation_below"
  | "absolute_deviation_above";

/**
 * Alert severity label carried on a candidate.
 *
 * V1 §7 produces `moderate` and `high` only. `low` is reserved for a future
 * severity band and is never emitted by the V1 rule set.
 */
export type AlertSeverity = "low" | "moderate" | "high";

/** A configured alert rule for one Phase 1 indicator (V1 §8). */
export interface AlertRule {
  readonly ruleId: string;
  readonly indicator: Phase1Indicator;
  readonly operator: AlertOperator;
  readonly threshold: number;
  readonly severity: AlertSeverity;
  readonly enabled: boolean;
  readonly description?: string;
}

/** An alert the engine wants to create for one observation/rule combination. */
export interface AlertCandidate {
  /**
   * Logical uniqueness basis for duplicate protection.
   *
   * V1 §9 defines this as `observation_id + rule_id`. The physical constraint
   * must come from the confirmed BE-2 alert schema, so this key is a contract
   * for the adapter rather than a schema definition.
   */
  readonly dedupKey: string;
  readonly observationId: string;
  readonly ruleId: string;
  readonly indicator: Phase1Indicator;
  readonly featureId: string;
  readonly severity: AlertSeverity;
  readonly currentValue: number;
  readonly baselineValue: number;
  readonly deviationScore: number;
  readonly observedAt: string;
  readonly message: string;
}

/** A rule that produced no alert, with the reason it was left alone. */
export interface SkippedRule {
  readonly indicator: Phase1Indicator;
  readonly ruleId: string;
  readonly reason: UnavailableReason;
}

/** Outcome of evaluating one indicator against its baseline and enabled rules. */
export type IndicatorEvaluation =
  | {
      readonly indicator: Phase1Indicator;
      readonly evaluated: true;
      readonly currentValue: number;
      readonly observedAt: string;
      readonly baseline: BaselineValue;
      /** Method behind {@link baseline}; V1.1 surfaces it per indicator. */
      readonly method: BaselineMethod;
      /** `baseline_method`: the reported method name, e.g. `rolling_fallback`. */
      readonly reportedMethod: ReportedBaselineMethod;
      /** `baseline_quality`: `standard`, or `fallback` for a provisional baseline. */
      readonly quality: BaselineQuality;
      /**
       * Whether this reading could raise an alert.
       *
       * False whenever {@link quality} is `fallback`: the deviation score is
       * still reported, but V1.1 disables alert generation while the fallback
       * method is in use.
       */
      readonly alertsEnabled: boolean;
      readonly deviationScore: number;
      readonly zScore: number;
      readonly direction: IndicatorDirection;
    }
  | {
      readonly indicator: Phase1Indicator;
      readonly evaluated: false;
      readonly reason: UnavailableReason;
    };

/** Aggregate result of one alert-evaluation pass. */
export interface EvaluationResult {
  readonly indicatorEvaluations: readonly IndicatorEvaluation[];
  readonly alerts: readonly AlertCandidate[];
  /**
   * Rules that produced no alert, so a disabled, unconfigured or outranked
   * rule stays visible rather than silently disappearing.
   */
  readonly skippedRules: readonly SkippedRule[];
  /** Alerts the sink created on this pass. */
  readonly alertsCreated: number;
  /** Alerts that already existed under their dedup key and were not duplicated. */
  readonly alertsAlreadyPresent: number;
}
