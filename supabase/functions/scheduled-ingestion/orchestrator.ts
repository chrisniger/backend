/**
 * DO-3 scheduled ingestion orchestration.
 *
 * Composes the two existing privileged stages into one scheduled run:
 *
 * ```text
 * BE-4 ingestion
 *   -> usable data persisted?
 *        -> BE-5 baseline/alert evaluation
 *        -> no-data: stop, do not evaluate
 *        -> failure: stop, notify
 * ```
 *
 * The module owns no scientific logic. It reuses the BE-4 and BE-5 contracts
 * through injected ports, so the flow is testable against fakes and the
 * Supabase Cron deployment only has to supply a real HTTP invoker and notifier.
 *
 * Chaining rule (DO-3 §3.5): BE-5 runs only after a BE-4 run that persisted
 * usable data. A failed BE-4 never triggers alert evaluation, and a genuine
 * no-data result never fabricates a current observation for BE-5 to score.
 */

import type {
  ScheduledFailure,
  ScheduledRunResult,
  ScheduledScope,
  ScheduledStage,
  ScheduledRunStatus,
  StageOutcome,
  StageResponse,
} from "./domain.ts";
import {
  buildScheduledScope,
  SCHEDULED_AGGREGATION_INTERVAL,
  SCHEDULED_MAX_CLOUD_COVERAGE,
  SCHEDULED_REGION_KEY,
  SCHEDULED_SOURCE_KEY,
} from "./schedule.ts";
import { redactSecrets, type RunNotification, type ScheduledNotifier } from "./notifier.ts";

/** Invokes one privileged stage and reduces its response to {@link StageResponse}. */
export interface ScheduledStageInvoker {
  invokeBe4(scope: ScheduledScope): Promise<StageResponse>;
  invokeBe5(scope: ScheduledScope): Promise<StageResponse>;
}

export interface ScheduledRunDependencies {
  invoker: ScheduledStageInvoker;
  notifier: ScheduledNotifier;
  /** Deployment label attached to notifications. Non-secret. */
  environment: string;
  now: () => Date;
  /** Override the default re-ingestion window, within the approved bounds. */
  lookbackDays?: number;
}

/** How a stage response is classified before any chaining decision. */
type StageKind =
  | "success"
  | "partial"
  | "no_data"
  | "credit_exhausted"
  | "failed"
  | "transport";

function classifyStage(response: StageResponse): StageKind {
  // A stage that never answered is a transport failure, not a domain result.
  if (response.httpStatus === null) return "transport";

  if (response.status === "success") return "success";
  if (response.status === "partial") return "partial";
  if (response.status === "no_data") return "no_data";
  // BE-10 budget exhaustion is an operational outcome, not a provider failure.
  if (response.status === "credit_exhausted") return "credit_exhausted";

  // Anything else — an error body, a non-2xx status, or a 2xx with no
  // recognised domain status — is treated as a failure rather than assumed
  // successful.
  return "failed";
}

function outcomeOf(stage: ScheduledStage, response: StageResponse): StageOutcome {
  return {
    stage,
    httpStatus: response.httpStatus,
    status: response.status,
    errorCode: response.errorCode,
    ...(response.persistence === undefined ? {} : { persistence: response.persistence }),
  };
}

/**
 * Normalises a thrown invoker error into a transport failure.
 *
 * A thrown error means the stage call itself broke down; it must not be
 * confused with a stage that responded with a domain-level failure.
 */
function transportFailure(): StageResponse {
  return { httpStatus: null, status: null, errorCode: "transport", alertsCreated: null };
}

function failureFor(stage: ScheduledStage, kind: StageKind, response: StageResponse): ScheduledFailure {
  return {
    stage,
    category: kind === "transport" ? "transport" : response.errorCode ?? "unknown",
    message: kind === "transport"
      ? `${stage.toUpperCase()} stage call did not complete`
      : `${stage.toUpperCase()} stage did not report a usable outcome`,
  };
}

function result(
  status: ScheduledRunStatus,
  scope: ScheduledScope,
  startedAt: string,
  completedAt: string,
  stages: readonly StageOutcome[],
  alertsCreated: number | null,
  failure?: ScheduledFailure,
): ScheduledRunResult {
  return failure === undefined
    ? { status, scope, startedAt, completedAt, stages, alertsCreated }
    : { status, scope, startedAt, completedAt, stages, alertsCreated, failure };
}

/**
 * Minimal dependency slice a failure notification needs.
 *
 * Narrower than {@link ScheduledRunDependencies} so the boundary-exception path
 * can notify without pretending to own an invoker.
 */
export type FailureNotificationDeps = Pick<ScheduledRunDependencies, "notifier" | "environment">;

async function notifyFailure(
  deps: FailureNotificationDeps,
  run: ScheduledRunResult,
): Promise<void> {
  const failure = run.failure;
  if (failure === undefined) return;

  const event: RunNotification = {
    environment: deps.environment,
    regionKey: run.scope.regionKey,
    sourceKey: run.scope.sourceKey,
    scope: run.scope,
    status: run.status,
    stage: failure.stage,
    category: failure.category,
    message: failure.message,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    stages: run.stages,
  };

  // A notification failure must not change the run's outcome; the run already
  // failed, and throwing here would hide it behind a notifier error.
  try {
    await deps.notifier.notify(event);
  } catch {
    console.error("[DO-3] failure notification could not be delivered", {
      stage: failure.stage,
      category: failure.category,
    });
  }
}

/**
 * Builds the approved scope, falling back to a labelled empty window.
 *
 * Used only on the boundary-exception path, where a missing scope must not stop
 * the failure from being reported.
 */
