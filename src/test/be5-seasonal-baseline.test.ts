import { describe, expect, it } from "vitest";
import {
  calculateSeasonalBaseline,
  groupByCalendarYear,
  resolveSeasonalYearWindow,
  sameMonthObservationsEstimator,
  seasonalRecalculationTrigger,
  utcCalendarMonth,
  utcCalendarYear,
} from "../../supabase/functions/baseline-alerts/seasonal-baseline";
import type {
  SeasonalAggregationInput,
  SeasonalBaselineRequest,
  SeasonalEstimator,
  SeasonalParameters,
} from "../../supabase/functions/baseline-alerts/domain";
import {
  FIXTURE_EVALUATED_AT,
  FIXTURE_FEATURE_ID,
  FIXTURE_OTHER_FEATURE_ID,
  FIXTURE_SEASONAL_BASELINE_STD_DEV,
  FIXTURE_SEASONAL_BASELINE_VALUE,
  FIXTURE_SEASONAL_MINIMUM_SAMPLES,
  FIXTURE_SEASONAL_PARAMETERS,
  fixtureSeasonalHistory,
} from "./be5-fixtures";

/** Seasonal parameters for tests; the shipped rule is the aggregation strategy. */
const SEASONAL_PARAMETERS: SeasonalParameters = FIXTURE_SEASONAL_PARAMETERS;

/**
 * Same-calendar-month history for the evaluated month (September) across the
 * previous three years — one valid scene per year.
 *
 * Manually: (12+13+14)/3 = 13; sample variance ((1+0+1)/2) = 1; sd = 1.
 */
const SEASONAL_HISTORY = fixtureSeasonalHistory("turbidity", {
  2023: [12],
  2024: [13],
  2025: [14],
});

function request(overrides: Partial<SeasonalBaselineRequest> = {}): SeasonalBaselineRequest {
  return {
    indicator: "turbidity",
    featureId: FIXTURE_FEATURE_ID,
    windowEnd: FIXTURE_EVALUATED_AT,
    history: SEASONAL_HISTORY,
    parameters: SEASONAL_PARAMETERS,
    ...overrides,
  };
}

describe("BE-5 V1.1 seasonal calendar scope", () => {
  it("reads the UTC calendar month and year of an instant", () => {
    expect(utcCalendarMonth("2026-09-15T00:00:00Z")).toBe(9);
    expect(utcCalendarYear("2026-09-15T00:00:00Z")).toBe(2026);
    expect(utcCalendarMonth("not-a-date")).toBeNull();
    expect(utcCalendarYear("not-a-date")).toBeNull();
  });

  it("draws on the previous same-calendar-month periods, excluding the evaluation year", () => {
    // Confirmed reading: September 2026 draws on September 2023, 2024 and 2025.
    expect(resolveSeasonalYearWindow("2026-09-15T00:00:00Z", 3)).toEqual({
      calendarMonth: 9,
      firstYear: 2023,
      lastYear: 2025,
    });
  });

  it("narrows to a single previous year for a one-year span", () => {
    expect(resolveSeasonalYearWindow("2026-09-15T00:00:00Z", 1)).toEqual({
      calendarMonth: 9,
      firstYear: 2025,
      lastYear: 2025,
    });
  });

  it("reports no window for an unusable span or instant instead of inventing one", () => {
    expect(resolveSeasonalYearWindow("2026-09-15T00:00:00Z", 0)).toBeNull();
    expect(resolveSeasonalYearWindow("2026-09-15T00:00:00Z", 2.5)).toBeNull();
    expect(resolveSeasonalYearWindow("not-a-date", 3)).toBeNull();
  });
});

