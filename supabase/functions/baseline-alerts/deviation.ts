/**
 * BE-5 deviation-score calculation.
 *
 * The project term for this concept is `deviation_score`; `confidence_score`
 * is not a synonym and is not used here.
 *
 * V1 §6 defines the score as a z-score normalized by indicator direction:
 *
 * ```text
 * z              = (current_value - baseline_mean) / baseline_std_dev
 * deviation_score = direction × z
 * ```
 *
 * so a higher `deviation_score` always means movement in the adverse
 * direction. The module reports an explicit non-calculable state for every
 * input it cannot honestly score and never substitutes zero, a stale score or
 * a fabricated value.
 */

import type { BaselineValue, DeviationOutcome, IndicatorDirection } from "./domain.ts";

/**
 * The undirected z-score form of the deviation (V1 §6).
 *
 * Returned separately from the directional score so the manual-check tests can
 * verify the raw statistic independently of the configured direction.
 */
export function zScore(currentValue: number, baseline: BaselineValue): number {
  return (currentValue - baseline.baselineValue) / baseline.standardDeviation;
}

/** Applies the configured indicator direction to an undirected z-score (V1 §6). */
export function deviationScore(z: number, direction: IndicatorDirection): number {
  return direction * z;
}

/**
 * Calculates how far a current valid observation differs from its baseline.
 *
 * Returns `zero_variance` when the baseline has no spread, because dividing by
 * zero would produce Infinity. That case must not be turned into an alert
 * unless a separately approved deterministic rule applies.
 *
 * `direction` must be supplied by configuration. An unresolved direction is
 * reported as `configuration_incomplete` rather than being treated as `1`,
 * which would silently invert the meaning of every score for that indicator.
 */
export function calculateDeviation(
  currentValue: number,
  baseline: BaselineValue,
  direction: IndicatorDirection,
): DeviationOutcome {
  if (!Number.isFinite(currentValue)) {
    return { calculable: false, reason: "invalid_numeric_value" };
  }

  if (!Number.isFinite(baseline.baselineValue) || !Number.isFinite(baseline.standardDeviation)) {
    return { calculable: false, reason: "invalid_numeric_value" };
  }

  if (direction !== 1 && direction !== -1) {
    return { calculable: false, reason: "configuration_incomplete" };
  }

  if (baseline.standardDeviation === 0) {
    return { calculable: false, reason: "zero_variance" };
  }

  const z = zScore(currentValue, baseline);
  const score = deviationScore(z, direction);
  if (!Number.isFinite(z) || !Number.isFinite(score)) {
    return { calculable: false, reason: "deviation_not_calculable" };
  }

  return {
    calculable: true,
    deviation: {
      deviationScore: score,
      zScore: z,
      direction,
      baselineValue: baseline.baselineValue,
      standardDeviation: baseline.standardDeviation,
    },
  };
}