function safeScope(now: Date): ScheduledScope {
  try {
    return buildScheduledScope(now);
  } catch {
    return {
      regionKey: SCHEDULED_REGION_KEY,
      sourceKey: SCHEDULED_SOURCE_KEY,
      aggregationInterval: SCHEDULED_AGGREGATION_INTERVAL,
      fromDate: "",
      toDate: "",
      maxCloudCoverage: SCHEDULED_MAX_CLOUD_COVERAGE,
    };
  }
}

export interface UnexpectedBoundaryFailureOptions {
  notifier: ScheduledNotifier;
  environment: string;
  now: () => Date;
  /**
   * Human-readable exception summary. It is redacted before it leaves this
   * module, so a caller may pass an arbitrary `error.message`.
   */
  message: string;
  /** Run start instant; defaults to `now()`. */
  startedAt?: string;
}

/**
 * Reports an exception thrown outside a stage — for example a misconfigured
 * invoker or an unexpected boundary fault — as one failed scheduled run, and
 * emits exactly one sanitized notification through the shared notifier path.
 *
 * Used by the `scheduled-ingestion` HTTP boundary so an unexpected exception
 * is operationally visible instead of only appearing in a log line (audit
 * F-02). The message is redacted here and re-redacted by `safeNotification`, so
 * no credential can reach the notification channel.
 */
export async function reportUnexpectedBoundaryFailure(
  options: UnexpectedBoundaryFailureOptions,
): Promise<ScheduledRunResult> {
  const startedAt = options.startedAt ?? options.now().toISOString();
  const run: ScheduledRunResult = {
    status: "failed",
    scope: safeScope(new Date(startedAt)),
    startedAt,
    completedAt: options.now().toISOString(),
    stages: [],
    alertsCreated: null,
    failure: {
      stage: "boundary",
      category: "boundary",
      message: redactSecrets(options.message),
    },
  };

  await notifyFailure(options, run);
  return run;
}

/**
 * Runs one scheduled ingestion pass.
 *
 * Returns the terminal run classification and always records a stage outcome
 * for every stage that was attempted, so a partial run stays visible instead of
 * being reported as a clean success.
 */
export async function runScheduledIngestion(
  deps: ScheduledRunDependencies,
): Promise<ScheduledRunResult> {
  const startedAt = deps.now().toISOString();
  const scope = buildScheduledScope(new Date(startedAt), deps.lookbackDays);
  const completedAt = () => deps.now().toISOString();

  // --- BE-4: the ingestion stage -----------------------------------------
  let be4: StageResponse;
  try {
    be4 = await deps.invoker.invokeBe4(scope);
  } catch {
    be4 = transportFailure();
  }
  const be4Kind = classifyStage(be4);
  const stages: StageOutcome[] = [outcomeOf("be4", be4)];

  if (be4Kind === "transport" || be4Kind === "failed") {
    const run = result(
      "failed",
      scope,
      startedAt,
      completedAt(),
      stages,
      null,
      failureFor("be4", be4Kind, be4),
    );
    await notifyFailure(deps, run);
    return run;
  }

  // Budget exhausted: BE-4 correctly skipped the provider call, so there is no
  // new observation for BE-5 to evaluate. Like no-data this is an operational
  // outcome, not a Copernicus outage, and it is not notified as a failure.
  if (be4Kind === "credit_exhausted") {
    return result("credit_exhausted", scope, startedAt, completedAt(), stages, null);
  }

  // No usable satellite data: BE-4 wrote no observation, so there is nothing
  // for BE-5 to evaluate and no alert may be fabricated. This is an operational
  // outcome, not a failure, so it is not notified (DO-3 §3.9).
  if (be4Kind === "no_data") {
    return result("no_usable_data", scope, startedAt, completedAt(), stages, null);
  }

  // --- BE-5: chained only after usable persistence ------------------------
  let be5: StageResponse;
  try {
    be5 = await deps.invoker.invokeBe5(scope);
  } catch {
    be5 = transportFailure();
  }
  const be5Kind = classifyStage(be5);
  stages.push(outcomeOf("be5", be5));

  // BE-5 has no no-data outcome, so only `success`/`partial` are acceptable
  // here. Anything else is surfaced as a partial run rather than reported as a
  // clean success.
  if (be5Kind !== "success" && be5Kind !== "partial") {
    // BE-4's usable outcome is preserved; the alert-stage failure is surfaced
    // as a partial run rather than discarded.
    const run = result(
      "partial",
      scope,
      startedAt,
      completedAt(),
      stages,
      null,
      failureFor("be5", be5Kind, be5),
    );
    await notifyFailure(deps, run);
    return run;
  }

  const status: ScheduledRunStatus =
    be4Kind === "partial" || be5Kind === "partial" ? "partial" : "success";

  return result(status, scope, startedAt, completedAt(), stages, be5.alertsCreated);
}

/** Safe structured log for one scheduled run: no bodies, tokens or secrets. */
export function safeScheduledLog(run: ScheduledRunResult): Record<string, unknown> {
  const log: Record<string, unknown> = {
    status: run.status,
    regionKey: run.scope.regionKey,
    sourceKey: run.scope.sourceKey,
    fromDate: run.scope.fromDate,
    toDate: run.scope.toDate,
    alertsCreated: run.alertsCreated,
    stages: run.stages.map((outcome) => ({
      stage: outcome.stage,
      httpStatus: outcome.httpStatus,
      status: outcome.status,
      errorCode: outcome.errorCode,
      ...(outcome.persistence === undefined || outcome.persistence === null
        ? {}
        : { persistence: outcome.persistence }),
    })),
  };

  if (run.failure !== undefined) {
    log.failedStage = run.failure.stage;
    log.errorCategory = run.failure.category;
  }

  return log;
}