describe("BE-5 V1.1 seasonal aggregation — the confirmed rule", () => {
  it("pools all valid same-month observations instead of one aggregate per year", () => {
    // The confirmed rule uses every valid same-month scene. Averaging each year
    // first would give (15 + 20 + 30)/3; pooling the observations gives a
    // different value, so this test pins the choice.
    const history = fixtureSeasonalHistory("turbidity", {
      2023: [10, 20],
      2024: [20],
      2025: [30],
    });

    const outcome = calculateSeasonalBaseline(request({ history }));

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;
    // Manually: (10+20+20+30)/4 = 20.
    expect(outcome.baseline.baselineValue).toBe(20);
    expect(outcome.baseline.sampleCount).toBe(4);
  });

  it("uses the entire same-month span, not just the most recent year", () => {
    const history = fixtureSeasonalHistory("turbidity", { 2025: [14] });

    // One valid scene cannot support the sample variance basis, and it is below
    // the configured minimum: the seasonal baseline is unavailable.
    expect(calculateSeasonalBaseline(request({ history }))).toEqual({
      available: false,
      reason: "insufficient_seasonal_history",
    });
  });

  it("reports insufficient_seasonal_history below the configured minimum", () => {
    const outcome = calculateSeasonalBaseline(
      request({
        parameters: { ...SEASONAL_PARAMETERS, minimumSampleCount: 4 },
      }),
    );

    // Three eligible September scenes exist, but the configured minimum is four.
    expect(outcome).toEqual({ available: false, reason: "insufficient_seasonal_history" });
  });

  it("honours a lower configured minimum", () => {
    const history = fixtureSeasonalHistory("turbidity", { 2024: [12], 2025: [14] });
    const outcome = calculateSeasonalBaseline(
      request({
        history,
        parameters: { ...SEASONAL_PARAMETERS, minimumSampleCount: 2 },
      }),
    );

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;
    expect(outcome.baseline.baselineValue).toBe(13);
    expect(outcome.baseline.sampleCount).toBe(2);
  });

  it("reports insufficient_seasonal_history when the sample basis cannot divide", () => {
    const history = fixtureSeasonalHistory("turbidity", { 2025: [14] });
    const outcome = calculateSeasonalBaseline(
      request({
        history,
        parameters: { ...SEASONAL_PARAMETERS, minimumSampleCount: 1 },
      }),
    );

    // Sample standard deviation needs n-1 >= 1, so a single observation cannot
    // produce one even when the configured minimum allows it.
    expect(outcome).toEqual({ available: false, reason: "insufficient_seasonal_history" });
  });

  it("rejects input that is not usable arithmetic", () => {
    const outcome = sameMonthObservationsEstimator({
      indicator: "turbidity",
      featureId: FIXTURE_FEATURE_ID,
      calendarMonth: 9,
      years: [],
      samples: [
        { indicator: "turbidity", featureId: FIXTURE_FEATURE_ID, value: 1, observedAt: FIXTURE_EVALUATED_AT },
        { indicator: "turbidity", featureId: FIXTURE_FEATURE_ID, value: 3, observedAt: FIXTURE_EVALUATED_AT },
        { indicator: "turbidity", featureId: FIXTURE_FEATURE_ID, value: Number.POSITIVE_INFINITY, observedAt: FIXTURE_EVALUATED_AT },
      ],
      parameters: SEASONAL_PARAMETERS,
    });

    expect(outcome).toEqual({ resolved: false, reason: "invalid_numeric_value" });
  });
});

describe("BE-5 V1.1 seasonal baseline — calculation", () => {
  it("reports the pooled mean and sample deviation as a standard-quality seasonal baseline", () => {
    const outcome = calculateSeasonalBaseline(request());

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;

    expect(outcome.baseline.method).toBe("seasonal_monthly");
    expect(outcome.baseline.quality).toBe("standard");
    expect(outcome.baseline.baselineValue).toBe(FIXTURE_SEASONAL_BASELINE_VALUE);
    expect(outcome.baseline.standardDeviation).toBeCloseTo(
      FIXTURE_SEASONAL_BASELINE_STD_DEV,
      12,
    );
    expect(outcome.baseline.sampleCount).toBe(3);
    expect(outcome.baseline.periodStart).toBe("2023-09-01T00:00:00.000Z");
    expect(outcome.baseline.periodEnd).toBe("2025-09-01T00:00:00.000Z");
    expect(outcome.baseline.referenceRangeMultiplier).toBe(2);

    const margin = 2 * FIXTURE_SEASONAL_BASELINE_STD_DEV;
    expect(outcome.baseline.referenceRange.lowerBound).toBeCloseTo(
      FIXTURE_SEASONAL_BASELINE_VALUE - margin,
      12,
    );
    expect(outcome.baseline.referenceRange.upperBound).toBeCloseTo(
      FIXTURE_SEASONAL_BASELINE_VALUE + margin,
      12,
    );
  });

  it("uses the configured reference-range multiplier rather than a fixed 2", () => {
    const outcome = calculateSeasonalBaseline(
      request({ parameters: { ...SEASONAL_PARAMETERS, normalRangeMultiplier: 3 } }),
    );

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;
    expect(outcome.baseline.referenceRangeMultiplier).toBe(3);
  });

  it("rejects an unusable span as configuration_incomplete", () => {
    expect(
      calculateSeasonalBaseline(
        request({ parameters: { ...SEASONAL_PARAMETERS, monthSpanYears: 0 } }),
      ),
    ).toEqual({ available: false, reason: "configuration_incomplete" });
  });

  it("still honours an injected strategy through the port", () => {
    const fixed: SeasonalEstimator = (input) => ({
      resolved: true,
      baselineValue: 42,
      standardDeviation: 2,
      sampleCount: input.samples.length,
    });

    const outcome = calculateSeasonalBaseline(request({ estimator: fixed }));

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;
    expect(outcome.baseline.baselineValue).toBe(42);
    expect(outcome.baseline.sampleCount).toBe(3);
  });

  it("propagates a strategy that refuses to resolve rather than substituting one", () => {
    const unresolved: SeasonalEstimator = () => ({
      resolved: false,
      reason: "seasonal_aggregation_unresolved",
    });

    expect(calculateSeasonalBaseline(request({ estimator: unresolved }))).toEqual({
      available: false,
      reason: "seasonal_aggregation_unresolved",
    });
  });

  it("hands a strategy both views of the eligible set", () => {
    let captured: SeasonalAggregationInput | null = null;
    const inspecting: SeasonalEstimator = (input) => {
      captured = input;
      return {
        resolved: true,
        baselineValue: FIXTURE_SEASONAL_BASELINE_VALUE,
        standardDeviation: FIXTURE_SEASONAL_BASELINE_STD_DEV,
        sampleCount: input.samples.length,
      };
    };

    calculateSeasonalBaseline(request({ estimator: inspecting }));

    expect(captured).not.toBeNull();
    if (captured === null) return;
    const seen = captured as SeasonalAggregationInput;
    expect(seen.calendarMonth).toBe(9);
    expect(seen.samples.map((sample) => sample.value)).toEqual([12, 13, 14]);
    expect(seen.years.map((group) => group.year)).toEqual([2023, 2024, 2025]);
    expect(seen.years.every((group) => group.samples.length === 1)).toBe(true);
    expect(seen.parameters.minimumSampleCount).toBe(FIXTURE_SEASONAL_MINIMUM_SAMPLES);
  });

  it("rejects a strategy result that is not usable arithmetic", () => {
    const bad: SeasonalEstimator = () => ({
      resolved: true,
      baselineValue: Number.NaN,
      standardDeviation: 1,
      sampleCount: 3,
    });

    expect(calculateSeasonalBaseline(request({ estimator: bad }))).toEqual({
      available: false,
      reason: "invalid_numeric_value",
    });
  });
});

