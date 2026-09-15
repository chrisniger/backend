import { describe, expect, it } from "vitest";
import {
  arithmeticMean,
  calculateBaseline,
  referenceRange,
  standardDeviation,
} from "../../supabase/functions/baseline-alerts/baseline";
import type { BaselineRequest } from "../../supabase/functions/baseline-alerts/domain";
import {
  FIXTURE_BASELINE_MEAN,
  FIXTURE_BASELINE_PARAMETERS,
  FIXTURE_BASELINE_POPULATION_STD_DEV,
  FIXTURE_BASELINE_SAMPLE_STD_DEV,
  FIXTURE_BASELINE_VALUES,
  FIXTURE_EVALUATED_AT,
  FIXTURE_FEATURE_ID,
  FIXTURE_OTHER_FEATURE_ID,
  FIXTURE_V1_MINIMUM_SAMPLE_STD_DEV,
  FIXTURE_V1_MINIMUM_VALUES,
  fixtureHistory,
} from "./be5-fixtures";

function request(overrides: Partial<BaselineRequest> = {}): BaselineRequest {
  return {
    indicator: "turbidity",
    featureId: FIXTURE_FEATURE_ID,
    windowEnd: FIXTURE_EVALUATED_AT,
    history: fixtureHistory("turbidity", FIXTURE_BASELINE_VALUES),
    parameters: FIXTURE_BASELINE_PARAMETERS,
    ...overrides,
  };
}

/**
 * BE-5 acceptance criterion 1: the calculated normal range must match a manual
 * check. The expected values below are the ones a person computes from the
 * fixtures by hand, not values read back from the implementation.
 */
