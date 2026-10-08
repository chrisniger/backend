/**
 * Independent BE-4 ingestion orchestration.
 *
 * The orchestrator owns the domain flow and never imports Supabase clients or
 * table names. Persistence is supplied as an adapter, so provider retrieval,
 * processing, and no-data classification can run and be tested independently
 * of the confirmed database schema.
 */

import { redactBoundaryMessage } from "../_shared/redaction.ts";
import {
  evaluateDataAvailability,
  extractPhase1Indicators,
  InvalidSatelliteValueError,
  validateStatsResponse,
  type ProcessApiResponse,
} from "./processing.ts";
import {
  buildStatsPayload,
  type CopernicusClientOptions,
  fetchStatsWithMetrics,
  getAccessToken,
} from "./client.ts";
import {
  PHASE1_INDICATORS,
  type DomainObservation,
  type IngestionFailedResult,
  type IngestionPersistenceSummary,
  type IngestionRequest,
  type  IngestionResult,
  type ProviderStatistics,
} from "./domain.ts";
import {
  PersistenceError,
  type IngestionPersistenceAdapter,
  type PersistenceRunHandle,
  type PersistenceWriteSummary,
} from "./persistence.ts";
import type { BudgetReservation, BudgetReservationOutcome } from "./budget-domain.ts";
import {
  attemptFromProviderFailure,
  createRequestId,
  successfulAttempt,
  type BudgetGuard,
  type BudgetRequestContext,
  type StatisticalAttemptOutcome,
} from "./budget-guard.ts";

/** Evalscript output index that carries each Phase 1 indicator. */
const INDICATOR_BAND = {
  ndti: "B0",
  ndci: "B1",
  ndwi: "B2",
} as const;

export interface IngestionProvider {
  fetchStatistics(request: IngestionRequest): Promise<ProviderStatistics>;
}

export interface CopernicusIngestionProviderOptions extends CopernicusClientOptions {
  clientId: string;
  clientSecret: string;
}

/** Creates the provider boundary used by the production Edge Function. */
export function createCopernicusIngestionProvider(
  options: CopernicusIngestionProviderOptions,
): IngestionProvider {
  return {
    async fetchStatistics(request) {
      const token = await getAccessToken(options.clientId, options.clientSecret, options);
      const stats = await fetchStatsWithMetrics(
        token,
        buildStatsPayload({
          bbox: request.bbox,
          fromDate: request.fromDate,
          toDate: request.toDate,
          aggregationInterval: request.aggregationInterval ?? "P1D",
          maxCloudCoverage: request.maxCloudCoverage,
        }),
        options,
      );
      return {
        response: stats.response,
        metrics: {
          requestBytes: stats.metrics.requestBytes,
          responseBytes: stats.metrics.responseBytes,
          httpStatus: stats.metrics.httpStatus,
        },
      };
    },
  };
}

function finiteCloudCoverage(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : undefined;
}

function toObservation(
  indicator: (typeof PHASE1_INDICATORS)[number],
  value: number,
  entry: ProcessApiResponse["data"][number],
  request: IngestionRequest,
  processingVersion: string,
): DomainObservation {
  if (!Number.isFinite(value)) {
    throw new InvalidSatelliteValueError(`${indicator} result is not finite`);
  }

  const sampleCount = Math.min(
    ...["B0", "B1", "B2", "B5"].map((band) => entry.outputs.default.bands[band].stats.sampleCount),
  );
  const waterFraction = entry.outputs.default.bands.B5.stats.mean;

  if (!Number.isFinite(sampleCount) || sampleCount <= 0 || !Number.isFinite(waterFraction)) {
    throw new InvalidSatelliteValueError(`${indicator} quality metadata is invalid`);
  }

  // The provider only supplies a standard deviation when the Statistics API
  // returns one; it is preserved for provenance, never estimated locally.
  const indicatorStdDev = entry.outputs.default.bands[INDICATOR_BAND[indicator]].stats.stDev;
  const stdDev =
    typeof indicatorStdDev === "number" && Number.isFinite(indicatorStdDev)
      ? indicatorStdDev
      : undefined;

  return {
    indicator,
    value,
    unit: "index",
    observedFrom: entry.interval.from,
    observedTo: entry.interval.to,
    regionKey: request.regionKey,
    sourceKey: request.sourceKey,
    quality: {
      state: "usable",
      usableSampleCount: sampleCount,
      waterFraction,
      ...(stdDev === undefined ? {} : { stdDev }),
    },
    provenance: {
      provider: "copernicus-data-space",
      collection: "sentinel-2-l2a",
      processingVersion,
    },
  };
}

function buildObservations(
  response: ProcessApiResponse,
  request: IngestionRequest,
): DomainObservation[] {
  const availability = evaluateDataAvailability(response);
  if (!availability.usable) return [];

  const processingVersion = request.processingVersion ?? "be-4-migration1-v1";
  return availability.entries.flatMap((entry) => {
    const indicators = extractPhase1Indicators(entry);
    return [
      toObservation("ndti", indicators.ndti, entry, request, processingVersion),
      toObservation("ndci", indicators.ndci, entry, request, processingVersion),
      toObservation("ndwi", indicators.ndwi, entry, request, processingVersion),
    ];
  });
}