describe("BE-5 V1.1 seasonal scope — exclusions", () => {
  it("excludes observations from other calendar months", () => {
    const august = fixtureSeasonalHistory("turbidity", { 2023: [12], 2024: [13], 2025: [14] }, "08");

    // Only September history may contribute; August readings are not comparables.
    expect(calculateSeasonalBaseline(request({ history: august }))).toEqual({
      available: false,
      reason: "no_seasonal_history",
    });
  });

  it("excludes the evaluation year's own month from its baseline", () => {
    const currentYear = fixtureSeasonalHistory("turbidity", { 2026: [12, 13, 14] });

    expect(calculateSeasonalBaseline(request({ history: currentYear }))).toEqual({
      available: false,
      reason: "no_seasonal_history",
    });
  });

  it("includes the oldest year inside the span and excludes anything older", () => {
    const boundary = fixtureSeasonalHistory("turbidity", { 2023: [12, 15] });
    const tooOld = fixtureSeasonalHistory("turbidity", { 2022: [12, 13, 14] });

    const boundaryOutcome = calculateSeasonalBaseline(
      request({
        history: [...boundary, ...tooOld],
        parameters: { ...SEASONAL_PARAMETERS, minimumSampleCount: 2 },
      }),
    );

    expect(boundaryOutcome.available).toBe(true);
    if (!boundaryOutcome.available) return;
    // September 2023 is the oldest year inside a 3-year span of the evaluated
    // September 2026; the 2022 scenes fall outside it and must not be pooled.
    expect(boundaryOutcome.baseline.sampleCount).toBe(2);
    expect(boundaryOutcome.baseline.baselineValue).toBe(13.5);
    expect(boundaryOutcome.baseline.periodStart).toBe("2023-09-01T00:00:00.000Z");
    expect(boundaryOutcome.baseline.periodEnd).toBe("2023-09-02T00:00:00.000Z");
  });

  it("excludes another indicator and another monitoring feature", () => {
    const outcome = calculateSeasonalBaseline(
      request({
        history: [
          ...SEASONAL_HISTORY,
          ...fixtureSeasonalHistory("chlorophyll", { 2023: [900], 2024: [900], 2025: [900] }),
          ...fixtureSeasonalHistory(
            "turbidity",
            { 2023: [900], 2024: [900], 2025: [900] },
            "09",
            FIXTURE_OTHER_FEATURE_ID,
          ),
        ],
      }),
    );

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;
    // Only this indicator/feature's three September readings reached the rule.
    expect(outcome.baseline.sampleCount).toBe(3);
    expect(outcome.baseline.baselineValue).toBe(FIXTURE_SEASONAL_BASELINE_VALUE);
  });

  it("excludes the observation being evaluated from its own baseline", () => {
    const history = [
      ...SEASONAL_HISTORY,
      {
        indicator: "turbidity" as const,
        featureId: FIXTURE_FEATURE_ID,
        value: 999,
        observedAt: "2024-09-09T00:00:00.000Z",
        observationId: "obs-current",
      },
    ];

    const outcome = calculateSeasonalBaseline(
      request({ history, excludeObservationId: "obs-current" }),
    );

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;
    // The 999 reading would dominate the mean if it were not excluded.
    expect(outcome.baseline.sampleCount).toBe(3);
    expect(outcome.baseline.baselineValue).toBe(FIXTURE_SEASONAL_BASELINE_VALUE);
  });

  it("honours a supplied quality eligibility rule", () => {
    const outcome = calculateSeasonalBaseline(
      request({
        isEligible: (sample) => sample.value < 14,
        parameters: { ...SEASONAL_PARAMETERS, minimumSampleCount: 2 },
      }),
    );

    expect(outcome.available).toBe(true);
    if (!outcome.available) return;
    // Only the 12 and 13 readings passed the injected rule; 14 was rejected.
    expect(outcome.baseline.sampleCount).toBe(2);
    expect(outcome.baseline.baselineValue).toBe(12.5);
  });
});

