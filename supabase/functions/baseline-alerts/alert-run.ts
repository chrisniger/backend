/**
 * BE-5 alert evaluation run.
 *
 * Loads the observation data a V1 evaluation needs, evaluates the configured
 * indicators and persists any alerts through the proposed V1 contract.
 *
 * The division of responsibility mirrors BE-4: this module owns orchestration
 * and failure classification and stays Edge-import-free so it can be tested
 * against a fake store, while `supabase-alert-store.ts` owns the PostgREST
 * details. A failure is reported as a failure — never as a clean run that
 * silently dropped an alert.
 */

import type {
  AlertCandidate,
  BaselineMethod,
  BaselineProvenance,
  CurrentObservation,
  IndicatorEvaluation,
  ObservationSample,
  Phase1Indicator,
  SeasonalEstimator,
  SkippedRule,
  UnavailableReason,
} from "./domain.ts";
import { PHASE1_INDICATORS } from "./domain.ts";
import { evaluateIndicators } from "./evaluation.ts";
import {
  resolveBaselineLookbackDays,
  resolveBaselineMethodPolicy,
  type AlertConfiguration,
} from "./config.ts";
import {
  AlertPersistenceError,
  SupabaseAlertSink,
  type AlertStore,
  type ObservationRow,
} from "./alert-persistence.ts";

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

export interface AlertRunDependencies {
  store: AlertStore;
  config: AlertConfiguration;
  /**
   * BE-5 indicator to the confirmed `observed_property.key` value.
   *
   * The shipped Vembanad configuration maps turbidity/chlorophyll/water extent
   * to ndti/ndci/ndwi. A deliberately incomplete injected mapping is still
   * reported as unresolved rather than causing a broad observation read.
   */
  propertyKeys: Partial<Record<Phase1Indicator, string>>;
  /**
   * Optional replacement for the shipped seasonal aggregation strategy (V1.1).
   *
   * Omitted in production: the confirmed rule — all valid same-month
   * observations across the 3-year span — is the shipped default. The port
   * exists for a reviewed rule change and for test doubles.
   */
  seasonalEstimator?: SeasonalEstimator;
  /**
   * Optional historical source filter. Omitted by default because the
   * established BE-5 baseline identity is property/indicator + feature/zone.
   */
  historicalSourceKey?: string;
}

export interface AlertRunRequest {
  regionKey: string;
  sourceKey: string;
  /**
   * Execution instant and latest-observation cutoff.
   *
   * Once an observation is resolved, its `phenomenon_time` anchors that
   * observation's baseline window and seasonal month.
   */
  evaluatedAt: string;
  /**
   * Optional explicit observations to evaluate, per indicator. When absent for
   * an indicator, the most recent observation at or before `evaluatedAt` is
   * resolved from the database.
   */
  observationIds?: Partial<Record<Phase1Indicator, string>>;
}

export interface AlertRunFailure {
  category: "configuration" | "persistence";
  message: string;
  reason?: "future_observation" | "observation_source_mismatch";
}

export interface AlertRunResult {
  status: "success" | "partial" | "failed";
  evaluatedAt: string;
  featureId: string | null;
  /**
   * Observation lookback, in days, used for this run.
   *
   * Rolling reads its configured window; the seasonal primary method
   * deliberately over-fetches and then narrows to the evaluated calendar month.
   */
  windowDays: number | null;
  /**
   * Primary baseline method resolved from configuration (V1.1: `seasonal_monthly`).
   *
   * Per-indicator provenance — including `rolling_fallback` on a fallback
   * reading — is reported in {@link baselineProvenance}, because a run can mix
   * the two when only some indicators have seasonal history.
   */
  baselineMethod: BaselineMethod | null;
  /**
   * Per-indicator `baseline_method` / `baseline_quality` for evaluated readings.
   *
   * Replaces the earlier "reduced confidence" list. A `fallback` entry is
   * scored provisionally and its alerting is disabled (`alertsEnabled: false`).
   */
  baselineProvenance: readonly BaselineProvenance[];
  alertsCreated: number;
  alertsAlreadyPresent: number;
  alerts: readonly AlertCandidate[];
  indicatorEvaluations: readonly IndicatorEvaluation[];
  skippedRules: readonly SkippedRule[];
  /** Indicators with no configured `observed_property.key`; nothing was read for them. */
  unresolvedIndicators: readonly Phase1Indicator[];
  failure?: AlertRunFailure;
}

/** Converts a persisted `NUMERIC` value, rejecting anything not finite. */
function numericValue(row: ObservationRow): number | null {
  const value = Number(row.value);
  return Number.isFinite(value) ? value : null;
}

function toCurrentObservation(
  indicator: Phase1Indicator,
  row: ObservationRow,
): CurrentObservation | null {
  const value = numericValue(row);
  if (value === null) return null;
  return {
    indicator,
    featureId: row.feature_id,
    value,
    observedAt: row.phenomenon_time,
    observationId: row.id,
  };
}

