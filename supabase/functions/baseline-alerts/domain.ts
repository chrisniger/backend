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
}

export type BaselineOutcome =
  | { readonly available: true; readonly baseline: BaselineValue }
  | { readonly available: false; readonly reason: UnavailableReason };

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
