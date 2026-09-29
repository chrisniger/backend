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
 * - {@link DEAD_MAN_QUERY} is the read-only query that supplies that instant
 *   from Supabase Cron's own run history (`cron.job_run_details` joined to
 *   `net._http_response`), so no new production table and no second scheduler
 *   are introduced;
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
 * Read-only query for the most recent scheduled run.
 *
 * Lives only in Supabase's own Cron/`pg_net` bookkeeping — it creates no table
 * and grants nothing. `cron.job_run_details.return_message` holds the request
 * id returned by `net.http_post`, which is how the HTTP response is joined
 * back, so both "the cron fired" and "the function answered" are visible.
 *
 * Run it as a privileged operator (e.g. the SQL editor) when investigating a
 * possible missed schedule; it is not executed by the Edge Function.
 */
export const DEAD_MAN_QUERY = `
select
  detail.status        as cron_status,
  detail.start_time,
  detail.end_time,
  detail.return_message,
  response.status_code as http_status_code
from cron.job job
join cron.job_run_details detail
  on detail.jobid = job.jobid
left join net._http_response response
  on response.id = nullif(detail.return_message, '')::bigint
where job.jobname = 'blue-sentinel-do3-ingestion'
order by detail.start_time desc
limit 1;
`.trim();

export type ScheduleHealthStatus = "healthy" | "stale" | "never_run";

export interface ScheduleHealth {
  status: ScheduleHealthStatus;
  /** The observed last run instant, ISO-8601, or `null` when none is known. */
  lastRunAt: string | null;
  /** Whole hours since the last run; `null` for `never_run`. */
  ageHours: number | null;
  maxSilenceHours: number;
}

const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;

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
    status: ageHours > maxSilenceHours ? "stale" : "healthy",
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