function failure(
  request: AlertRunRequest,
  category: AlertRunFailure["category"],
  message: string,
  reason?: AlertRunFailure["reason"],
): AlertRunResult {
  return {
    status: "failed",
    evaluatedAt: request.evaluatedAt,
    featureId: null,
    windowDays: null,
    baselineMethod: null,
    baselineProvenance: [],
    alertsCreated: 0,
    alertsAlreadyPresent: 0,
    alerts: [],
    indicatorEvaluations: [],
    skippedRules: [],
    unresolvedIndicators: [],
    failure: { category, message, ...(reason === undefined ? {} : { reason }) },
  };
}

/**
 * Runs one V1 alert evaluation for a monitoring feature.
 *
 * Sequence: sync the rule catalogue, resolve the feature, load each enabled
 * indicator's current observation and method-appropriate history, evaluate, and
 * persist at most one alert per observation/rule. Missing history, zero
 * variance and a missing current observation are ordinary unavailable states —
 * they are reported per indicator and never turned into an alert or a run
 * failure.
 *
 * V1.1: history is read for the configured primary method. With the seasonal
 * primary that means a wider lookback, because the seasonal filter narrows to
 * one calendar month across previous years. A reading scored by the fallback
 * method is reported in `baselineProvenance` with `quality: fallback`, and it
 * raises no alert.
 */
export async function runAlertEvaluation(
  deps: AlertRunDependencies,
  request: AlertRunRequest,
): Promise<AlertRunResult> {
  const evaluatedAtMs = Date.parse(request.evaluatedAt);
  if (!Number.isFinite(evaluatedAtMs)) {
    return failure(request, "configuration", `evaluatedAt is not a valid instant: ${request.evaluatedAt}`);
  }

  const methodPolicy = resolveBaselineMethodPolicy(deps.config.baseline);
  const lookbackDays = resolveBaselineLookbackDays(deps.config.baseline);
  if (methodPolicy === null || lookbackDays === null) {
    return failure(
      request,
      "configuration",
      "BE-5 baseline method or its parameters are not configured",
    );
  }

  const sink = new SupabaseAlertSink(deps.store);

  try {
    // `alert.rule_id` is a foreign key, so the catalogue must exist first.
    const rules = PHASE1_INDICATORS.flatMap(
      (indicator) => [...deps.config.indicators[indicator].rules],
    );
    await sink.syncRules(rules);

    const feature = await deps.store.findWholeAreaFeatureId(request.regionKey);
    if (feature.error) {
      return failure(
        request,
        "persistence",
        `feature_of_interest lookup failed: ${feature.error.message}`,
      );
    }
    if (!feature.data?.id) {
      return failure(
        request,
        "configuration",
        `no whole_area feature_of_interest found for region '${request.regionKey}'`,
      );
    }

    const featureId = feature.data.id;
    const windowDays = lookbackDays;

    const history: ObservationSample[] = [];
    const currentObservations: CurrentObservation[] = [];
    const unresolvedIndicators: Phase1Indicator[] = [];

    for (const indicator of PHASE1_INDICATORS) {
      const configuration = deps.config.indicators[indicator];
      // An indicator switched off in configuration is never queried; the
      // evaluator reports it as `indicator_disabled`.
      if (configuration === undefined || !configuration.enabled) continue;

      const propertyKey = deps.propertyKeys[indicator];
      if (!propertyKey) {
        unresolvedIndicators.push(indicator);
        continue;
      }

      const currentRow = await resolveCurrentObservation(deps.store, request, indicator, {
        propertyKey,
        featureId,
      });
      if (currentRow.error) {
        return failure(
          request,
          currentRow.error.reason === undefined ? "persistence" : "configuration",
          currentRow.error.message,
          currentRow.error.reason,
        );
      }
      if (!currentRow.data) continue;

      const current = toCurrentObservation(indicator, currentRow.data);
      // A non-finite stored value is not a measurement; the indicator is left
      // as a missing observation rather than evaluated against a bad number.
      if (!current) continue;
      currentObservations.push(current);

      const observationAtMs = Date.parse(current.observedAt);
      // The evaluator will report an invalid timestamp as an unavailable
      // baseline. Avoid issuing a malformed history query in that case.
      if (!Number.isFinite(observationAtMs)) continue;

      const windowStart = new Date(
        observationAtMs - windowDays * MILLISECONDS_PER_DAY,
      ).toISOString();
      const rows = await deps.store.findObservationHistory({
        propertyKey,
        featureId,
        from: windowStart,
        // Never let observations after the target reading enter its baseline,
        // even when an explicit historical observation is replayed much later.
        to: current.observedAt,
        // Intentionally omitted: baseline scope remains property/indicator +
        // feature/zone until source participation is separately decided.
        ...(deps.historicalSourceKey === undefined
          ? {}
          : { sourceKey: deps.historicalSourceKey }),
      });
      if (rows.error) {
        return failure(request, "persistence", `observation history read failed: ${rows.error.message}`);
      }

      for (const row of rows.data ?? []) {
        const value = numericValue(row);
        // V1 §4 excludes non-numeric history rather than coercing it.
        if (value === null) continue;
        history.push({
          indicator,
          featureId: row.feature_id,
          value,
          observedAt: row.phenomenon_time,
          observationId: row.id,
        });
      }
    }

    const evaluation = await evaluateIndicators({
      config: deps.config,
      featureId,
      history,
      currentObservations,
      evaluatedAt: request.evaluatedAt,
      sink,
      ...(deps.seasonalEstimator === undefined
        ? {}
        : { seasonalEstimator: deps.seasonalEstimator }),
    });

    // V1.1: every evaluated reading reports the method that scored it and the
    // quality of that baseline, so a dashboard can never present a provisional
    // fallback result as a seasonal one.
    const baselineProvenance: BaselineProvenance[] = evaluation.indicatorEvaluations
      .filter((entry) => entry.evaluated === true)
      .map((entry) => ({
        indicator: entry.indicator,
        method: entry.reportedMethod,
        quality: entry.quality,
        alertsEnabled: entry.alertsEnabled,
      }));

    console.info("[BE-5] alert evaluation completed", {
      regionKey: request.regionKey,
      sourceKey: request.sourceKey,
      featureId,
      evaluatedAt: request.evaluatedAt,
      windowDays,
      baselineMethod: methodPolicy.primary,
      baselineProvenance,
      alertsCreated: evaluation.alertsCreated,
      alertsAlreadyPresent: evaluation.alertsAlreadyPresent,
      unresolvedIndicators,
      unavailable: evaluation.indicatorEvaluations
        .filter((entry) => entry.evaluated === false)
        .map((entry) => ({
          indicator: entry.indicator,
          reason: (entry as { reason: UnavailableReason }).reason,
        })),
    });

    return {
      status: unresolvedIndicators.length > 0 ? "partial" : "success",
      evaluatedAt: request.evaluatedAt,
      featureId,
      windowDays,
      baselineMethod: methodPolicy.primary,
      baselineProvenance,
      alertsCreated: evaluation.alertsCreated,
      alertsAlreadyPresent: evaluation.alertsAlreadyPresent,
      alerts: evaluation.alerts,
      indicatorEvaluations: evaluation.indicatorEvaluations,
      skippedRules: evaluation.skippedRules,
      unresolvedIndicators,
    };
  } catch (error) {
    if (error instanceof AlertPersistenceError) {
      return failure(request, "persistence", error.message);
    }
    throw error;
  }
}

