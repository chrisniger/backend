/**
 * Schema-independent domain types for the BE-4 ingestion boundary.
 *
 * These types describe the result that a future Supabase adapter must map to
 * the confirmed schema. They intentionally contain no table, column, enum, or
 * database identifier assumptions.
 */

import type { BudgetMeasurementUnit } from "./budget-domain.ts";
import type { UnusableDataReason } from "./processing.ts";

export const PHASE1_INDICATORS = ["ndti", "ndci", "ndwi"] as const;
export type Phase1Indicator = (typeof PHASE1_INDICATORS)[number];

export type BoundingBox = readonly [number, number, number, number];

export interface IngestionRequest {
  regionKey: string;
  sourceKey: string;
  bbox: BoundingBox;
  fromDate: string;
  toDate: string;
  aggregationInterval?: string;
  maxCloudCoverage?: number;
  processingVersion?: string;
}

/** Quality metadata supplied by a provider adapter when the provider exposes it. */
export interface ProviderQualitySignals {
  cloudCoverage?: number;
  cloudCoverageLimit?: number;
}

/** Payload sizes and status of one provider attempt, when the adapter exposes them. */
export interface ProviderRequestMetrics {
  requestBytes: number | null;
  responseBytes: number | null;
  httpStatus: number | null;
}

export interface ProviderStatistics {
  response: unknown;
  quality?: ProviderQualitySignals;
  /** Present when the provider adapter can measure the attempt; absent otherwise. */
  metrics?: ProviderRequestMetrics;
}

export interface DomainObservation {
  indicator: Phase1Indicator;
  value: number;
  unit: "index";
  observedFrom: string;
  observedTo: string;
  regionKey: string;
  sourceKey: string;
  quality: {
    state: "usable";
    usableSampleCount: number;
    waterFraction: number;
    /** Provider band standard deviation, present only when the API returns it. */
    stdDev?: number;
  };
  provenance: {
    provider: "copernicus-data-space";
    collection: "sentinel-2-l2a";
    processingVersion: string;
  };
}

export type DomainNoDataReason = UnusableDataReason | "cloud_cover";
export type DomainIngestionStatus = "success" | "partial" | "no_data" | "failed";
export type DomainErrorCategory =
  | "configuration"
  | "authentication"
  | "provider"
  | "timeout"
  | "invalid_response"
  | "processing"
  | "persistence"
  | "validation"
  | "unknown";

export interface IngestionFailure {
  category: DomainErrorCategory;
  message: string;
}

/**
 * Write-level accounting for one run, so a caller (DO-3) can tell an
 * idempotent repeat from a genuine partial without re-deriving it from the
 * database.
 *
 * `duplicatesSkipped` is expected on any repeat ingestion of an already
 * persisted satellite day and is NOT a failure; `unresolved` counts the
 * observations that could not be written because their confirmed
 * `observed_property.key` is not configured and IS the genuine failure.
 */
export interface IngestionPersistenceSummary {
  /** Observations produced by processing and handed to persistence. */
  attempted: number;
  /** Rows newly created by this run. */
  created: number;
  /** Rows the confirmed unique key already held and left untouched. */
  duplicatesSkipped: number;
  /** Observations that could not be written (unresolved property key). */
  unresolved: number;
}

export interface IngestionSuccessResult {
  status: "success" | "partial";
  request: IngestionRequest;
  observations: DomainObservation[];
  recordsProcessed: number;
  /**
   * Indicators that could not be persisted because a deliberately supplied
   * property-key mapping was incomplete. Empty when every observation was written.
   */
  unresolvedIndicators: Phase1Indicator[];
  /** Created / duplicate / attempted / genuinely unresolved counts. */
  persistence: IngestionPersistenceSummary;
  noDataReason?: undefined;
  failure?: undefined;
}

export interface IngestionNoDataResult {
  status: "no_data";
  request: IngestionRequest;
  observations: [];
  recordsProcessed: 0;
  noDataReason: DomainNoDataReason;
  failure?: undefined;
}

export interface IngestionFailedResult {
  status: "failed";
  request: IngestionRequest;
  observations: [];
  recordsProcessed: 0;
  noDataReason?: undefined;
  failure: IngestionFailure;
}

/** Period accounting recorded with a credit_exhausted gap. */
export interface IngestionBudgetSnapshot {
  policyId: string | null;
  measurementUnit: BudgetMeasurementUnit | null;
  limitValue: number | null;
  usedUnits: number | null;
  accountingPeriod: string | null;
  resetsAt: string | null;
}

/**
 * Budget exhaustion stopped the request before the provider was called.
 *
 * This is deliberately its own status, not `failed` and not `no_data`: the
 * pipeline did not break and the provider did not fail, the allowance was used
 * up. Existing observations are untouched and none are fabricated for the gap.
 */
export interface IngestionCreditExhaustedResult {
  status: "credit_exhausted";
  request: IngestionRequest;
  observations: [];
  recordsProcessed: 0;
  reason: "exhausted";
  /** Phase 1 indicators this skipped request would have refreshed. */
  affectedIndicators: Phase1Indicator[];
  budgetSnapshot: IngestionBudgetSnapshot;
  noDataReason?: undefined;
  failure?: undefined;
}

export type IngestionResult =
  | IngestionSuccessResult
  | IngestionNoDataResult
  | IngestionFailedResult
  | IngestionCreditExhaustedResult;
