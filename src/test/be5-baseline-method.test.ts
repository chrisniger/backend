import { describe, expect, it } from "vitest";
import {
  baselineAlertsEnabled,
  baselineProvenance,
  isBaselineMethod,
  isBaselineQuality,
  normalizeBaselineMethodPolicy,
  reportedBaselineMethod,
  ROLLING_FALLBACK_METHOD,
  selectBaselineMethod,
  type BaselineMethodPolicy,
} from "../../supabase/functions/baseline-alerts/baseline-method";
import type { BaselineValue } from "../../supabase/functions/baseline-alerts/domain";
import {
  BE5_CONFIG_UNCONFIGURED,
  buildV1Config,
  requiresApproval,
  resolveBaselineLookbackDays,
  resolveBaselineMethodPolicy,
  resolveSeasonalParameters,
  V1_1_FALLBACK_BASELINE_METHOD,
  V1_1_FALLBACK_BASELINE_QUALITY,
  V1_1_PRIMARY_BASELINE_METHOD,
  V1_1_SEASONAL_MINIMUM_SAMPLE_COUNT,
  V1_1_SEASONAL_MONTH_SPAN_YEARS,
  V1_BASELINE_WINDOW_DAYS,
} from "../../supabase/functions/baseline-alerts/config";
import { FIXTURE_FEATURE_ID, FIXTURE_SEASONAL_BASELINE_VALUE } from "./be5-fixtures";

/** FIXTURE policy: seasonal primary, rolling fallback labelled `fallback`. */
const POLICY: BaselineMethodPolicy = {
  primary: "seasonal_monthly",
  fallback: "rolling_window",
  fallbackQuality: "fallback",
};

describe("BE-5 V1.1 baseline method policy", () => {
  it("recognises exactly the supported method and quality names", () => {
    expect(isBaselineMethod("seasonal_monthly")).toBe(true);
    expect(isBaselineMethod("rolling_window")).toBe(true);
    expect(isBaselineMethod("monthly_average")).toBe(false);
    expect(isBaselineMethod("")).toBe(false);

    expect(isBaselineQuality("standard")).toBe(true);
    expect(isBaselineQuality("fallback")).toBe(true);
    expect(isBaselineQuality("reduced")).toBe(false);
  });

  it("normalizes a self-fallback to no fallback", () => {
    // Falling back to the primary method would relabel a normal result as a
    // fallback, so it is treated as no fallback at all.
    expect(
      normalizeBaselineMethodPolicy({ ...POLICY, fallback: "seasonal_monthly" }),
    ).toBeNull();
    expect(normalizeBaselineMethodPolicy(POLICY)).toEqual(POLICY);
    expect(
      normalizeBaselineMethodPolicy({ ...POLICY, fallback: null }),
    ).toEqual({ ...POLICY, fallback: null });
  });

  it("reports the fallback method name for a rolling fallback baseline", () => {
    expect(reportedBaselineMethod("seasonal_monthly", "standard")).toBe("seasonal_monthly");
    expect(reportedBaselineMethod("rolling_window", "fallback")).toBe(
      ROLLING_FALLBACK_METHOD,
    );
    // A rolling baseline configured as the primary method keeps its own name.
    expect(reportedBaselineMethod("rolling_window", "standard")).toBe("rolling_window");
    // The seasonal method is never reported as a fallback name.
    expect(reportedBaselineMethod("seasonal_monthly", "fallback")).toBe("seasonal_monthly");
  });
});

describe("BE-5 V1.1 fallback selection and alerting", () => {
  it("uses the primary method at standard quality when it succeeds", () => {
    expect(selectBaselineMethod(POLICY, "available")).toEqual({
      method: "seasonal_monthly",
      quality: "standard",
      usedFallback: false,
    });
  });

  it("falls back only when the primary method has no history", () => {
    expect(selectBaselineMethod(POLICY, "no_history")).toEqual({
      method: "rolling_window",
      quality: "fallback",
      usedFallback: true,
    });
  });

  it("never falls back when the primary method is unavailable for another reason", () => {
    // Thin history, zero variance, malformed configuration or an unresolved
    // seasonal calculation must not silently switch the pilot to another method.
    expect(selectBaselineMethod(POLICY, "unavailable")).toBeNull();
  });

  it("reports no selection when no fallback is configured", () => {
    expect(selectBaselineMethod({ ...POLICY, fallback: null }, "no_history")).toBeNull();
  });

  it("carries a configured standard-quality fallback through unchanged", () => {
    expect(
      selectBaselineMethod({ ...POLICY, fallbackQuality: "standard" }, "no_history"),
    ).toEqual({
      method: "rolling_window",
      quality: "standard",
      usedFallback: true,
    });
  });

  it("enables alerts for a standard baseline and disables them for a fallback", () => {
    expect(baselineAlertsEnabled("standard")).toBe(true);
    expect(baselineAlertsEnabled("fallback")).toBe(false);
  });

  it("packages the reported provenance of a fallback baseline", () => {
    const baseline: BaselineValue = {
      baselineValue: FIXTURE_SEASONAL_BASELINE_VALUE,
      standardDeviation: 1,
      sampleCount: 3,
      periodStart: "2026-08-01T00:00:00.000Z",
      periodEnd: "2026-08-06T00:00:00.000Z",
      referenceRange: { lowerBound: 11, upperBound: 15 },
      referenceRangeMultiplier: 2,
      method: "rolling_window",
      quality: "fallback",
    };

    expect(baselineProvenance("turbidity", baseline)).toEqual({
      indicator: "turbidity",
      method: "rolling_fallback",
      quality: "fallback",
      alertsEnabled: false,
    });
    expect(FIXTURE_FEATURE_ID).toBeTruthy();
  });
});

