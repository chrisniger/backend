/**
 * DO-3 scheduled ingestion domain types.
 *
 * These describe one scheduled run's outcome without assuming a scheduler
 * platform, an HTTP client or a notification channel, so the orchestration can
 * be exercised against fakes.
 */

/**
 * The two privileged stages a scheduled run composes, plus the orchestrator's
 * own boundary. `boundary` is used when the run itself failed before or around
 * a stage (e.g. a misconfigured invoker), so that failure is still notified.
 */
export type ScheduledStage = "be4" | "be5" | "boundary";

/**
 * Terminal classification of a scheduled run.
 *
 * `no_usable_data` is deliberately distinct from `failed`: Copernicus returning
 * no usable imagery is an operational outcome, not a system fault
 * (`docs/docs/DO-3_SCHEDULED_INGESTION.md` §3.9).
 *
 * `credit_exhausted` (BE-10) is likewise not a failure: the BE-4 request was
 * skipped because the Copernicus budget is used up, which must not be reported
 * as a provider outage and must not trigger BE-5 on missing data.
 */
export type ScheduledRunStatus =
  | "success"
  | "partial"
  | "no_usable_data"
  | "credit_exhausted"
  | "failed";

/** The approved, bounded ingestion scope a scheduled run uses. */
export interface ScheduledScope {
  regionKey: string;
  sourceKey: string;
  aggregationInterval: string;
  fromDate: string;
  toDate: string;
  maxCloudCoverage: number;
}

/**
 * A stage response reduced to the fields the orchestrator reasons about.
 *
 * `httpStatus` is `null` when the call never completed (a transport failure),
 * so "the call did not complete" is never confused with a stage that answered
 * with a domain-level failure.
 */
export interface StageResponse {
  httpStatus: number | null;
  status: string | null;
  errorCode: string | null;
  alertsCreated: number | null;
  /**
   * BE-4's created/duplicate/unresolved accounting when the stage reported it.
   * Absent for BE-5 and for an older BE-4 response.
   */
  persistence?: StagePersistenceSummary | null;
}

/**
 * Write-level accounting surfaced by BE-4 so a scheduled run can see that an
 * all-duplicates result was an idempotent no-op rather than a partial write.
 */
export interface StagePersistenceSummary {
  attempted: number;
  created: number;
  duplicatesSkipped: number;
  unresolved: number;
}

/** Log-safe summary of one stage's transport and domain outcome. */
export interface StageOutcome {
  stage: ScheduledStage;
  httpStatus: number | null;
  status: string | null;
  errorCode: string | null;
  /** Present only when the stage reported write-level accounting (BE-4). */
  persistence?: StagePersistenceSummary | null;
}

export interface ScheduledFailure {
  stage: ScheduledStage;
  category: string;
  message: string;
}

export interface ScheduledRunResult {
  status: ScheduledRunStatus;
  scope: ScheduledScope;
  startedAt: string;
  completedAt: string;
  stages: readonly StageOutcome[];
  /** Alerts created by the BE-5 stage; `null` when BE-5 did not run. */
  alertsCreated: number | null;
  failure?: ScheduledFailure;
}
