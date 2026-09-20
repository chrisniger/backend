/**
 * BE-5 V1.1 seasonal (month-of-year) baseline.
 *
 * V1.1 makes the seasonal monthly baseline the **primary** method for the
 * Vembanad pilot: each indicator is judged against the same calendar month in
 * previous years, so a monsoon-driven reading is not compared with a window
 * that blends pre-monsoon and monsoon conditions.
 *
 * The confirmed rule is:
 *
 * ```text
 * September 2026 observation
 *   -> all valid September 2023 observations
 *    + all valid September 2024 observations
 *    + all valid September 2025 observations
 *   -> seasonal September baseline
 * ```
 *
 * i.e. **all valid same-month scene observations across the span**, *not* one
 * monthly aggregate per year. The rule lives in one place,
 * {@link sameMonthObservationsEstimator}, and stays injectable
 * ({@link SeasonalEstimator}) so a reviewed change of rule does not touch the
 * seasonal scope, deviation, rule or persistence modules.
 *
 * This module owns:
 *
 * - which observations may contribute (same indicator, same monitoring
 *   feature, same calendar month, inside the configured year span, eligible,
 *   and never the observation being evaluated);
 * - the calendar-month/year grouping and the flat view handed to the strategy;
 * - assembling the reported {@link BaselineValue} (reference range, period,
 *   method and quality) from the strategy's result;
 * - whether a recomputation is due (a calendar month closed, or new backfill
 *   arrived) — the *decision* only. Scheduling itself is DO-3's.
 */

import type {
  BaselineOutcome,
  ObservationSample,
  QualityEligibility,
  ReferenceRange,
  SeasonalAggregationInput,
  SeasonalAggregationOutcome,
  SeasonalBaselineRequest,
  SeasonalEstimator,
  SeasonalMonthGroup,
} from "./domain.ts";
import {
  arithmeticMean,
  isNumericallyUsable,
  referenceRange,
  standardDeviation,
} from "./baseline.ts";

/** Method this module implements; the primary V1.1 method. */
export const SEASONAL_BASELINE_METHOD = "seasonal_monthly" as const;

/** UTC calendar month (1-12) of an instant, or `null` when it is unparseable. */
export function utcCalendarMonth(iso: string): number | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).getUTCMonth() + 1;
}

/** UTC calendar year of an instant, or `null` when it is unparseable. */
export function utcCalendarYear(iso: string): number | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).getUTCFullYear();
}

/**
 * UTC `YYYY-MM` period of an instant, or `null` when it is unparseable.
 *
 * A seasonal baseline is only reusable inside one such period: the contributing
 * years shift as soon as the evaluated month-year changes, so a September 2025
 * baseline cannot serve a September 2026 evaluation even though both are
 * September.
 */
