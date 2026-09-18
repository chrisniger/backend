/**
 * Schema-independent domain types for the BE-4 ingestion boundary.
 *
 * These types describe the result that a future Supabase adapter must map to
 * the confirmed schema. They intentionally contain no table, column, enum, or
 * database identifier assumptions.
 */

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

export interface ProviderStatistics {
  response: unknown;
  quality?: ProviderQualitySignals;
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

export type IngestionResult =
  | IngestionSuccessResult
  | IngestionNoDataResult
  | IngestionFailedResult;