function safeFailureMessage(message: string): string {
  return redactBoundaryMessage(message);
}

function classifyFailure(error: unknown): IngestionFailedResult["failure"] {
  if (error instanceof InvalidSatelliteValueError) {
    return { category: "processing", message: safeFailureMessage(error.message) };
  }

  if (error instanceof Error && error.name === "CopernicusProviderError") {
    const code = (error as Error & { code?: string }).code;
    if (code === "configuration" || code === "authentication" || code === "timeout" || code === "invalid_response") {
      return { category: code, message: safeFailureMessage(error.message) };
    }
    return { category: "provider", message: safeFailureMessage(error.message) };
  }

  if (error instanceof PersistenceError) {
    return { category: "persistence", message: safeFailureMessage(error.message) };
  }

  if (error instanceof Error) {
    return { category: "unknown", message: safeFailureMessage(error.message) };
  }

  return { category: "unknown", message: "BE-4 ingestion failed" };
}

/**
 * Converts the persistence write summary into the caller-visible accounting.
 *
 * The unresolved count is derived from the indicators the adapter reported
 * against the observations that were actually produced, so it stays in step
 * with `unresolvedIndicators` without a second database read.
 */
function persistenceSummary(
  observations: readonly DomainObservation[],
  writeSummary: PersistenceWriteSummary,
): IngestionPersistenceSummary {
  const unresolved = observations.filter((observation) =>
    writeSummary.unresolvedIndicators.includes(observation.indicator),
  ).length;

  return {
    attempted: observations.length,
    created: writeSummary.recordsCreated,
    duplicatesSkipped: writeSummary.duplicatesSkipped,
    unresolved,
  };
}

function failureResult(request: IngestionRequest, error: unknown): IngestionFailedResult {
  return {
    status: "failed",
    request,
    observations: [],
    recordsProcessed: 0,
    failure: classifyFailure(error),
  };
}

/** Queried polygon identifier used by the only Phase 1 spatial target. */
const WHOLE_AREA_POLYGON_REF = "whole_area";

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : "BE-4 budget check failed";
}

/**
 * Maps a denied budget check onto the BE-4 result contract.
 *
 * Exhaustion becomes `credit_exhausted` (a normal operational outcome), while a
 * missing policy becomes a `configuration` failure: the guard fails closed
 * rather than silently issuing uncapped requests.
 */
function budgetDeniedResult(
  request: IngestionRequest,
  decision: Extract<BudgetReservationOutcome, { granted: false }>,
): IngestionResult {
  if (decision.reason === "not_configured") {
    return {
      status: "failed",
      request,
      observations: [],
      recordsProcessed: 0,
      failure: {
        category: "configuration",
        message: "BE-10 credit budget policy is not configured",
      },
    };
  }

  return {
    status: "credit_exhausted",
    request,
    observations: [],
    recordsProcessed: 0,
    reason: "exhausted",
    affectedIndicators: [...PHASE1_INDICATORS],
    budgetSnapshot: decision.snapshot,
  };
}

/**
 * Settles budget accounting without overriding the science result.
 *
 * A failed accounting write is logged rather than thrown: the provider outcome
 * and any observations are still valid, and a retained reservation is the
 * conservative failure mode.
 */
async function settleSafely(
  budget: BudgetGuard,
  context: BudgetRequestContext,
  reservation: BudgetReservation,
  attempt: StatisticalAttemptOutcome,
): Promise<void> {
  try {
    await budget.settle(context, reservation, attempt);
  } catch {
    console.error("[BE-4] budget accounting could not be recorded", {
      outcome: attempt.outcome,
    });
  }
}

/**
 * Runs provider retrieval and processing, then hands the domain result to the
 * persistence boundary. No database write happens before the adapter is given
 * the result, and no-data never produces fabricated indicator values.
 *
 * When a budget guard is supplied (the production path), capacity is reserved
 * atomically before the single chargeable request and reconciled afterwards. A
 * denied reservation skips the provider call entirely.
 */
