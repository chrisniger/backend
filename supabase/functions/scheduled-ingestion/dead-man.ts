/**
 * DO-3 dead-man / missed-schedule monitoring (audit F-03).
 *
 * A scheduler that silently stops firing is indistinguishable from a healthy
 * job that keeps reporting success, so "did the job run recently?" has to be
 * answerable independently of the job itself.
 *
 * This module provides the smallest safe design:
 *
 * - {@link evaluateScheduleHealth} turns a last-run instant into a
 *   `healthy | stale | never_run` classification;
 * - {@link DEAD_MAN_QUERY} is a read-only query over Supabase Cron's own
 *   execution history (`cron.job_run_details`). Basic health depends only on
 *   the recorded cron start time/status and does not depend on `return_message`
 *   or a pg_net request ID; no new production table or scheduler is introduced;
 * - {@link DeadManMonitor} is the port a future health check implements, and
 *   {@link DeadManAlertSink} is where an external alert would be delivered.
 *
 * PENDING INFRASTRUCTURE APPROVAL: no external dead-man channel is approved
 * yet, so nothing here is wired into the deployed function. Shipping the
 * interface and query keeps the condition observable/queryable (an operator can
 * run {@link DEAD_MAN_QUERY}) while leaving delivery to a separate, approved
 * decision. See `docs/docs/DO-3_SCHEDULED_INGESTION.md`.
 *
 * Runtime-neutral: plain values in, plain values out, no Deno or database
 * imports.
 */

/** Proposed DO-3 cron cadence: daily at 02:30 UTC. Kept here for reference. */
export const SCHEDULED_CRON_SCHEDULE = "30 2 * * *";

/**
 * Maximum silence before the job is considered missing.
 *
 * The cadence is daily, so one missed run must be detectable without a second
 * absence being required: 26 hours leaves 2 hours of tolerance for a slow run
 * and scheduler jitter.
 */
export const DEFAULT_MAX_SILENCE_HOURS = 26;

/**
 * Read-only query for the most recent scheduled execution.
 *
 * The health signal is the cron row's execution timestamp/status only.
 * Supabase-hosted pg_cron versions may put descriptive text (for example
 * `1 row`) in `return_message`; this query deliberately does not select or
 * interpret that field. Cron's execution timestamp is sufficient for basic
 * missed-schedule detection, regardless of whether the run's work succeeded.
 *
 * Run it as a privileged operator (e.g. the SQL editor) when investigating a
 * possible missed schedule; it is not executed by the Edge Function.
 */
export const DEAD_MAN_QUERY = `
select
  detail.status        as cron_status,
  detail.start_time,
  detail.end_time
from cron.job job
join cron.job_run_details detail
  on detail.jobid = job.jobid
where job.jobname = 'blue-sentinel-do3-ingestion'
order by detail.start_time desc
limit 1;
`.trim();

export type ScheduleHealthStatus = "healthy" | "stale" | "never_run";

/** Relevant fields from a cron run row; returnMessage is deliberately opaque. */
export interface CronRunRecord {
  startTime: string | null;
  status?: string | null;
  returnMessage?: unknown;
}

export interface ScheduleHealth {
  status: ScheduleHealthStatus;
  /** The observed last run instant, ISO-8601, or `null` when none is known. */
  lastRunAt: string | null;
  /** Whole hours since the last run; `null` for `never_run`. */
  ageHours: number | null;
  maxSilenceHours: number;
}

const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;

/** Classifies a cron row while deliberately ignoring its arbitrary return text. */
export function evaluateCronRunHealth(
  run: CronRunRecord | null,
  now: Date,
  maxSilenceHours: number = DEFAULT_MAX_SILENCE_HOURS,
): ScheduleHealth {
  if (run === null) return evaluateScheduleHealth(null, now, maxSilenceHours);
  return evaluateScheduleHealth(run.startTime, now, maxSilenceHours, run.status);
}

/**
 * Classifies whether the scheduled job ran recently enough.
 *
 * An absent or unparseable timestamp is `never_run` rather than `healthy`:
 * failing closed means a broken run-history query cannot look like a healthy
 * schedule.
 */
export function evaluateScheduleHealth(
  lastRunAt: string | null,
  now: Date,
  maxSilenceHours: number = DEFAULT_MAX_SILENCE_HOURS,
  lastRunStatus?: string | null,
): ScheduleHealth {
  if (lastRunAt === null || lastRunAt.trim().length === 0) {
    return { status: "never_run", lastRunAt: null, ageHours: null, maxSilenceHours };
  }

  const last = Date.parse(lastRunAt);
  if (Number.isNaN(last)) {
    return { status: "never_run", lastRunAt: null, ageHours: null, maxSilenceHours };
  }

  const ageHours = (now.getTime() - last) / MILLISECONDS_PER_HOUR;
  return {
    // A recent cron attempt is not healthy when pg_cron records its execution
    // as failed. Null/unknown status preserves compatibility with callers that
    // only have the execution timestamp.
    status: ageHours > maxSilenceHours || lastRunStatus === "failed" ? "stale" : "healthy",
    lastRunAt: new Date(last).toISOString(),
    ageHours,
    maxSilenceHours,
  };
}

/** Supplies the last observed run instant. Backed by {@link DEAD_MAN_QUERY}. */
export interface ScheduleRunHistory {
  lastRunAt(now: Date): Promise<string | null>;
}

export interface DeadManMonitor {
  check(now: Date): Promise<ScheduleHealth>;
}

/**
 * External dead-man delivery port.
 *
 * No channel is approved yet, so this exists as the seam a future, approved
 * notifier implements; it is intentionally not called by anything deployed.
 */
export interface DeadManAlertSink {
  alert(health: ScheduleHealth): Promise<void>;
}

/**
 * Builds a monitor over a run-history source.
 *
 * A history read failure is reported as `never_run`, so a broken query is
 * visible as a missing schedule instead of silently passing.
 */
export function createDeadManMonitor(options: {
  history: ScheduleRunHistory;
  maxSilenceHours?: number;
}): DeadManMonitor {
  return {
    async check(now: Date): Promise<ScheduleHealth> {
      let lastRunAt: string | null = null;
      try {
        lastRunAt = await options.history.lastRunAt(now);
      } catch {
        lastRunAt = null;
      }
      return evaluateScheduleHealth(lastRunAt, now, options.maxSilenceHours);
    },
  };
}