describe("groupByCalendarYear", () => {
  it("groups eligible samples by year, oldest first", () => {
    const groups = groupByCalendarYear(
      fixtureSeasonalHistory("turbidity", { 2025: [14, 15], 2023: [12], 2024: [13] }),
    );

    expect(groups.map((group) => group.year)).toEqual([2023, 2024, 2025]);
    expect(groups.map((group) => group.samples.length)).toEqual([1, 1, 2]);
  });
});

describe("BE-5 V1.1 seasonal recalculation trigger", () => {
  it("computes the first time when nothing is stored yet", () => {
    expect(seasonalRecalculationTrigger({ evaluatedAt: FIXTURE_EVALUATED_AT })).toBe(
      "first_computation",
    );
    expect(
      seasonalRecalculationTrigger({ evaluatedAt: FIXTURE_EVALUATED_AT, computedAt: null }),
    ).toBe("first_computation");
  });

  it("does not recompute for every observation inside the same calendar month", () => {
    expect(
      seasonalRecalculationTrigger({
        evaluatedAt: "2026-09-14T00:00:00Z",
        computedAt: "2026-09-02T00:00:00Z",
        backfilledThrough: "2025-09-30T00:00:00Z",
      }),
    ).toBe("none");
  });

  it("recomputes when a calendar month closes", () => {
    expect(
      seasonalRecalculationTrigger({
        evaluatedAt: "2026-10-01T00:00:00Z",
        computedAt: "2026-09-30T00:00:00Z",
      }),
    ).toBe("month_closed");
  });

  it("recomputes when the same calendar month comes round in a new year", () => {
    // A September 2025 baseline drew on September 2022-2024; the September 2026
    // evaluation needs September 2023-2025, so the stored result is stale even
    // though the calendar month matches.
    expect(
      seasonalRecalculationTrigger({
        evaluatedAt: "2026-09-15T00:00:00Z",
        computedAt: "2025-09-30T00:00:00Z",
      }),
    ).toBe("month_closed");
  });

  it("recomputes when backfill newer than the stored baseline arrives", () => {
    expect(
      seasonalRecalculationTrigger({
        evaluatedAt: "2026-09-20T00:00:00Z",
        computedAt: "2026-09-02T00:00:00Z",
        backfilledThrough: "2026-09-18T00:00:00Z",
      }),
    ).toBe("backfill");
  });

  it("ignores backfill metadata that is older than or unusable beside the baseline", () => {
    expect(
      seasonalRecalculationTrigger({
        evaluatedAt: "2026-09-20T00:00:00Z",
        computedAt: "2026-09-10T00:00:00Z",
        backfilledThrough: "2026-09-05T00:00:00Z",
      }),
    ).toBe("none");
    expect(
      seasonalRecalculationTrigger({
        evaluatedAt: "2026-09-20T00:00:00Z",
        computedAt: "2026-09-10T00:00:00Z",
        backfilledThrough: "not-a-date",
      }),
    ).toBe("none");
  });

  it("recomputes rather than trusting a corrupt stored timestamp", () => {
    expect(
      seasonalRecalculationTrigger({
        evaluatedAt: FIXTURE_EVALUATED_AT,
        computedAt: "not-a-date",
      }),
    ).toBe("first_computation");
  });

  it("schedules nothing for an instant that does not exist", () => {
    expect(seasonalRecalculationTrigger({ evaluatedAt: "not-a-date" })).toBe("none");
  });
});
