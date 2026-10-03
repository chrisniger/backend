/**
 * BE-4 request parsing and defaults.
 *
 * Split out of the Edge entrypoint so the accepted request shape and its
 * limits are runtime-neutral and unit-testable without the Deno runtime. The
 * module only validates; it never reads credentials or touches the database.
 *
 * The date-span bound is server-side defense in depth (audit F-12): DO-3
 * already bounds its scheduled window, but BE-4 is also reachable as a manual
 * endpoint, so the boundary must not depend on the caller honouring the
 * documented limit.
 */

import type { IngestionRequest } from "./domain.ts";
import {
  assertPhase1RegionSource,
  PHASE1_AGGREGATION_INTERVAL,
  PHASE1_REGION_KEY,
  PHASE1_SOURCE_KEY,
} from "../_shared/phase1-scope.ts";
import { VEMBANAD_BBOX } from "./processing.ts";

// Confirmed seeded identifiers from BE-2 Migration 1.
export const BE4_REGION_KEY = PHASE1_REGION_KEY;
export const BE4_SOURCE_KEY = PHASE1_SOURCE_KEY;
export const BE4_DEFAULT_LOOKBACK_DAYS = 30;
export const BE4_DEFAULT_MAX_CLOUD_COVERAGE = 30;
export const BE4_APPROVED_AGGREGATION_INTERVAL = PHASE1_AGGREGATION_INTERVAL;
export const BE4_DEFAULT_PROCESSING_VERSION = "be-4-migration1-v1";
export const BE4_APPROVED_PROCESSING_VERSIONS = [
  BE4_DEFAULT_PROCESSING_VERSION,
  "do-3-scheduled-v1",
] as const;

/**
 * Inclusive maximum calendar-day span a single request may cover.
 *
 * This matches the widest approved scheduled window (DO-3
 * `SCHEDULED_MAX_LOOKBACK_DAYS = 31`). The boundary's own default request
 * spans 31 inclusive days, so the shipped manual usage stays valid; a caller
 * asking for a wider range is rejected rather than silently issued against the
 * provider.
 */
export const BE4_MAX_SPAN_DAYS = 31;

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** UTC `YYYY-MM-DD` date of an instant. */
export function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function defaultIngestionRequest(now: Date = new Date()): IngestionRequest {
  const from = new Date(now.getTime() - BE4_DEFAULT_LOOKBACK_DAYS * MILLISECONDS_PER_DAY);
  return {
    regionKey: BE4_REGION_KEY,
    sourceKey: BE4_SOURCE_KEY,
    bbox: VEMBANAD_BBOX,
    fromDate: isoDate(from),
    toDate: isoDate(now),
    aggregationInterval: "P1D",
    maxCloudCoverage: BE4_DEFAULT_MAX_CLOUD_COVERAGE,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Millisecond instant of a `YYYY-MM-DD` UTC day, or `null` when it is not a
 * real calendar date.
 *
 * The round-trip check matters: JavaScript rolls an out-of-range day over
 * (`2026-02-31` parses as `2026-03-03`), so a parse that merely succeeds would
 * accept a date the caller could not have meant.
 */
function utcDayInstant(date: string): number | null {
  if (!ISO_DATE.test(date)) return null;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  if (parsed.toISOString().slice(0, 10) !== date) return null;
  return parsed.getTime();
}

/**
 * Inclusive span in whole calendar days between two `YYYY-MM-DD` dates.
 * `null` when either date is malformed or not a real calendar date.
 */
export function dateSpanDays(fromDate: string, toDate: string): number | null {
  const from = utcDayInstant(fromDate);
  const to = utcDayInstant(toDate);
  if (from === null || to === null) return null;

  return Math.floor((to - from) / MILLISECONDS_PER_DAY) + 1;
}

/**
 * Parses a request body onto the confirmed request shape.
 *
 * Throws a plain `Error` with a caller-safe message for a malformed request;
 * the boundary maps that to a `400 validation` response.
 */
export function parseIngestionRequest(body: unknown, now: Date = new Date()): IngestionRequest {
  const defaults = defaultIngestionRequest(now);
  if (!isRecord(body)) return defaults;

  // Validate the original values, not their parsed/defaulted forms, so null,
  // numbers, empty strings, and arbitrary caller scope cannot become defaults.
  assertPhase1RegionSource(body.regionKey, body.sourceKey);

  const request: IngestionRequest = {
    regionKey: typeof body.regionKey === "string" && body.regionKey.length > 0
      ? body.regionKey
      : defaults.regionKey,
    sourceKey: typeof body.sourceKey === "string" && body.sourceKey.length > 0
      ? body.sourceKey
      : defaults.sourceKey,
    bbox: defaults.bbox,
    fromDate: typeof body.fromDate === "string" ? body.fromDate : defaults.fromDate,
    toDate: typeof body.toDate === "string" ? body.toDate : defaults.toDate,
    aggregationInterval: body.aggregationInterval === undefined
      ? defaults.aggregationInterval
      : typeof body.aggregationInterval === "string"
        ? body.aggregationInterval
        : "",
    maxCloudCoverage: typeof body.maxCloudCoverage === "number"
      ? body.maxCloudCoverage
      : defaults.maxCloudCoverage,
    processingVersion: body.processingVersion === undefined
      ? undefined
      : typeof body.processingVersion === "string"
        ? body.processingVersion
        : "",
  };

  if (request.aggregationInterval !== BE4_APPROVED_AGGREGATION_INTERVAL) {
    throw new Error("aggregationInterval is not supported for Phase 1 ingestion");
  }
  if (
    request.processingVersion !== undefined &&
    !(BE4_APPROVED_PROCESSING_VERSIONS as readonly string[]).includes(request.processingVersion)
  ) {
    throw new Error("processingVersion is not approved for Phase 1 ingestion");
  }

  if (!ISO_DATE.test(request.fromDate) || !ISO_DATE.test(request.toDate)) {
    throw new Error("fromDate and toDate must use YYYY-MM-DD format");
  }

  const span = dateSpanDays(request.fromDate, request.toDate);
  if (span === null) {
    throw new Error("fromDate and toDate are not valid calendar dates");
  }
  if (span < 1) {
    throw new Error("fromDate must not be after toDate");
  }
  if (span > BE4_MAX_SPAN_DAYS) {
    throw new Error(
      `fromDate and toDate may span at most ${BE4_MAX_SPAN_DAYS} days inclusive`,
    );
  }

  if (!Number.isFinite(request.maxCloudCoverage) || request.maxCloudCoverage < 0 || request.maxCloudCoverage > 100) {
    throw new Error("maxCloudCoverage must be between 0 and 100");
  }

  return request;
}
