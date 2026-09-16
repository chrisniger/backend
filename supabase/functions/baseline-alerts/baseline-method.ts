/**
 * BE-5 V1.1 baseline-method policy and fallback selection.
 *
 * V1.1 introduces two baseline methods and one rule for choosing between them:
 *
 * - `seasonal_monthly` is the **primary** method for Vembanad's three Phase 1
 *   indicators;
 * - `rolling_window` is retained **only** as the fallback for a feature/zone
 *   with no seasonal history yet (a zone added later, or a future region such
 *   as the Arabian Sea corridor);
 * - a baseline produced by the fallback method carries
 *   `baseline_quality = fallback`, and **alerting is disabled** while a
 *   fallback is in use. A fallback reading still gets a provisional deviation
 *   result, but it never raises environmental alerts.
 *
 * Terminology (V1.1): the contract reports `baseline_method` and
 * `baseline_quality`. There is no "reduced confidence" score in this contract —
 * that wording belonged to the retired Confidence Score concept.
 *
 * The decision is kept separate from both calculations so neither method has to
 * know it might be a fallback, and so the policy is verifiable without running
 * a baseline. `selectBaselineMethod` is pure: it maps the primary method's
 * outcome onto a method, or reports that no method applies.
 */

import type {
  BaselineMethod,
  BaselineProvenance,
  BaselineQuality,
  BaselineValue,
  Phase1Indicator,
  ReportedBaselineMethod,
} from "./domain.ts";
import { BASELINE_METHODS, BASELINE_QUALITIES } from "./domain.ts";

/**
 * The resolved method policy.
 *
 * `fallback: null` means no fallback method is available. That is the correct
 * state when the primary method is the rolling window, because a method cannot
 * meaningfully fall back to itself.
 */
export interface BaselineMethodPolicy {
  readonly primary: BaselineMethod;
  readonly fallback: BaselineMethod | null;
  /**
   * Quality attributed to a baseline produced by the fallback method.
   *
   * V1.1 default: `fallback`. Configurable so a reviewed deployment can decide
   * otherwise, but `standard` on a fallback would present a provisional result
   * as a full one.
   */
  readonly fallbackQuality: BaselineQuality;
}

/** True when a raw string names a supported baseline method. */
export function isBaselineMethod(value: string): value is BaselineMethod {
  return (BASELINE_METHODS as readonly string[]).includes(value);
}

/** True when a raw string names a supported baseline quality. */
export function isBaselineQuality(value: string): value is BaselineQuality {
  return (BASELINE_QUALITIES as readonly string[]).includes(value);
}

/** Report name of the retained rolling method when it serves as the fallback. */
export const ROLLING_FALLBACK_METHOD = "rolling_fallback" as const;

/**
 * `baseline_method` as reported for a baseline.
 *
 * A rolling baseline that scored a fallback is reported as `rolling_fallback`,
 * matching the V1.1 naming; every other combination keeps its own method name
 * (including a rolling baseline configured as a primary method, which is a
 * legitimate non-Vembanad/test configuration).
 */
export function reportedBaselineMethod(
  method: BaselineMethod,
  quality: BaselineQuality,
): ReportedBaselineMethod {
  if (method === "rolling_window" && quality === "fallback") return ROLLING_FALLBACK_METHOD;
  return method;
}

/**
 * Whether a baseline of this quality may raise alerts.
 *
 * V1.1: seasonal/primary baselines alert; a fallback baseline is provisional and
 * must not. This is the single place that rule is expressed, so the evaluation
 * and rule modules cannot disagree about it.
 */
export function baselineAlertsEnabled(quality: BaselineQuality): boolean {
  return quality === "standard";
}

/** Packages a calculated baseline as the per-indicator provenance a run reports. */
export function baselineProvenance(
  indicator: Phase1Indicator,
  baseline: BaselineValue,
): BaselineProvenance {
  return {
    indicator,
    method: reportedBaselineMethod(baseline.method, baseline.quality),
    quality: baseline.quality,
    alertsEnabled: baselineAlertsEnabled(baseline.quality),
  };
}

/**
 * How the primary method fared for one indicator/feature.
 *
 * - `available` — the primary method produced a baseline;
 * - `no_history` — the primary method found no eligible history, which is the
 *   only state that permits the fallback;
 * - `unavailable` — the primary method could not be used for any other reason
 *   (thin history, zero variance, malformed or unresolved configuration).
 *   Falling back here would run the pilot on a different method than the one
 *   specified, so it is intentionally not allowed.
 */
export type PrimaryBaselineState = "available" | "no_history" | "unavailable";

/** The selected method and the provenance the baseline must carry. */
export interface BaselineMethodDecision {
  readonly method: BaselineMethod;
  readonly quality: BaselineQuality;
  /** True when {@link method} is the configured fallback rather than the primary. */
  readonly usedFallback: boolean;
}

/**
 * Normalizes a policy so a method never falls back to itself.
 *
 * Returns the policy unchanged when a real fallback exists, and `null` when the
 * configured fallback equals the primary method: a self-fallback would silently
 * relabel a normal primary result as a fallback.
 */
export function normalizeBaselineMethodPolicy(
  policy: BaselineMethodPolicy,
): BaselineMethodPolicy | null {
  if (policy.fallback === null) return policy;
  if (policy.fallback === policy.primary) return null;
  return policy;
}

/**
 * Picks the method a baseline must be calculated with.
 *
 * Returns `null` when no configured method can apply, so the caller reports the
 * primary method's own reason instead of substituting one. The primary method's
 * reason is what surfaces in every non-fallback case; a fallback is used only
 * for `no_history`, and only when a distinct fallback method is configured.
 */
export function selectBaselineMethod(
  policy: BaselineMethodPolicy,
  primaryState: PrimaryBaselineState,
): BaselineMethodDecision | null {
  if (primaryState === "available") {
    return { method: policy.primary, quality: "standard", usedFallback: false };
  }

  if (primaryState === "unavailable") return null;

  // `no_history` for the primary method: the only case the V1.1 fallback covers.
  if (policy.fallback === null) return null;

  return {
    method: policy.fallback,
    quality: policy.fallbackQuality,
    usedFallback: true,
  };
}