export async function runIngestion(
  request: IngestionRequest,
  provider: IngestionProvider,
  persistence: IngestionPersistenceAdapter,
  budget?: BudgetGuard,
): Promise<IngestionResult> {
  let run: PersistenceRunHandle;

  try {
    run = await persistence.beginRun(request);
  } catch (error) {
    const result = failureResult(request, error);
    console.error("[BE-4] ingestion run could not start", { category: result.failure.category });
    return result;
  }

  // --- budget gate: reserve before the single chargeable request ----------
  let budgetContext: BudgetRequestContext | null = null;
  let reservation: BudgetReservation | null = null;

  if (budget) {
    budgetContext = {
      requestId: createRequestId(),
      regionKey: request.regionKey,
      sourceKey: request.sourceKey,
      polygonRef: WHOLE_AREA_POLYGON_REF,
      geometrySnapshot: {
        bbox: request.bbox,
        fromDate: request.fromDate,
        toDate: request.toDate,
      },
      runReference: run.opaqueId,
      now: new Date(),
    };

    let decision: BudgetReservationOutcome;
    try {
      decision = await budget.authorize(budgetContext);
    } catch (error) {
      const result = failureResult(request, new PersistenceError(errorMessage(error)));
      console.error("[BE-4] budget check could not complete", { category: result.failure.category });
      return result;
    }

    if (decision.granted === false) {
      const result = budgetDeniedResult(request, decision);
      try {
        await persistence.completeRun(run, result);
      } catch {
        console.error("[BE-4] failed to record the budget-guarded outcome");
      }
      console.warn("[BE-4] chargeable request skipped by the budget guard", {
        reason: decision.reason,
      });
      return result;
    }

    reservation = decision.reservation;
  }

  // Guards against settling the same attempt twice if a later processing or
  // persistence step throws after the provider call returned.
  let attemptSettled = false;

  try {
    const providerResult = await provider.fetchStatistics(request);

    // A 2XX Statistics response consumes quota even when the imagery is
    // unusable, so the attempt is settled as soon as the call returns.
    if (budget && budgetContext && reservation) {
      await settleSafely(budget, budgetContext, reservation, successfulAttempt(providerResult.metrics));
      attemptSettled = true;
    }

    const response = validateStatsResponse(providerResult.response);
    const availability = evaluateDataAvailability(response);

    if (!availability.usable) {
      const result: IngestionResult = {
        status: "no_data",
        request,
        observations: [],
        recordsProcessed: 0,
        noDataReason: providerResult.quality?.cloudCoverage !== undefined &&
          providerResult.quality.cloudCoverage > (request.maxCloudCoverage ?? 100)
          ? "cloud_cover"
          : availability.reason ?? "no_usable_pixels",
      };
      await persistence.completeRun(run, result);
      console.warn("[BE-4] no usable satellite data", { reason: result.noDataReason });
      return result;
    }

    const observations = buildObservations(response, request);
    const writeSummary = await persistence.saveObservations(run, observations);
    const writeAccounting = persistenceSummary(observations, writeSummary);
    // Status reflects genuine write failures only. A run that wrote new rows,
    // only-skipped duplicates, or a mixture of both is a success: skipping a
    // duplicate is the database doing its idempotency job, which is exactly
    // what makes DO-3's overlapping daily window safe. Only observations that
    // could not be written at all (unresolved property key) make it partial.
    const result: IngestionResult = {
      status: writeAccounting.unresolved > 0 ? "partial" : "success",
      request,
      observations,
      recordsProcessed: observations.length,
      unresolvedIndicators: writeSummary.unresolvedIndicators,
      persistence: writeAccounting,
    };
    await persistence.completeRun(run, result, writeSummary);
    console.info("[BE-4] ingestion completed", {
      status: result.status,
      recordsProcessed: result.recordsProcessed,
      recordsCreated: writeSummary.recordsCreated,
      duplicatesSkipped: writeSummary.duplicatesSkipped,
      unresolvedIndicators: writeSummary.unresolvedIndicators,
    });
    return result;
  } catch (error) {
    // Settle the reservation from the failure classification unless the success
    // path (or an earlier error) already recorded it.
    if (!attemptSettled && budget && budgetContext && reservation) {
      await settleSafely(budget, budgetContext, reservation, attemptFromProviderFailure(error));
    }
    const result = failureResult(request, error);
    try {
      await persistence.completeRun(run, result);
    } catch {
      console.error("[BE-4] failed to record ingestion failure", { category: result.failure.category });
    }
    console.error("[BE-4] ingestion failed", { category: result.failure.category });
    return result;
  }
}

/** Keeps provider error logging free of tokens, credentials, and raw response bodies. */
export function safeIngestionLog(result: IngestionResult): Record<string, unknown> {
  const log: Record<string, unknown> = {
    status: result.status,
    regionKey: result.request.regionKey,
    sourceKey: result.request.sourceKey,
    fromDate: result.request.fromDate,
    toDate: result.request.toDate,
    recordsProcessed: result.recordsProcessed,
  };

  if (result.status === "no_data") {
    log.noDataReason = result.noDataReason;
  }

  if (result.status === "failed") {
    log.errorCategory = result.failure.category;
  }

  if (result.status === "success" || result.status === "partial") {
    log.unresolvedIndicators = result.unresolvedIndicators;
    // Created / duplicate / attempted / genuine-failure counts let an operator
    // see that an all-duplicates run is an idempotent no-op, not a partial.
    log.persistence = result.persistence;
  }

  if (result.status === "credit_exhausted") {
    log.reason = result.reason;
    log.affectedIndicators = result.affectedIndicators;
    log.budgetSnapshot = result.budgetSnapshot;
  }

  return log;
}

export function validCloudCoverage(value: number | undefined): number | undefined {
  return finiteCloudCoverage(value);
}