describe("BE-5 baseline calculation", () => {
  it("matches a manually calculated mean and sample standard deviation", () => {
    const outcome = calculateBaseline(request());

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;

    // Manually: mean of (10,12,14,16,18) = 70/5 = 14.
    expect(outcome.baseline.baselineValue).toBe(FIXTURE_BASELINE_MEAN);
    // Manually: squared deviations 16+4+0+4+16 = 40; sample variance 40/4 = 10.
    expect(outcome.baseline.standardDeviation).toBeCloseTo(FIXTURE_BASELINE_SAMPLE_STD_DEV, 12);
    expect(outcome.baseline.sampleCount).toBe(5);
  });

  it("matches a manually calculated reference range of mean ± 2 × std_dev", () => {
    const outcome = calculateBaseline(request());

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;

    // Manually: 14 ± 2·sqrt(10).
    const margin = 2 * FIXTURE_BASELINE_SAMPLE_STD_DEV;
    expect(outcome.baseline.referenceRangeMultiplier).toBe(2);
    expect(outcome.baseline.referenceRange.lowerBound).toBeCloseTo(
      FIXTURE_BASELINE_MEAN - margin,
      12,
    );
    expect(outcome.baseline.referenceRange.upperBound).toBeCloseTo(
      FIXTURE_BASELINE_MEAN + margin,
      12,
    );
  });

  it("uses the configured reference-range multiplier rather than a fixed 2", () => {
    const outcome = calculateBaseline(
      request({ parameters: { ...FIXTURE_BASELINE_PARAMETERS, normalRangeMultiplier: 3 } }),
    );

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;

    expect(outcome.baseline.referenceRange.upperBound).toBeCloseTo(
      FIXTURE_BASELINE_MEAN + 3 * FIXTURE_BASELINE_SAMPLE_STD_DEV,
      12,
    );
  });

  it("reports the same baseline on repeated calculation", () => {
    const first = calculateBaseline(request());
    const second = calculateBaseline(request());

    expect(second).toEqual(first);
  });

  it("uses the configured variance basis instead of a built-in convention", () => {
    const outcome = calculateBaseline(
      request({
        parameters: { ...FIXTURE_BASELINE_PARAMETERS, varianceBasis: "population" },
      }),
    );

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;

    // Manually with the population basis: 40/5 = 8.
    expect(outcome.baseline.standardDeviation).toBeCloseTo(
      FIXTURE_BASELINE_POPULATION_STD_DEV,
      12,
    );
  });

  it("produces a baseline from exactly the minimum number of valid observations", () => {
    const outcome = calculateBaseline(
      request({
        history: fixtureHistory("turbidity", FIXTURE_V1_MINIMUM_VALUES),
        parameters: { ...FIXTURE_BASELINE_PARAMETERS, minimumSampleCount: 6 },
      }),
    );

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;

    // Manually: mean of (10,12,14,14,16,18) = 84/6 = 14; sample variance 40/5 = 8.
    expect(outcome.baseline.sampleCount).toBe(6);
    expect(outcome.baseline.baselineValue).toBe(FIXTURE_BASELINE_MEAN);
    expect(outcome.baseline.standardDeviation).toBeCloseTo(
      FIXTURE_V1_MINIMUM_SAMPLE_STD_DEV,
      12,
    );
  });

  it("reports the period spanned by the eligible observations", () => {
    const history = fixtureHistory("turbidity", FIXTURE_BASELINE_VALUES);
    const outcome = calculateBaseline(request({ history }));

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;

    expect(outcome.baseline.periodStart).toBe(history[0].observedAt);
    expect(outcome.baseline.periodEnd).toBe(history[history.length - 1].observedAt);
  });

  it("excludes observations that fall outside the configured window", () => {
    const recent = fixtureHistory("turbidity", [10, 12, 14], "2026-08-01T00:00:00Z");
    const stale = fixtureHistory("turbidity", [500, 600], "2024-01-01T00:00:00Z");

    const outcome = calculateBaseline(request({ history: [...stale, ...recent] }));

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;

    expect(outcome.baseline.sampleCount).toBe(3);
    expect(outcome.baseline.baselineValue).toBe(12);
  });

  it("excludes observations belonging to another indicator", () => {
    const outcome = calculateBaseline(
      request({
        history: [
          ...fixtureHistory("turbidity", [10, 12, 14]),
          ...fixtureHistory("chlorophyll", [1000, 2000, 3000]),
        ],
      }),
    );

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;

    expect(outcome.baseline.sampleCount).toBe(3);
    expect(outcome.baseline.baselineValue).toBe(12);
  });

  it("excludes observations belonging to another monitoring feature", () => {
    const outcome = calculateBaseline(
      request({
        history: [
          ...fixtureHistory("turbidity", [10, 12, 14], "2026-08-01T00:00:00Z"),
          ...fixtureHistory(
            "turbidity",
            [1000, 2000, 3000],
            "2026-08-01T00:00:00Z",
            FIXTURE_OTHER_FEATURE_ID,
          ),
        ],
      }),
    );

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;

    // V1 §4: baselines are per property_key + feature_id, never pooled.
    expect(outcome.baseline.sampleCount).toBe(3);
    expect(outcome.baseline.baselineValue).toBe(12);
  });

  it("excludes the observation being evaluated from its own baseline", () => {
    const history = fixtureHistory("turbidity", FIXTURE_BASELINE_VALUES);
    const currentId = "obs-current";
    const withCurrent = [
      ...history,
      {
        indicator: "turbidity" as const,
        featureId: FIXTURE_FEATURE_ID,
        value: 900,
        observedAt: FIXTURE_EVALUATED_AT,
        observationId: currentId,
      },
    ];

    const included = calculateBaseline(request({ history: withCurrent }));
    const excluded = calculateBaseline(
      request({ history: withCurrent, excludeObservationId: currentId }),
    );

    expect(included.available).toBe(true);
    expect(excluded.available).toBe(true);
    if (!included.available || !excluded.available) return;

    expect(included.baseline.sampleCount).toBe(6);
    expect(excluded.baseline.sampleCount).toBe(5);
    expect(excluded.baseline.baselineValue).toBe(FIXTURE_BASELINE_MEAN);
  });

  it("excludes invalid numeric values and unparseable timestamps", () => {
    const outcome = calculateBaseline(
      request({
        history: [
          ...fixtureHistory("turbidity", [10, 12, 14]),
          {
            indicator: "turbidity",
            featureId: FIXTURE_FEATURE_ID,
            value: Number.NaN,
            observedAt: "2026-08-06T00:00:00Z",
          },
          {
            indicator: "turbidity",
            featureId: FIXTURE_FEATURE_ID,
            value: Number.POSITIVE_INFINITY,
            observedAt: "2026-08-07T00:00:00Z",
          },
          {
            indicator: "turbidity",
            featureId: FIXTURE_FEATURE_ID,
            value: 999,
            observedAt: "not-a-date",
          },
        ],
      }),
    );

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;

    expect(outcome.baseline.sampleCount).toBe(3);
    expect(outcome.baseline.baselineValue).toBe(12);
  });

  it("honours a supplied quality eligibility rule", () => {
    const outcome = calculateBaseline(
      request({
        history: fixtureHistory("turbidity", [10, 12, 14, 16, 18]),
        // A test-only rule that accepts every other reading, to prove the
        // eligibility hook is applied rather than ignored.
        isEligible: (sample) => sample.value <= 14,
      }),
    );

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;

    expect(outcome.baseline.sampleCount).toBe(3);
  });

  it("reports insufficient_history instead of a fallback baseline", () => {
    const outcome = calculateBaseline(request({ history: fixtureHistory("turbidity", [10, 12]) }));

    expect(outcome).toEqual({ available: false, reason: "insufficient_history" });
  });

  it("reports insufficient_history when the sample basis cannot be defined", () => {
    const outcome = calculateBaseline(
      request({
        history: fixtureHistory("turbidity", [10]),
        parameters: { ...FIXTURE_BASELINE_PARAMETERS, minimumSampleCount: 1 },
      }),
    );

    // Sample variance divides by n-1, so one observation cannot produce a
    // baseline. The calculator must not silently switch to the population basis.
    expect(outcome).toEqual({ available: false, reason: "insufficient_history" });
  });

  it("reports insufficient_history for empty history", () => {
    const outcome = calculateBaseline(request({ history: [] }));

    expect(outcome).toEqual({ available: false, reason: "insufficient_history" });
  });

  it("reports invalid_numeric_value when the window end is not a valid instant", () => {
    const outcome = calculateBaseline(request({ windowEnd: "not-a-date" }));

    expect(outcome).toEqual({ available: false, reason: "invalid_numeric_value" });
  });
});

describe("baseline statistics helpers", () => {
  it("computes the arithmetic mean", () => {
    expect(arithmeticMean([10, 12, 14, 16, 18])).toBe(14);
  });

  it("returns NaN rather than zero for an empty input", () => {
    expect(Number.isNaN(arithmeticMean([]))).toBe(true);
    expect(Number.isNaN(standardDeviation([], "sample"))).toBe(true);
    expect(Number.isNaN(standardDeviation([10], "sample"))).toBe(true);
  });

  it("builds a symmetric reference range around the mean", () => {
    expect(referenceRange(14, 2, 2)).toEqual({ lowerBound: 10, upperBound: 18 });
  });
});
