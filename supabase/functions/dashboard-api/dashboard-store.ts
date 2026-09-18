/** Read-only storage port for the BE-6 Dashboard API. */

import type { Phase1PropertyKey } from "./domain.ts";

export interface DashboardStoreError {
  message: string;
  code?: string;
}

export interface DashboardStoreResult<T> {
  data: T | null;
  error: DashboardStoreError | null;
}

export interface RegionRow { id: string }
export interface SourceRow { id: string }
export interface FeatureRow { id: string; region_id: string; kind: string }
export interface ObservedPropertyRow { key: string; active: boolean }
export interface ObservationRow {
  id: string;
  property_key: string;
  feature_id: string;
  source_id: string;
  phenomenon_time: string;
  value: number | string;
  std_dev: number | string | null;
  sample_count: number | null;
  valid_fraction: number | string | null;
  scene_date: string | null;
}
export interface AlertRow {
  id: string;
  observation_id: string;
  rule_id: string;
  feature_id: string;
  indicator: string;
  severity: string;
  current_value: number | string;
  baseline_value: number | string;
  deviation_score: number | string;
  observed_at: string;
  message: string;
  created_at: string;
  source_id: string | null;
}

export interface DashboardStore {
  findRegion(regionId: string): Promise<DashboardStoreResult<RegionRow>>;
  findSource(sourceId: string): Promise<DashboardStoreResult<SourceRow>>;
  findFeatures(regionId: string): Promise<DashboardStoreResult<FeatureRow[]>>;
  findObservedProperties(keys: readonly Phase1PropertyKey[]): Promise<DashboardStoreResult<ObservedPropertyRow[]>>;
  findLatestObservation(query: {
    featureId: string;
    propertyKey: Phase1PropertyKey;
    sourceId?: string;
  }): Promise<DashboardStoreResult<ObservationRow>>;
  findObservationHistory(query: {
    featureIds: readonly string[];
    propertyKeys: readonly Phase1PropertyKey[];
    sourceId?: string;
    from: string;
    to: string;
    limit: number;
  }): Promise<DashboardStoreResult<ObservationRow[]>>;
  findRecentAlerts(query: {
    featureIds: readonly string[];
    sourceId?: string;
    limit: number;
  }): Promise<DashboardStoreResult<AlertRow[]>>;
}
