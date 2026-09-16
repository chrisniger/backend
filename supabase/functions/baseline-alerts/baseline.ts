/**
 * BE-5 baseline calculation.
 *
 * Establishes the expected/normal historical condition for one indicator from
 * eligible past observations. The module is pure and schema-independent: it
 * takes observations and approved parameters and returns a baseline or an
 * explicit unavailable reason.
 *
 * No scientific parameter is defaulted here. The statistic, window, minimum
 * sample count and variance basis all arrive from configuration, and an
 * unapproved method is reported rather than approximated.
 */

import type {
  BaselineOutcome,
  BaselineRequest,
  BaselineValue,
  ObservationSample,
  QualityEligibility,
  ReferenceRange,
  VarianceBasis,
} from "./domain.ts";

/**
 * Method this module implements.
 *
 * V1.1 keeps the 90-day rolling window as the fallback method; it is no longer
 * the primary Vembanad method but is deliberately not deleted. A baseline
 * produced here always carries `quality: standard` on its own — the selection
 * layer downgrades it to `fallback` when it routes to this module as the
 * fallback method.
 */
export const ROLLING_BASELINE_METHOD = "rolling_window" as const;

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Default eligibility rule.
 *
 * A prototype baseline used fixed "literature-based-fallback" values when
 * history was thin, and derived prototyped physical-looking indicators from
 * spectral indices. Neither is acceptable here, so the default rule only
 * rejects readings that cannot be used arithmetically: non-finite values and
 * unparseable timestamps. The approved data-quality rule replaces this once it
 * is supplied through configuration.
 */
export function isNumericallyUsable(sample: ObservationSample): boolean {
  return Number.isFinite(sample.value) && !Number.isNaN(Date.parse(sample.observedAt));
}

/** Arithmetic mean. Returns NaN for an empty input rather than zero. */
export function arithmeticMean(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

/**
 * Standard deviation of the supplied values.
 *
 * The sample basis divides by n-1 and is therefore undefined for a single
 * observation; the population basis divides by n. The choice changes the
 * resulting baseline, so it is an explicit parameter that must be approved
 * rather than a built-in convention.
 */
export function standardDeviation(values: readonly number[], basis: VarianceBasis): number {
  if (values.length === 0) return Number.NaN;
  const divisor = basis === "sample" ? values.length - 1 : values.length;
  if (divisor <= 0) return Number.NaN;

  const mean = arithmeticMean(values);
  const squaredDeviations = values.reduce((total, value) => total + (value - mean) ** 2, 0);
  return Math.sqrt(squaredDeviations / divisor);
}

/**
 * Keeps only the samples that may contribute to this baseline.
 *
 * Applies V1 §4 scope: the same indicator *and* the same monitoring feature,
 * inside the configured window, eligible, and never the observation currently
 * being evaluated.
 */
function eligibleSamples(request: BaselineRequest): ObservationSample[] {
  const isEligible = request.isEligible ?? isNumericallyUsable;
  const windowEnd = Date.parse(request.windowEnd);
  const windowStart = windowEnd - request.parameters.windowDays * MILLISECONDS_PER_DAY;

  return request.history.filter((sample) => {
    if (sample.indicator !== request.indicator) return false;
    if (sample.featureId !== request.featureId) return false;
    if (
      request.excludeObservationId !== undefined &&
      sample.observationId === request.excludeObservationId
    ) {
      return false;
    }
    if (!isEligible(sample)) return false;
    const observedAt = Date.parse(sample.observedAt);
    return observedAt >= windowStart && observedAt <= windowEnd;
  });
}

/**
 * Reference normal range for a baseline: `mean ± multiplier × std_dev` (V1 §5).
 *
 * Explanatory only — the alert decision comes from the directional deviation
 * score, not from this range.
 */
export function referenceRange(
  mean: number,
  standardDeviation: number,
  multiplier: number,
): ReferenceRange {
  const margin = multiplier * standardDeviation;
  return { lowerBound: mean - margin, upperBound: mean + margin };
}

/** Orders eligible samples so the reported period reflects real chronology. */
function chronological(samples: readonly ObservationSample[]): ObservationSample[] {
  return [...samples].sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
}

/**
 * Calculates the expected range for an indicator from eligible history.
 *
 * Reports `insufficient_history` when fewer eligible observations exist than
 * the configured minimum, and also when the sample variance basis cannot be
 * defined. It never substitutes a fallback baseline.
 */
export function calculateBaseline(request: BaselineRequest): BaselineOutcome {
  if (!Number.isFinite(Date.parse(request.windowEnd))) {
    return { available: false, reason: "invalid_numeric_value" };
  }

  const samples = chronological(eligibleSamples(request));

  if (request.parameters.varianceBasis === "sample" && samples.length < 2) {
    return { available: false, reason: "insufficient_history" };
  }

  if (samples.length < request.parameters.minimumSampleCount) {
    return { available: false, reason: "insufficient_history" };
  }

  const values = samples.map((sample) => sample.value);
  const baselineValue = arithmeticMean(values);
  const deviation = standardDeviation(values, request.parameters.varianceBasis);

  // A non-finite result would indicate unusable input that slipped past
  // eligibility; report it rather than persisting a meaningless baseline.
  if (!Number.isFinite(baselineValue) || !Number.isFinite(deviation)) {
    return { available: false, reason: "invalid_numeric_value" };
  }

  const baseline: BaselineValue = {
    baselineValue,
    standardDeviation: deviation,
    sampleCount: samples.length,
    periodStart: samples[0].observedAt,
    periodEnd: samples[samples.length - 1].observedAt,
    referenceRange: referenceRange(
      baselineValue,
      deviation,
      request.parameters.normalRangeMultiplier,
    ),
    referenceRangeMultiplier: request.parameters.normalRangeMultiplier,
    method: ROLLING_BASELINE_METHOD,
    // Standard quality by default: the caller marks a baseline as `fallback`
    // only when it selected this method as the fallback method.
    quality: "standard",
  };

  return { available: true, baseline };
}
