/**
 * BE-5 configurable alert-rule evaluation.
 *
 * A rule compares a calculated deviation score with a configured threshold and
 * produces an alert candidate when it is breached. Thresholds, operators and
 * severities are configuration rather than code, so the V1 pilot thresholds can
 * be retuned without editing the engine.
 *
 * Display names use the project terminology. `water_extent` is never relabeled
 * as `water_level`.
 */

import type {
  AlertCandidate,
  AlertRule,
  AlertSeverity,
  CurrentObservation,
  DeviationValue,
  Phase1Indicator,
  SkippedRule,
} from "./domain.ts";

const INDICATOR_LABELS: Record<Phase1Indicator, string> = {
  turbidity: "Turbidity",
  chlorophyll: "Chlorophyll",
  water_extent: "Water extent",
};

/** Ordering used to pick the single surviving alert when several rules breach. */
const SEVERITY_RANK: Record<AlertSeverity, number> = { low: 0, moderate: 1, high: 2 };

export interface RuleEvaluationOutcome {
  readonly candidates: readonly AlertCandidate[];
  readonly skipped: readonly SkippedRule[];
}

/**
 * Duplicate-protection key for one observation/rule combination.
 *
 * V1 §9 defines the identity as `observation_id + rule_id`. The physical
 * uniqueness constraint is a BE-2 dependency, so this only defines what the
 * adapter must honour: evaluating the same observation and rule twice must
 * resolve to one alert.
 */
export function alertDedupKey(observationId: string, ruleId: string): string {
  return `${observationId}::${ruleId}`;
}

/**
 * True when the deviation score breaches the rule's operator and threshold.
 *
 * All comparisons are inclusive, matching the V1 §7 band table where Moderate
 * begins at exactly `2.0` and High at exactly `3.0`.
 */
function breaches(rule: AlertRule, deviationScore: number): boolean {
  switch (rule.operator) {
    case "deviation_above":
      return deviationScore >= rule.threshold;
    case "deviation_below":
      return deviationScore <= rule.threshold;
    case "absolute_deviation_above":
      return Math.abs(deviationScore) >= rule.threshold;
  }
}

function describe(indicator: Phase1Indicator, rule: AlertRule, deviationScore: number): string {
  const label = INDICATOR_LABELS[indicator];
  const score = deviationScore.toFixed(2);
  switch (rule.operator) {
    case "deviation_above":
      return `${label} deviation score ${score} is at or above the configured threshold ${rule.threshold}`;
    case "deviation_below":
      return `${label} deviation score ${score} is at or below the configured threshold ${rule.threshold}`;
    case "absolute_deviation_above":
      return `${label} deviation score ${score} is at or above the configured threshold ${rule.threshold} in magnitude`;
  }
}

/**
 * Reduces breaching rules to at most one alert per indicator.
 *
 * V1 §7 describes a single outcome per reading — Moderate for `>= 2.0` and
 * `< 3.0`, High for `>= 3.0` — so a score of `3.5` must produce one High alert,
 * not a Moderate alert *and* a High alert. The highest severity wins and every
 * outranked rule is reported as skipped so it stays visible.
 */
function collapseToHighestSeverity(
  candidates: readonly AlertCandidate[],
): { readonly candidates: readonly AlertCandidate[]; readonly skipped: readonly SkippedRule[] } {
  const bestByIndicator = new Map<Phase1Indicator, AlertCandidate>();
  const superseded: SkippedRule[] = [];

  for (const candidate of candidates) {
    const best = bestByIndicator.get(candidate.indicator);
    if (best === undefined) {
      bestByIndicator.set(candidate.indicator, candidate);
      continue;
    }

    if (SEVERITY_RANK[candidate.severity] > SEVERITY_RANK[best.severity]) {
      bestByIndicator.set(candidate.indicator, candidate);
      superseded.push({
        indicator: best.indicator,
        ruleId: best.ruleId,
        reason: "outranked_by_higher_severity",
      });
      continue;
    }

    superseded.push({
      indicator: candidate.indicator,
      ruleId: candidate.ruleId,
      reason: "outranked_by_higher_severity",
    });
  }

  return { candidates: [...bestByIndicator.values()], skipped: superseded };
}

export interface RuleEvaluationOptions {
  /**
   * Whether alerting is enabled for this reading.
   *
   * V1.1: `false` when the reading was scored against a fallback baseline. The
   * deviation score still exists, but no environmental alert may be raised, so
   * every enabled rule is reported as skipped with
   * `fallback_alerts_disabled`. Defaults to `true` for a standard baseline.
   */
  readonly alertsEnabled?: boolean;
}

/**
 * Evaluates the enabled rules for one current observation.
 *
 * A rule is only evaluated when the observation is valid, a deviation score
 * exists, the rule itself is enabled and alerting is enabled for the reading.
 * Anything else yields a skipped entry with an explicit reason, so an
 * unavailable input — or a provisional fallback baseline — can never become an
 * alert.
 */
export function evaluateRules(
  observation: CurrentObservation,
  deviation: DeviationValue,
  rules: readonly AlertRule[],
  options: RuleEvaluationOptions = {},
): RuleEvaluationOutcome {
  const alertsEnabled = options.alertsEnabled ?? true;
  const breached: AlertCandidate[] = [];
  const skipped: SkippedRule[] = [];

  for (const rule of rules) {
    if (rule.indicator !== observation.indicator) continue;

    if (!rule.enabled) {
      skipped.push({ indicator: rule.indicator, ruleId: rule.ruleId, reason: "rule_disabled" });
      continue;
    }

    if (!alertsEnabled) {
      skipped.push({
        indicator: rule.indicator,
        ruleId: rule.ruleId,
        reason: "fallback_alerts_disabled",
      });
      continue;
    }

    if (!Number.isFinite(rule.threshold)) {
      skipped.push({
        indicator: rule.indicator,
        ruleId: rule.ruleId,
        reason: "configuration_incomplete",
      });
      continue;
    }

    if (!breaches(rule, deviation.deviationScore)) continue;

    breached.push({
      dedupKey: alertDedupKey(observation.observationId, rule.ruleId),
      observationId: observation.observationId,
      ruleId: rule.ruleId,
      indicator: observation.indicator,
      featureId: observation.featureId,
      severity: rule.severity,
      currentValue: observation.value,
      baselineValue: deviation.baselineValue,
      deviationScore: deviation.deviationScore,
      observedAt: observation.observedAt,
      message: describe(observation.indicator, rule, deviation.deviationScore),
    });
  }

  const collapsed = collapseToHighestSeverity(breached);

  return { candidates: collapsed.candidates, skipped: [...skipped, ...collapsed.skipped] };
}
