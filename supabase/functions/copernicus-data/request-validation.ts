import { VEMBANAD_BBOX } from "./processing.ts";
import type { IngestionRequest } from "./domain.ts";

const REGION_KEY = "vembanad";
const SOURCE_KEY = "sentinel-2-l2a";
const DEFAULT_LOOKBACK_DAYS = 30;
const DEFAULT_MAX_CLOUD_COVERAGE = 30;
const MAX_LOOKBACK_DAYS = 31;
const ALLOWED_AGGREGATION_INTERVALS = new Set(["P1D"]);

function isoDate(value: Date): string {
  return value.toISOString().split("T")[0];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultRequestAt(to: Date): IngestionRequest {
  const from = new Date(to.getTime() - DEFAULT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  return { regionKey: REGION_KEY, sourceKey: SOURCE_KEY, bbox: VEMBANAD_BBOX, fromDate: isoDate(from), toDate: isoDate(to), aggregationInterval: "P1D", maxCloudCoverage: DEFAULT_MAX_CLOUD_COVERAGE };
}

/** Validates the bounded, single-region request accepted by the ingestion job. */
export function parseIngestionRequest(body: unknown, now = new Date()): IngestionRequest {
  const defaults = defaultRequestAt(now);
  if (!isRecord(body)) throw new Error("request body must be a JSON object");
  const request: IngestionRequest = {
    regionKey: typeof body.regionKey === "string" && body.regionKey.length > 0 ? body.regionKey : defaults.regionKey,
    sourceKey: typeof body.sourceKey === "string" && body.sourceKey.length > 0 ? body.sourceKey : defaults.sourceKey,
    bbox: defaults.bbox,
    fromDate: typeof body.fromDate === "string" ? body.fromDate : defaults.fromDate,
    toDate: typeof body.toDate === "string" ? body.toDate : defaults.toDate,
    aggregationInterval: typeof body.aggregationInterval === "string" ? body.aggregationInterval : defaults.aggregationInterval,
    maxCloudCoverage: typeof body.maxCloudCoverage === "number" ? body.maxCloudCoverage : defaults.maxCloudCoverage,
    processingVersion: typeof body.processingVersion === "string" ? body.processingVersion : undefined,
  };
  if (request.regionKey !== REGION_KEY || request.sourceKey !== SOURCE_KEY) throw new Error("regionKey and sourceKey must match the configured Phase 1 scope");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(request.fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(request.toDate)) throw new Error("fromDate and toDate must use YYYY-MM-DD format");
  const from = Date.parse(`${request.fromDate}T00:00:00Z`);
  const to = Date.parse(`${request.toDate}T00:00:00Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) throw new Error("fromDate and toDate must be real calendar dates in ascending order");
  if ((to - from) / 86_400_000 + 1 > MAX_LOOKBACK_DAYS) throw new Error(`date range must not exceed ${MAX_LOOKBACK_DAYS} days`);
  if (!request.aggregationInterval || !ALLOWED_AGGREGATION_INTERVALS.has(request.aggregationInterval)) throw new Error("aggregationInterval must be one of: P1D");
  if (!Number.isFinite(request.maxCloudCoverage) || request.maxCloudCoverage < 0 || request.maxCloudCoverage > 100) throw new Error("maxCloudCoverage must be between 0 and 100");
  return request;
}
