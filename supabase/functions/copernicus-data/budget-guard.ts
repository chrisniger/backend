/**
 * BE-10 credit budget guard.
 *
 * This is the isolated decision point the PRD requires (AC4): it is the only
 * place that decides whether a chargeable Copernicus Statistical API request may
 * proceed, and it is deliberately separate from the provider client and the
 * scientific processing so a future caching layer can replace the decision
 * without touching the rest of BE-4.
 *
 * Flow for one attempt:
 *
 *   authorize  -> atomically reserve capacity (or deny: exhausted/not_configured)
 *   ...caller issues the provider request...
 *   settle     -> reconcile the reservation and append the usage record
 *
 * Runtime-neutral: it depends only on the injected {@link BudgetStore} port.
 */

import {
  consumedUnitsFor,
  reservationDisposition,
  type BudgetReservation,
  type BudgetReservationOutcome,
  type UsageOutcome,
} from "./budget-domain.ts";
import type { BudgetStore } from "./budget-store.ts";

/**
 * Request-count units consumed by one Statistical API call.
 *
 * The CDSE Statistical API does not return a per-call cost, so the provisional
 * guard counts one unit per attempt. This is a request count, never a claim
 * about actual credit consumption.
 */
export const STATISTICAL_REQUEST_UNITS = 1;

/** Immutable context for one guarded attempt, reused for the usage record. */
export interface BudgetRequestContext {
  requestId: string;
  regionKey: string;
  sourceKey: string;
  /** Queried polygon identifier, for example `whole_area`. */
  polygonRef: string | null;
  /** Enough geometry to reconstruct the request, for example `{ bbox }`. */
  geometrySnapshot: unknown;
  runReference: string | null;
  now: Date;
}

/** Outcome and measurable detail of one attempt, recorded as usage. */
export interface StatisticalAttemptOutcome {
  outcome: UsageOutcome;
  httpStatus: number | null;
  requestBytes: number | null;
  responseBytes: number | null;
  failureClass: string | null;
  providerReportedCost: number | null;
  costUnit: string | null;
  costProvenance: string | null;
}

export interface BudgetGuard {
  /** Atomically reserve capacity, or report why the request was not allowed. */
  authorize(context: BudgetRequestContext): Promise<BudgetReservationOutcome>;
  /** Reconcile the reservation and append the usage history record. */
  settle(
    context: BudgetRequestContext,
    reservation: BudgetReservation,
    attempt: StatisticalAttemptOutcome,
  ): Promise<void>;
}