export function utcCalendarMonthKey(iso: string): string | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${date.getUTCFullYear()}-${month}`;
}

/**
 * The shipped V1.1 seasonal aggregation rule.
 *
 * Confirmed: a calendar month contributes **all** its valid same-month
 * observations from the historical span, and the baseline is their mean and
 * standard deviation. The observations are *not* first collapsed into one
 * monthly aggregate per year.
 *
 * The minimum-sample check lives here because the estimator knows how many
 * observations the rule actually consumed. It reports
 * `insufficient_seasonal_history` rather than a baseline, and — importantly —
 * that state never permits the fallback method.
 */
export const sameMonthObservationsEstimator: SeasonalEstimator = (
  input: SeasonalAggregationInput,
): SeasonalAggregationOutcome => {
  const { samples, parameters } = input;

  const values = samples.map((sample) => sample.value);
  if (parameters.varianceBasis === "sample" && values.length < 2) {
    return { resolved: false, reason: "insufficient_seasonal_history" };
  }
  if (values.length < parameters.minimumSampleCount) {
    return { resolved: false, reason: "insufficient_seasonal_history" };
  }

  const baselineValue = arithmeticMean(values);
  const deviation = standardDeviation(values, parameters.varianceBasis);
  if (!Number.isFinite(baselineValue) || !Number.isFinite(deviation)) {
    return { resolved: false, reason: "invalid_numeric_value" };
  }

  return {
    resolved: true,
    baselineValue,
    standardDeviation: deviation,
    sampleCount: values.length,
  };
};

/** The inclusive year range a seasonal baseline draws on. */
export interface SeasonalYearWindow {
  /** 1-12; the calendar month being evaluated. */
  readonly calendarMonth: number;
  /** Oldest contributing calendar year. */
  readonly firstYear: number;
  /** Most recent contributing calendar year. */
  readonly lastYear: number;
}

/**
 * Resolves the contributing calendar years for a seasonal baseline.
 *
 * V1.1 confirmed reading: the baseline uses the previous `monthSpanYears`
 * occurrences of the evaluated calendar month. The evaluation year's own month
 * is what is being evaluated, so it is excluded from its own baseline — the
 * same principle as V1 §4 excluding the current observation. A 3-year span
 * evaluated in September 2026 therefore draws on September 2023, 2024 and 2025.
 *
 * Returns `null` when the instant or the span is unusable, so the caller
 * reports a configuration/invalid-input state rather than inventing a window.
 */
export function resolveSeasonalYearWindow(
  windowEnd: string,
  monthSpanYears: number,
): SeasonalYearWindow | null {
  if (!Number.isInteger(monthSpanYears) || monthSpanYears < 1) return null;

  const ms = Date.parse(windowEnd);
  if (!Number.isFinite(ms)) return null;

  const end = new Date(ms);
  const month = end.getUTCMonth() + 1;
  const endYear = end.getUTCFullYear();

  return {
    calendarMonth: month,
    firstYear: endYear - monthSpanYears,
    lastYear: endYear - 1,
  };
}

/**
 * Keeps only the samples that may contribute to this seasonal baseline.
 *
 * Applies V1 §4 scope (same indicator and monitoring feature), the seasonal
 * calendar-month/year window, the injected eligibility rule and the exclusion
 * of the observation currently being evaluated.
 */
function eligibleSeasonalSamples(request: SeasonalBaselineRequest): ObservationSample[] {
  const window = resolveSeasonalYearWindow(
    request.windowEnd,
    request.parameters.monthSpanYears,
  );
  if (window === null) return [];

  const isEligible = request.isEligible ?? isNumericallyUsable;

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

    const observedMs = Date.parse(sample.observedAt);
    if (!Number.isFinite(observedMs)) return false;

    const observed = new Date(observedMs);
    if (observed.getUTCMonth() + 1 !== window.calendarMonth) return false;

    const year = observed.getUTCFullYear();
    return year >= window.firstYear && year <= window.lastYear;
  });
}

/** Orders samples so the reported period reflects real chronology. */
function chronological(samples: readonly ObservationSample[]): ObservationSample[] {
  return [...samples].sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
}

/**
 * Groups eligible same-month samples by calendar year, oldest year first.
 *
 * The shipped strategy consumes the flat list; this grouped view is supplied
 * alongside it for a strategy that wants per-year structure, so such a strategy
 * does not have to re-derive the scope.
 */
export function groupByCalendarYear(
  samples: readonly ObservationSample[],
): SeasonalMonthGroup[] {
  const byYear = new Map<number, ObservationSample[]>();

  for (const sample of chronological(samples)) {
    const year = utcCalendarYear(sample.observedAt);
    if (year === null) continue;
    const group = byYear.get(year);
    if (group === undefined) byYear.set(year, [sample]);
    else group.push(sample);
  }

  return [...byYear.entries()]
    .sort(([a], [b]) => a - b)
    .map(([year, group]) => ({ year, samples: group }));
}

/**
 * Calculates the seasonal baseline for one indicator and monitoring feature.
 *
 * Order of decisions:
 *
 * 1. unusable input or span → an explicit invalid/configuration reason;
 * 2. no eligible same-month history → `no_seasonal_history`, the only state
 *    that permits the configured fallback method;
 * 3. otherwise the aggregation strategy (the shipped rule, or an injected
 *    replacement) produces the value, and its own reason is propagated when it
 *    cannot — a thin or unresolvable seasonal history is *not* a fallback case;
 * 4. the result is wrapped with the configured reference range and the seasonal
 *    method, at `standard` quality. The selection layer downgrades it to
 *    `fallback` only when it selected the fallback method.
 */
export function calculateSeasonalBaseline(
  request: SeasonalBaselineRequest,
): BaselineOutcome {
  if (!Number.isFinite(Date.parse(request.windowEnd))) {
    return { available: false, reason: "invalid_numeric_value" };
  }

  if (
    !Number.isInteger(request.parameters.monthSpanYears) ||
    request.parameters.monthSpanYears < 1
  ) {
    return { available: false, reason: "configuration_incomplete" };
  }

  const samples = chronological(eligibleSeasonalSamples(request));
  if (samples.length === 0) {
    return { available: false, reason: "no_seasonal_history" };
  }

  const calendarMonth = utcCalendarMonth(request.windowEnd);
  if (calendarMonth === null) {
    return { available: false, reason: "invalid_numeric_value" };
  }

  const estimator = request.estimator ?? sameMonthObservationsEstimator;
  const aggregation = estimator({
    indicator: request.indicator,
    featureId: request.featureId,
    calendarMonth,
    years: groupByCalendarYear(samples),
    samples,
    parameters: request.parameters,
  });

  if (aggregation.resolved === false) {
    return { available: false, reason: aggregation.reason };
  }

  const { baselineValue, standardDeviation: deviation, sampleCount } = aggregation;
  if (
    !Number.isFinite(baselineValue) ||
    !Number.isFinite(deviation) ||
    !Number.isInteger(sampleCount) ||
    sampleCount < 1
  ) {
    return { available: false, reason: "invalid_numeric_value" };
  }

  const range: ReferenceRange = referenceRange(
    baselineValue,
    deviation,
    request.parameters.normalRangeMultiplier,
  );

  return {
    available: true,
    baseline: {
      baselineValue,
      standardDeviation: deviation,
      sampleCount,
      periodStart: samples[0].observedAt,
      periodEnd: samples[samples.length - 1].observedAt,
      referenceRange: range,
      referenceRangeMultiplier: request.parameters.normalRangeMultiplier,
      method: SEASONAL_BASELINE_METHOD,
      // A freshly calculated seasonal baseline is a standard-quality result;
      // only the selection layer may label a baseline `fallback`.
      quality: "standard",
    },
  };
}

/** Why a seasonal baseline recomputation is (or is not) due. */
export type SeasonalRecalculationTrigger =
  /** No usable stored baseline exists for this indicator/feature/month yet. */
  | "first_computation"
  /** A calendar month has rolled over since the stored baseline was computed. */
  | "month_closed"
  /** Historical backfill newer than the stored baseline arrived. */
  | "backfill"
  /** The stored baseline is still current; do **not** recalculate. */
  | "none";

export interface SeasonalRecalculationInput {
  /**
   * When the stored seasonal baseline was computed, or `null`/absent when none
   * is stored for this indicator/feature/calendar month.
   */
  readonly computedAt?: string | null;
  /**
   * Newest historical observation instant already folded into the stored
   * baseline, or `null`/absent when nothing is recorded.
   */
  readonly backfilledThrough?: string | null;
  /** The instant of the current run. */
  readonly evaluatedAt: string;
}

/**
 * Decides whether a seasonal baseline must be recalculated.
 *
 * V1.1 confirmed: the seasonal baseline is recomputed when a calendar month
 * closes, or when historical backfill affecting that month is added — **not**
 * for every incoming observation. The month-close test compares the stored
 * baseline's `YYYY-MM` period with the run's: a stored September 2026 baseline
 * stays valid for the rest of September 2026, and a September 2025 baseline is
 * *not* reused for a September 2026 evaluation because its contributing years
 * were different. Repeated runs inside the same period with no new backfill
 * return {@link SeasonalRecalculationTrigger} `none`.
 *
 * This is the decision only. DO-3 owns scheduling and persistence; nothing here
 * reads a clock, writes a row or triggers a run.
 *
 * An unparseable `evaluatedAt` yields `none` (nothing can be recomputed for an
 * instant that does not exist); an unparseable stored `computedAt` is treated
 * as no stored baseline, so the run recalculates rather than trusting a
 * corrupt timestamp.
 */
export function seasonalRecalculationTrigger(
  input: SeasonalRecalculationInput,
): SeasonalRecalculationTrigger {
  const evaluatedMs = Date.parse(input.evaluatedAt);
  if (!Number.isFinite(evaluatedMs)) return "none";

  const computedAt = input.computedAt ?? null;
  if (computedAt === null || computedAt.trim().length === 0) return "first_computation";

  const computedMs = Date.parse(computedAt);
  if (!Number.isFinite(computedMs)) return "first_computation";

  if (utcCalendarMonthKey(computedAt) !== utcCalendarMonthKey(input.evaluatedAt)) {
    return "month_closed";
  }

  const backfilledThrough = input.backfilledThrough ?? null;
  if (backfilledThrough !== null && backfilledThrough.trim().length > 0) {
    const backfilledMs = Date.parse(backfilledThrough);
    // Unparseable backfill metadata is ignored rather than guessed at; a real
    // backfill will still surface as a newer usable instant.
    if (Number.isFinite(backfilledMs) && backfilledMs > computedMs) return "backfill";
  }

  return "none";
}