describe("BE-5 V1.1 baseline method configuration", () => {
  it("ships the seasonal method as primary with the rolling fallback", () => {
    const config = buildV1Config();

    expect(config.baseline.method).toEqual({
      status: "configured",
      value: V1_1_PRIMARY_BASELINE_METHOD,
    });
    expect(config.baseline.fallbackMethod).toEqual({
      status: "configured",
      value: V1_1_FALLBACK_BASELINE_METHOD,
    });
    expect(config.baseline.fallbackQuality).toEqual({
      status: "configured",
      value: V1_1_FALLBACK_BASELINE_QUALITY,
    });
    expect(config.baseline.seasonalMonthSpanYears).toEqual({
      status: "configured",
      value: V1_1_SEASONAL_MONTH_SPAN_YEARS,
    });
    expect(config.baseline.seasonalMinimumSampleCount).toEqual({
      status: "configured",
      value: V1_1_SEASONAL_MINIMUM_SAMPLE_COUNT,
    });
  });

  it("resolves the V1.1 policy from the shipped configuration", () => {
    expect(resolveBaselineMethodPolicy(buildV1Config().baseline)).toEqual({
      primary: "seasonal_monthly",
      fallback: "rolling_window",
      fallbackQuality: "fallback",
    });
  });

  it("normalizes a rolling primary to no fallback instead of a self-fallback", () => {
    const config = buildV1Config({ baselineMethod: "rolling_window" });

    expect(resolveBaselineMethodPolicy(config.baseline)).toEqual({
      primary: "rolling_window",
      fallback: null,
      fallbackQuality: "fallback",
    });
  });

  it("keeps a distinct seasonal fallback when explicitly configured", () => {
    const config = buildV1Config({
      baselineMethod: "rolling_window",
      fallbackBaselineMethod: "seasonal_monthly",
    });

    expect(resolveBaselineMethodPolicy(config.baseline)).toEqual({
      primary: "rolling_window",
      fallback: "seasonal_monthly",
      fallbackQuality: "fallback",
    });
  });

  it("resolves no policy while any method field is undecided", () => {
    expect(resolveBaselineMethodPolicy(BE5_CONFIG_UNCONFIGURED.baseline)).toBeNull();
  });

  it("resolves the seasonal parameters from configuration", () => {
    expect(resolveSeasonalParameters(buildV1Config().baseline)).toEqual({
      monthSpanYears: V1_1_SEASONAL_MONTH_SPAN_YEARS,
      minimumSampleCount: V1_1_SEASONAL_MINIMUM_SAMPLE_COUNT,
      varianceBasis: "sample",
      normalRangeMultiplier: 2,
    });
  });

  it("applies a seasonal minimum-sample override", () => {
    expect(
      resolveSeasonalParameters(buildV1Config({ seasonalMinimumSampleCount: 3 }).baseline)
        ?.minimumSampleCount,
    ).toBe(3);
  });

  it("resolves no seasonal parameters while the span or minimum is undecided", () => {
    const config = buildV1Config();
    expect(
      resolveSeasonalParameters({
        ...config.baseline,
        seasonalMonthSpanYears: requiresApproval<number>(),
      }),
    ).toBeNull();
    expect(
      resolveSeasonalParameters({
        ...config.baseline,
        seasonalMinimumSampleCount: requiresApproval<number>(),
      }),
    ).toBeNull();
  });

  it("rejects a non-integer or non-positive seasonal span", () => {
    const config = buildV1Config();
    for (const span of [0, -1, 2.5]) {
      expect(
        resolveSeasonalParameters({
          ...config.baseline,
          seasonalMonthSpanYears: { status: "configured", value: span },
        }),
      ).toBeNull();
    }
  });

  it("rejects a seasonal minimum below the sample-variance floor", () => {
    const config = buildV1Config();
    for (const minimum of [1, 0, -3, 2.5]) {
      expect(
        resolveSeasonalParameters({
          ...config.baseline,
          seasonalMinimumSampleCount: { status: "configured", value: minimum },
        }),
      ).toBeNull();
    }
  });

  it("reads the rolling window when rolling is the primary method", () => {
    expect(
      resolveBaselineLookbackDays(buildV1Config({ baselineMethod: "rolling_window" }).baseline),
    ).toBe(V1_BASELINE_WINDOW_DAYS);
  });

  it("over-fetches history for the seasonal primary method", () => {
    // The seasonal filter narrows to one calendar month, so the query must reach
    // past every contributing year, leap years included.
    expect(resolveBaselineLookbackDays(buildV1Config().baseline)).toBe(
      (V1_1_SEASONAL_MONTH_SPAN_YEARS + 1) * 366,
    );
  });

  it("reports no lookback while the primary method's parameters are undecided", () => {
    expect(resolveBaselineLookbackDays(BE5_CONFIG_UNCONFIGURED.baseline)).toBeNull();
    expect(
      resolveBaselineLookbackDays({
        ...buildV1Config().baseline,
        seasonalMonthSpanYears: requiresApproval<number>(),
      }),
    ).toBeNull();
  });
});
