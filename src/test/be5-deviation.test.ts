import { describe, expect, it } from "vitest";
import { calculateDeviation } from "../../supabase/functions/baseline-alerts/deviation";
import type {
  BaselineValue,
  IndicatorDirection,
} from "../../supabase/functions/baseline-alerts/domain";
import {
  FIXTURE_BASELINE_MEAN,
  FIXTURE_BASELINE_SAMPLE_STD_DEV,
  FIXTURE_DIRECTION,
} from "./be5-fixtures";

/** FIXTURE baseline from the shared fixture series (mean 14, sample sd sqrt(10)). */
const baseline: BaselineValue = {
  baselineValue: FIXTURE_BASELINE_MEAN,
  standardDeviation: FIXTURE_BASELINE_SAMPLE_STD_DEV,
  sampleCount: 5,
  periodStart: "2026-08-01T00:00:00.000Z",
  periodEnd: "2026-08-05T00:00:00.000Z",
  referenceRange: {
    lowerBound: FIXTURE_BASELINE_MEAN - 2 * FIXTURE_BASELINE_SAMPLE_STD_DEV,
    upperBound: FIXTURE_BASELINE_MEAN + 2 * FIXTURE_BASELINE_SAMPLE_STD_DEV,
  },
  referenceRangeMultiplier: 2,
  method: "rolling_window",
  quality: "standard",
};

describe("BE-5 deviation score", () => {
  it("returns a positive score for a reading above the baseline", () => {
    const outcome = calculateDeviation(20, baseline, FIXTURE_DIRECTION);

    expect(outcome.calculable).toBe(true);
    if (!outcome.calculable) return;

    // Manually: (20 - 14) / sqrt(10).
    expect(outcome.deviation.zScore).toBeCloseTo(6 / Math.sqrt(10), 12);
    expect(outcome.deviation.deviationScore).toBeCloseTo(6 / Math.sqrt(10), 12);
    expect(outcome.deviation.baselineValue).toBe(FIXTURE_BASELINE_MEAN);
  });

  it("preserves the sign of the raw z-score for a reading below the baseline", () => {
    const outcome = calculateDeviation(8, baseline, FIXTURE_DIRECTION);

    expect(outcome.calculable).toBe(true);
    if (!outcome.calculable) return;

    expect(outcome.deviation.zScore).toBeCloseTo(-6 / Math.sqrt(10), 12);
    expect(outcome.deviation.deviationScore).toBeCloseTo(-6 / Math.sqrt(10), 12);
  });

  it("normalizes direction so a higher score always means the adverse direction", () => {
    const upward = calculateDeviation(20, baseline, 1);
    const downward = calculateDeviation(20, baseline, -1);

    expect(upward.calculable).toBe(true);
    expect(downward.calculable).toBe(true);
    if (!upward.calculable || !downward.calculable) return;

    // The raw statistic is identical; only the configured direction differs.
    expect(downward.deviation.zScore).toBe(upward.deviation.zScore);
    expect(upward.deviation.deviationScore).toBeCloseTo(6 / Math.sqrt(10), 12);
    expect(downward.deviation.deviationScore).toBeCloseTo(-6 / Math.sqrt(10), 12);
    expect(downward.deviation.direction).toBe(-1);
  });

  it("scores a downward reading as adverse when the indicator direction is downward", () => {
    const outcome = calculateDeviation(8, baseline, -1);

    expect(outcome.calculable).toBe(true);
    if (!outcome.calculable) return;

    // A reading 6 below the mean is adverse for a downward-direction indicator.
    expect(outcome.deviation.deviationScore).toBeCloseTo(6 / Math.sqrt(10), 12);
  });

  it("returns zero only when the reading equals the baseline", () => {
    const outcome = calculateDeviation(FIXTURE_BASELINE_MEAN, baseline, FIXTURE_DIRECTION);

    expect(outcome.calculable).toBe(true);
    if (!outcome.calculable) return;

    expect(outcome.deviation.deviationScore).toBe(0);
  });

  it("reports configuration_incomplete for an unresolved direction", () => {
    const unresolved = 0 as unknown as IndicatorDirection;
    const outcome = calculateDeviation(20, baseline, unresolved);

    // Neither direction is approved for this indicator, so no score may be
    // produced rather than assuming upward adversity.
    expect(outcome).toEqual({ calculable: false, reason: "configuration_incomplete" });
  });

  it("reports zero_variance instead of dividing by zero", () => {
    const outcome = calculateDeviation(20, { ...baseline, standardDeviation: 0 }, FIXTURE_DIRECTION);

    expect(outcome).toEqual({ calculable: false, reason: "zero_variance" });
  });

  it("reports invalid_numeric_value for a non-finite current reading", () => {
    expect(calculateDeviation(Number.NaN, baseline, FIXTURE_DIRECTION)).toEqual({
      calculable: false,
      reason: "invalid_numeric_value",
    });
    expect(calculateDeviation(Number.POSITIVE_INFINITY, baseline, FIXTURE_DIRECTION)).toEqual({
      calculable: false,
      reason: "invalid_numeric_value",
    });
  });

  it("reports invalid_numeric_value for an unusable baseline", () => {
    expect(
      calculateDeviation(20, { ...baseline, standardDeviation: Number.NaN }, FIXTURE_DIRECTION),
    ).toEqual({ calculable: false, reason: "invalid_numeric_value" });
  });
});
