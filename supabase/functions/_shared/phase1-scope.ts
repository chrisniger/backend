/** Approved Phase 1 ingestion scope shared by BE-4 and BE-5 boundaries. */
export const PHASE1_REGION_KEY = "vembanad";
export const PHASE1_SOURCE_KEY = "sentinel-2-l2a";
export const PHASE1_AGGREGATION_INTERVAL = "P1D";

/** Throws bounded, caller-safe validation errors for unsupported scope. */
export function assertPhase1RegionSource(regionKey: unknown, sourceKey: unknown): void {
  if (regionKey !== undefined && regionKey !== PHASE1_REGION_KEY) {
    throw new Error("regionKey is not supported for Phase 1");
  }
  if (sourceKey !== undefined && sourceKey !== PHASE1_SOURCE_KEY) {
    throw new Error("sourceKey is not supported for Phase 1");
  }
}
