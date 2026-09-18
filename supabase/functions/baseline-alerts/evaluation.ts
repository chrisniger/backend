/**
 * BE-5 alert evaluation orchestration.
 *
 * Runs the baseline, deviation and rule stages for each configured Phase 1
 * indicator of one monitoring feature and hands any alert candidates to the
 * alert sink.
 *
 * The orchestrator's most important job is honest bookkeeping: an indicator
 * without a current observation, without enough history, without an approved
 * direction or without a usable deviation score is reported with an explicit
 * reason and never turns into an alert. That mirrors the BE-4 rule that
 * unusable satellite data produces a no-data outcome rather than a fabricated
 * measurement.
 *
 * V1.1 adds one more such state: a reading scored against a **fallback**
 * baseline is evaluated and reported with its provisional deviation score, but
 * its alerting is disabled, so no alert is emitted for it.
 */

import type {
  AlertCandidate,
  CurrentObservation,
  EvaluationResult,
  IndicatorEvaluation,
  ObservationSample,
  QualityEligibility,
  SeasonalEstimator,
  SkippedRule,
  UnavailableReason,
} from "./domain.ts";
import { PHASE1_INDICATORS } from "./domain.ts";
import { resolveIndicatorBaseline } from "./baseline-selection.ts";
import { baselineAlertsEnabled, reportedBaselineMethod } from "./baseline-method.ts";
import { calculateDeviation } from "./deviation.ts";
import { evaluateRules } from "./rules.ts";
import { emitAlerts, type AlertSink } from "./alerts.ts";
import { isConfigured, type AlertConfiguration } from "./config.ts";

export interface EvaluationInput {
  readonly config: AlertConfiguration;
  /** Historical observations for any indicator or feature; filtered per baseline. */
  readonly history: readonly ObservationSample[];
  /**
   * The monitoring feature being evaluated.
   *
   * V1 §4 scopes baselines to `property_key + feature_id`, so one evaluation
   * pass covers one feature: readings from another feature of the same
   * indicator never enter this feature's baseline.
   */
  readonly featureId: string;
  /** Current persisted BE-4 observations. Absent indicators are simply missing. */
  readonly currentObservations: readonly CurrentObservation[];
  /** Execution instant retained as run metadata. */
  readonly evaluatedAt: string;
  readonly sink: AlertSink;
  readonly isEligible?: QualityEligibility;
  /**
   * Optional replacement for the shipped seasonal aggregation strategy (V1.1).
   *
   * Omitted in production: the confirmed rule — all valid same-month
   * observations across the 3-year span — is the shipped default. This port
   * exists for a reviewed rule change and for test doubles.
   */
  readonly seasonalEstimator?: SeasonalEstimator;
}

/** Evaluates one indicator, returning either its score or the reason it has none. */
function evaluateIndicator(
  input: EvaluationInput,
  indicator: (typeof PHASE1_INDICATORS)[number],
): {
  evaluation: IndicatorEvaluation;
  candidates: readonly AlertCandidate[];
  skipped: readonly SkippedRule[];
} {
  const configuration = input.config.indicators[indicator];
  const unavailable = (reason: UnavailableReason) => ({
    evaluation: { indicator, evaluated: false as const, reason },
    candidates: [] as readonly AlertCandidate[],
    skipped: [] as readonly SkippedRule[],
  });

  if (!configuration.enabled) return unavailable("indicator_disabled");

  // An undecided method, window, seasonal span or variance basis means no
  // baseline can be established; the selection layer reports
  // `configuration_incomplete` for that case, and nothing downstream is scored.

  // Without a direction the score's sign is meaningless, so it is reported as
  // unconfigured rather than assumed.
  if (!isConfigured(configuration.direction)) return unavailable("configuration_incomplete");

  const current = input.currentObservations.find(
    (observation) =>
      observation.indicator === indicator && observation.featureId === input.featureId,
  );
  if (!current) return unavailable("missing_observation");

  // V1.1: the primary seasonal method runs first and the configured fallback is
  // used only when there is no seasonal history yet, in which case the returned
  // baseline carries `quality: fallback` and alerting is disabled for it.
  const baselineOutcome = resolveIndicatorBaseline({
    config: input.config,
    indicator,
    featureId: input.featureId,
    // The baseline belongs to the observation being evaluated. In particular,
    // replaying an explicit historical observation must use that observation's
    // calendar month/window, not the later instant at which the replay runs.
    windowEnd: current.observedAt,
    history: input.history,
    excludeObservationId: current.observationId,
    ...(input.isEligible === undefined ? {} : { isEligible: input.isEligible }),
    ...(input.seasonalEstimator === undefined
      ? {}
      : { estimator: input.seasonalEstimator }),
  });
  if (baselineOutcome.available === false) return unavailable(baselineOutcome.reason);

  const deviationOutcome = calculateDeviation(
    current.value,
    baselineOutcome.baseline,
    configuration.direction.value,
  );
  if (deviationOutcome.calculable === false) return unavailable(deviationOutcome.reason);

  // V1.1: a fallback baseline still yields a provisional deviation score, but no
  // environmental alert may be raised while the fallback method is in use.
  const quality = baselineOutcome.baseline.quality;
  const alertsEnabled = baselineAlertsEnabled(quality);

  const { candidates, skipped } = evaluateRules(
    current,
    deviationOutcome.deviation,
    configuration.rules,
    { alertsEnabled },
  );

  return {
    evaluation: {
      indicator,
      evaluated: true,
      currentValue: current.value,
      observedAt: current.observedAt,
      baseline: baselineOutcome.baseline,
      method: baselineOutcome.baseline.method,
      reportedMethod: reportedBaselineMethod(baselineOutcome.baseline.method, quality),
      quality,
      alertsEnabled,
      deviationScore: deviationOutcome.deviation.deviationScore,
      zScore: deviationOutcome.deviation.zScore,
      direction: deviationOutcome.deviation.direction,
    },
    candidates,
    skipped,
  };
}

/**
 * Evaluates every configured Phase 1 indicator and emits the resulting alerts.
 *
 * Phase 2 indicators are absent from this path entirely: they have no enabled
 * configuration and no rules, so no coliform, dissolved oxygen or salinity
 * alert can be produced even if a caller supplies such an observation.
 *
 * A sink failure propagates. Silently swallowing it would report a clean pass
 * while the alert was never recorded, which is worse than a visible error.
 */
export async function evaluateIndicators(input: EvaluationInput): Promise<EvaluationResult> {
  const indicatorEvaluations: IndicatorEvaluation[] = [];
  const candidates: AlertCandidate[] = [];
  const skippedRules: SkippedRule[] = [];

  for (const indicator of PHASE1_INDICATORS) {
    const configuration = input.config.indicators[indicator];
    if (configuration === undefined) continue;

    const outcome = evaluateIndicator(input, indicator);
    indicatorEvaluations.push(outcome.evaluation);
    candidates.push(...outcome.candidates);
    skippedRules.push(...outcome.skipped);
  }

  const emission = await emitAlerts(input.sink, candidates);

  return {
    indicatorEvaluations,
    alerts: candidates,
    skippedRules,
    alertsCreated: emission.created,
    alertsAlreadyPresent: emission.alreadyPresent,
  };
}
