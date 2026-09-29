/**
 * DO-3 scheduled ingestion domain types.
 *
 * These describe one scheduled run's outcome without assuming a scheduler
 * platform, an HTTP client or a notification channel, so the orchestration can
 * be exercised against fakes.
 */

/** The two privileged stages a scheduled run composes. */
export type ScheduledStage = "be4" | "be5";

/**
 * Terminal classification of a scheduled run.
 *
 * `no_usable_data` is deliberately distinct from `failed`: Copernicus returning
 * no usable imagery is an operational outcome, not a system fault
 * (`docs/docs/DO-3_SCHEDULED_INGESTION.md` §3.9).
 */
export type ScheduledRunStatus = "success" | "partial" | "no_usable_data" | "failed";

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
}

/** Log-safe summary of one stage's transport and domain outcome. */
export interface StageOutcome {
  stage: ScheduledStage;
  httpStatus: number | null;
  status: string | null;
  errorCode: string | null;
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
