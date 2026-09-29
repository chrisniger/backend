/**
 * DO-3 approved scheduled scope and bounded window.
 *
 * The scheduled job must not silently broaden what it ingests, so the approved
 * Phase 1 scope is a named constant here and the window is bounded the same way
 * the reviewed request limits are. Schedule cadence itself is DO-3 scheduler
 * configuration; this module only builds the request.
 */

import type { ScheduledScope } from "./domain.ts";

/** Approved Phase 1 scope (DO-3 §3.3). Do not broaden without approval. */
export const SCHEDULED_REGION_KEY = "vembanad";
export const SCHEDULED_SOURCE_KEY = "sentinel-2-l2a";
export const SCHEDULED_AGGREGATION_INTERVAL = "P1D";

/** Default re-ingestion window, in inclusive calendar days, ending today (UTC). */
export const SCHEDULED_LOOKBACK_DAYS = 30;

/** Approved cloud-coverage ceiling for the scheduled request. */
export const SCHEDULED_MAX_CLOUD_COVERAGE = 30;

/**
 * Window bounds. A scheduled window wider than this would re-issue a
 * deliberately oversized Copernicus request, so it is rejected rather than
 * silently clamped.
 */
export const SCHEDULED_MIN_LOOKBACK_DAYS = 1;
export const SCHEDULED_MAX_LOOKBACK_DAYS = 31;

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

/** Raised when the scheduled scope cannot be built from the supplied instants. */
export class ScheduledScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduledScopeError";
  }
}

/** UTC `YYYY-MM-DD` date of an instant. */
export function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/**
 * Builds the approved, bounded scope for one scheduled run.
 *
 * The window is inclusive and ends on the run's UTC calendar date, so a run on
 * 2026-09-29 with a 30-day lookback covers 2026-08-31 through 2026-09-29. Both
 * ends are re-ingested on the next run; BE-4's database-backed idempotency is
 * what makes that overlap safe.
 */
export function buildScheduledScope(
  now: Date,
  lookbackDays: number = SCHEDULED_LOOKBACK_DAYS,
): ScheduledScope {
  if (!Number.isFinite(now.getTime())) {
    throw new ScheduledScopeError("scheduled run instant is not a valid date");
  }

  if (
    !Number.isInteger(lookbackDays) ||
    lookbackDays < SCHEDULED_MIN_LOOKBACK_DAYS ||
    lookbackDays > SCHEDULED_MAX_LOOKBACK_DAYS
  ) {
    throw new ScheduledScopeError(
      `lookbackDays must be a whole number between ${SCHEDULED_MIN_LOOKBACK_DAYS} and ${SCHEDULED_MAX_LOOKBACK_DAYS}`,
    );
  }

  const to = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const from = to - (lookbackDays - 1) * MILLISECONDS_PER_DAY;

  return {
    regionKey: SCHEDULED_REGION_KEY,
    sourceKey: SCHEDULED_SOURCE_KEY,
    aggregationInterval: SCHEDULED_AGGREGATION_INTERVAL,
    fromDate: isoDate(new Date(from)),
    toDate: isoDate(new Date(to)),
    maxCloudCoverage: SCHEDULED_MAX_CLOUD_COVERAGE,
  };
}