/** Correlation id for one guarded attempt. Falls back when crypto is absent. */
export function createRequestId(prefix = "copernicus"): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return `${prefix}-${cryptoApi.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** A measurable, non-billable outcome used when no request leaves the process. */
export function notAttemptedOutcome(failureClass: string | null): StatisticalAttemptOutcome {
  return {
    outcome: "not_attempted",
    httpStatus: null,
    requestBytes: null,
    responseBytes: null,
    failureClass,
    providerReportedCost: null,
    costUnit: null,
    costProvenance: "not_attempted",
  };
}

/**
 * Classifies a provider failure into a usage outcome.
 *
 * The provider codes map onto genuinely different billing situations:
 * configuration/authentication fail before the Statistics request is issued and
 * release capacity; `http` is a definitive non-2XX response and releases it;
 * `timeout` carries no response and retains it; `invalid_response` arrived as a
 * 2XX but could not be used, so it may still be billed and is treated as
 * uncertain.
 */
export function attemptFromProviderFailure(error: unknown): StatisticalAttemptOutcome {
  const code = error instanceof Error ? (error as Error & { code?: string }).code : undefined;
  const status =
    error instanceof Error && typeof (error as Error & { status?: unknown }).status === "number"
      ? (error as Error & { status: number }).status
      : null;

  if (code === "http" && status !== null) {
    return {
      outcome: "non_2xx",
      httpStatus: status,
      requestBytes: null,
      responseBytes: null,
      failureClass: "provider_http",
      providerReportedCost: null,
      costUnit: null,
      costProvenance: "not_exposed_by_provider",
    };
  }

  if (code === "timeout") {
    return {
      outcome: "timeout",
      httpStatus: null,
      requestBytes: null,
      responseBytes: null,
      failureClass: "timeout",
      providerReportedCost: null,
      costUnit: null,
      costProvenance: "not_exposed_by_provider",
    };
  }

  if (code === "invalid_response") {
    return {
      outcome: "uncertain",
      httpStatus: status ?? 200,
      requestBytes: null,
      responseBytes: null,
      failureClass: "invalid_response",
      providerReportedCost: null,
      costUnit: null,
      costProvenance: "not_exposed_by_provider",
    };
  }

  if (code === "configuration" || code === "authentication") {
    return notAttemptedOutcome(code);
  }

  // An unexpected failure after the reservation was taken: retain capacity and
  // record it as uncertain rather than assume the request was never billable.
  return {
    outcome: "uncertain",
    httpStatus: null,
    requestBytes: null,
    responseBytes: null,
    failureClass: code ?? "unknown",
    providerReportedCost: null,
    costUnit: null,
    costProvenance: "not_exposed_by_provider",
  };
}

/** Records an authenticated 2XX Statistics response, which does consume quota. */
export function successfulAttempt(metrics?: {
  httpStatus?: number | null;
  requestBytes?: number | null;
  responseBytes?: number | null;
}): StatisticalAttemptOutcome {
  return {
    outcome: "success",
    httpStatus: metrics?.httpStatus ?? 200,
    requestBytes: metrics?.requestBytes ?? null,
    responseBytes: metrics?.responseBytes ?? null,
    failureClass: null,
    providerReportedCost: null,
    costUnit: null,
    costProvenance: "not_exposed_by_provider",
  };
}

/** Optional clock, so period boundaries can be exercised deterministically. */
export interface BudgetGuardOptions {
  now?: () => Date;
}

/**
 * Builds the production guard over a budget store.
 *
 * `settle` never overrides the provider outcome; it only settles accounting. A
 * `retain` disposition deliberately skips `reconcile`, leaving the reservation
 * committed because the attempt may be billable.
 */
export function createBudgetGuard(
  store: BudgetStore,
  options: BudgetGuardOptions = {},
): BudgetGuard {
  const effectiveNow = (context: BudgetRequestContext): Date => options.now?.() ?? context.now;

  return {
    async authorize(context: BudgetRequestContext): Promise<BudgetReservationOutcome> {
      return store.reserve({
        requestId: context.requestId,
        units: STATISTICAL_REQUEST_UNITS,
        now: effectiveNow(context),
      });
    },

    async settle(
      context: BudgetRequestContext,
      reservation: BudgetReservation,
      attempt: StatisticalAttemptOutcome,
    ): Promise<void> {
      const disposition = reservationDisposition(attempt.outcome);
      if (disposition !== "retain") {
        await store.reconcile(context.requestId, disposition);
      }

      await store.recordUsage({
        requestId: context.requestId,
        occurredAt: effectiveNow(context).toISOString(),
        accountingPeriod: reservation.accountingPeriod,
        policyId: reservation.policyId,
        reservationId: reservation.reservationId,
        regionKey: context.regionKey,
        sourceKey: context.sourceKey,
        polygonRef: context.polygonRef,
        geometrySnapshot: context.geometrySnapshot,
        outcome: attempt.outcome,
        httpStatus: attempt.httpStatus,
        requestBytes: attempt.requestBytes,
        responseBytes: attempt.responseBytes,
        providerReportedCost: attempt.providerReportedCost,
        costUnit: attempt.costUnit,
        costProvenance: attempt.costProvenance,
        reservedUnits: reservation.reservedUnits,
        consumedUnits: consumedUnitsFor(attempt.outcome, reservation.reservedUnits),
        failureClass: attempt.failureClass,
        runReference: context.runReference,
      });
    },
  };
}
