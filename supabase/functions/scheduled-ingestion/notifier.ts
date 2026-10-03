/**
 * DO-3 failure-notification port.
 *
 * No notification channel is approved yet, so DO-3 ships a log-only
 * implementation behind a port. A real channel replaces {@link LoggingNotifier}
 * without touching the orchestrator, and the payload keeps the same allowlisted,
 * redacted shape either way.
 *
 * The event carries only safe operational context: environment, scope, stage
 * and a redacted summary. Secrets, tokens, service-role keys, the internal-job
 * secret and Authorization headers are never part of it (DO-3 §3.7).
 */

import { redactBoundaryMessage } from "../_shared/redaction.ts";
import type {
  ScheduledRunStatus,
  ScheduledScope,
  ScheduledStage,
  StageOutcome,
} from "./domain.ts";

export interface RunNotification {
  environment: string;
  regionKey: string;
  sourceKey: string;
  scope: ScheduledScope;
  status: ScheduledRunStatus;
  /** The stage that failed. */
  stage: ScheduledStage;
  category: string;
  message: string;
  startedAt: string;
  completedAt: string;
  stages: readonly StageOutcome[];
}

export interface ScheduledNotifier {
  notify(event: RunNotification): Promise<void>;
}

/** Backwards-compatible notifier export backed by the shared redactor. */
export const redactSecrets = redactBoundaryMessage;

/**
 * Builds the allowlisted, redacted notification body.
 *
 * The event is already safe by construction; this function exists so the
 * payload that leaves the process is an explicit field list rather than
 * whatever a caller happened to pass, and so the free-text summary is redacted
 * at the boundary.
 */
export function safeNotification(event: RunNotification): Record<string, unknown> {
  return {
    environment: event.environment,
    regionKey: event.regionKey,
    sourceKey: event.sourceKey,
    status: event.status,
    stage: event.stage,
    category: event.category,
    message: redactSecrets(event.message),
    fromDate: event.scope.fromDate,
    toDate: event.scope.toDate,
    startedAt: event.startedAt,
    completedAt: event.completedAt,
    stages: event.stages.map((outcome) => ({
      stage: outcome.stage,
      httpStatus: outcome.httpStatus,
      status: outcome.status,
      errorCode: outcome.errorCode,
    })),
  };
}

/**
 * Log-only notifier.
 *
 * This is the shipped DO-3 implementation until a channel is approved. It
 * writes the redacted notification to stderr, which is what the scheduler's
 * operational visibility consumes today.
 */
export class LoggingNotifier implements ScheduledNotifier {
  async notify(event: RunNotification): Promise<void> {
    console.error("[DO-3] scheduled ingestion failure", safeNotification(event));
  }
}
