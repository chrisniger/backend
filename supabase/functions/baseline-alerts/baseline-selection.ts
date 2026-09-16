/**
 * BE-5 V1.1 baseline selection.
 *
 * Routes one indicator/feature to the configured baseline method, applies the
 * V1.1 fallback rule, and returns the same {@link BaselineOutcome} shape the
 * rest of the pipeline already consumes. Keeping the routing here means the
 * seasonal and rolling calculators stay unaware of each other, and the
 * deviation/rule/persistence modules do not change because the primary method
 * changed.
 *
 * V1.1 semantics implemented here:
 *
 * - the configured **primary** method runs first;
 * - the **fallback** runs only when the primary method reports
 *   `no_seasonal_history` — i.e. a feature/zone with no seasonal history yet.
 *   A thin, malformed, invalid or unresolved primary never falls back, because
 *   that would silently evaluate the pilot with a method nobody selected;
 * - a baseline produced by the fallback is returned with
 *   `quality: fallback`, which disables alerting for that reading downstream
 *   (`baselineAlertsEnabled`);
 * - configuration that cannot resolve a method or its parameters reports
 *   `configuration_incomplete` rather than substituting one.
 */

import type {
  BaselineMethod,
  BaselineOutcome,
  ObservationSample,
  Phase1Indicator,
  QualityEligibility,
  SeasonalEstimator,
} from "./domain.ts";
import { calculateBaseline } from "./baseline.ts";
import { calculateSeasonalBaseline } from "./seasonal-baseline.ts";
import {
  resolveBaselineMethodPolicy,
  resolveBaselineParameters,
  resolveSeasonalParameters,
  type AlertConfiguration,
} from "./config.ts";
import { selectBaselineMethod, type PrimaryBaselineState } from "./baseline-method.ts";

export interface BaselineSelectionInput {
  readonly config: AlertConfiguration;
  readonly indicator: Phase1Indicator;
  readonly featureId: string;
  /** Evaluation instant; also the baseline window end. */
  readonly windowEnd: string;
  readonly history: readonly ObservationSample[];
  /** The observation being evaluated, excluded from its own baseline. */
  readonly excludeObservationId?: string;
  readonly isEligible?: QualityEligibility;
  /**
   * Optional replacement for the shipped seasonal aggregation strategy.
   *
   * Omit in production: the confirmed rule (all valid same-month observations
   * across the span) is the shipped default. Supplying one is for a reviewed
   * rule change or a test double.
   */
  readonly estimator?: SeasonalEstimator;
}

/** Runs one method, reporting `configuration_incomplete` when its parameters are undecided. */
function attemptBaseline(method: BaselineMethod, input: BaselineSelectionInput): BaselineOutcome {
  if (method === "seasonal_monthly") {
    const parameters = resolveSeasonalParameters(input.config.baseline);
    if (parameters === null) return { available: false, reason: "configuration_incomplete" };

    return calculateSeasonalBaseline({
      indicator: input.indicator,
      featureId: input.featureId,
      windowEnd: input.windowEnd,
      history: input.history,
      parameters,
      excludeObservationId: input.excludeObservationId,
      isEligible: input.isEligible,
      estimator: input.estimator,
    });
  }

  const parameters = resolveBaselineParameters(input.config.baseline);
  if (parameters === null) return { available: false, reason: "configuration_incomplete" };

  return calculateBaseline({
    indicator: input.indicator,
    featureId: input.featureId,
    windowEnd: input.windowEnd,
    history: input.history,
    parameters,
    excludeObservationId: input.excludeObservationId,
    isEligible: input.isEligible,
  });
}

/** Maps the primary method's outcome onto the fallback state machine. */
function primaryState(outcome: BaselineOutcome): PrimaryBaselineState {
  // Explicit comparison rather than truthiness: the Node project runs without
  // `strictNullChecks`, where truthiness narrowing on a boolean-literal
  // discriminant is not applied.
  if (outcome.available === true) return "available";
  return outcome.reason === "no_seasonal_history" ? "no_history" : "unavailable";
}

/**
 * Resolves the baseline for one indicator/feature under the V1.1 method policy.
 *
 * Returns an available baseline carrying its `method` and `quality`, or the
 * explicit reason no baseline could be established.
 */
export function resolveIndicatorBaseline(input: BaselineSelectionInput): BaselineOutcome {
  const policy = resolveBaselineMethodPolicy(input.config.baseline);
  if (policy === null) return { available: false, reason: "configuration_incomplete" };

  const primaryOutcome = attemptBaseline(policy.primary, input);
  if (primaryOutcome.available) return primaryOutcome;

  const decision = selectBaselineMethod(policy, primaryState(primaryOutcome));
  // No fallback applies: surface the primary method's own reason so the
  // unavailable state stays specific (thin history, zero variance, unresolved
  // aggregation, ...) rather than collapsing into a generic failure.
  if (decision === null) return primaryOutcome;

  const fallbackOutcome = attemptBaseline(decision.method, input);
  if (!fallbackOutcome.available) return fallbackOutcome;

  // The fallback baseline keeps its own method and gains the V1.1 fallback
  // quality, which disables alerting for this reading downstream.
  return {
    available: true,
    baseline: {
      ...fallbackOutcome.baseline,
      quality: decision.quality,
    },
  };
}