/** Loads the observation to evaluate: an explicit id when given, else the latest. */
async function resolveCurrentObservation(
  store: AlertStore,
  request: AlertRunRequest,
  indicator: Phase1Indicator,
  scope: { propertyKey: string; featureId: string },
) {
  type ResolutionError = { message: string; reason?: AlertRunFailure["reason"] };
  const explicitId = request.observationIds?.[indicator];
  if (explicitId) {
    const byId = await store.findObservationById(explicitId);
    if (byId.error) {
      return { data: null, error: { message: `observation lookup failed: ${byId.error.message}` } as ResolutionError };
    }
    // An explicitly requested observation belonging to another indicator or
    // feature/source is not this indicator's reading.
    if (byId.data &&
      (byId.data.property_key !== scope.propertyKey || byId.data.feature_id !== scope.featureId)) {
      return { data: null, error: null };
    }
    if (byId.data && byId.data.source_id !== request.sourceKey) {
      return {
        data: null,
        error: {
          message: `observation ${explicitId} does not match the requested indicator, feature, or source`,
          reason: "observation_source_mismatch",
        } as ResolutionError,
      };
    }
    if (byId.data) {
      const observationAtMs = Date.parse(byId.data.phenomenon_time);
      if (Number.isFinite(observationAtMs) && observationAtMs > Date.parse(request.evaluatedAt)) {
        return {
          data: null,
          error: {
            message: `future_observation: observation ${explicitId} occurs after evaluatedAt`,
            reason: "future_observation",
          } as ResolutionError,
        };
      }
    }
    return { data: byId.data, error: null };
  }

  const latest = await store.findLatestObservation({
    propertyKey: scope.propertyKey,
    featureId: scope.featureId,
    sourceKey: request.sourceKey,
    atOrBefore: request.evaluatedAt,
  });
  if (latest.error) {
    return { data: null, error: { message: `latest observation read failed: ${latest.error.message}` } };
  }
  return { data: latest.data, error: null };
}
