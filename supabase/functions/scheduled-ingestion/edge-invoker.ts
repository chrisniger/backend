/**
 * DO-3 Deno HTTP stage invoker.
 *
 * Invokes the existing BE-4 and BE-5 boundaries over HTTP with the approved
 * internal-job secret, so a scheduled run reuses the validated pipelines
 * instead of reimplementing any scientific logic. Only this module knows about
 * the Functions gateway and its headers.
 *
 * The gateway key and the internal-job secret are both server-side values and
 * are never logged or returned.
 */

import { INTERNAL_JOB_SECRET_HEADER } from "../_shared/security.ts";
import type { ScheduledScope, StagePersistenceSummary, StageResponse } from "./domain.ts";
import type { ScheduledStageInvoker } from "./orchestrator.ts";

export const BE4_FUNCTION_NAME = "copernicus-data";
export const BE5_FUNCTION_NAME = "baseline-alerts";

/** The scheduled invocation must outlive a full Copernicus statistics call. */
export const DEFAULT_INVOKE_TIMEOUT_MS = 120_000;

/** Recorded on BE-4 observations so scheduled rows are traceable. */
export const SCHEDULED_PROCESSING_VERSION = "do-3-scheduled-v1";

export interface EdgeStageInvokerOptions {
  /** Functions base URL, e.g. `https://<ref>.supabase.co/functions/v1`. */
  baseUrl: string;
  /** Gateway key (service role or publishable key) for the Functions gateway. */
  gatewayKey: string;
  internalJobSecret: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function buildHeaders(options: EdgeStageInvokerOptions): Record<string, string> {
  return {
    "Content-Type": "application/json",
    apikey: options.gatewayKey,
    Authorization: `Bearer ${options.gatewayKey}`,
    [INTERNAL_JOB_SECRET_HEADER]: options.internalJobSecret,
  };
}

/** Approved BE-4 scope, bounded by the scheduler's window. */
function be4Body(scope: ScheduledScope): Record<string, unknown> {
  return {
    regionKey: scope.regionKey,
    sourceKey: scope.sourceKey,
    fromDate: scope.fromDate,
    toDate: scope.toDate,
    aggregationInterval: scope.aggregationInterval,
    maxCloudCoverage: scope.maxCloudCoverage,
    processingVersion: SCHEDULED_PROCESSING_VERSION,
  };
}

/**
 * BE-5 request. `evaluatedAt` is intentionally omitted so BE-5 resolves its
 * own execution instant; the orchestrator only decides *whether* BE-5 runs.
 */
function be5Body(scope: ScheduledScope): Record<string, unknown> {
  return { regionKey: scope.regionKey, sourceKey: scope.sourceKey };
}

function asNonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Reads BE-4's write-level accounting when it is present and well-formed.
 *
 * Returns `null` rather than a partly-filled object so a malformed summary is
 * never mistaken for real counts.
 */
function asPersistenceSummary(value: unknown): StagePersistenceSummary | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;

  const attempted = asNonNegativeInteger(record.attempted);
  const created = asNonNegativeInteger(record.created);
  const duplicatesSkipped = asNonNegativeInteger(record.duplicatesSkipped);
  const unresolved = asNonNegativeInteger(record.unresolved);
  if (
    attempted === null ||
    created === null ||
    duplicatesSkipped === null ||
    unresolved === null
  ) {
    return null;
  }

  return { attempted, created, duplicatesSkipped, unresolved };
}

async function post(
  options: EdgeStageInvokerOptions,
  functionName: string,
  body: Record<string, unknown>,
): Promise<StageResponse> {
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_INVOKE_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetcher(`${trimTrailingSlash(options.baseUrl)}/${functionName}`, {
      method: "POST",
      headers: buildHeaders(options),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    // Timeout, DNS/TLS failure or a refused connection: the stage never
    // answered, so it is a transport failure rather than a domain result.
    return { httpStatus: null, status: null, errorCode: "transport", alertsCreated: null };
  } finally {
    clearTimeout(timeout);
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    const json: unknown = await response.json();
    parsed = typeof json === "object" && json !== null ? (json as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }

  return {
    httpStatus: response.status,
    status: typeof parsed?.status === "string" ? parsed.status : null,
    errorCode: typeof parsed?.errorCode === "string" ? parsed.errorCode : null,
    alertsCreated: asNonNegativeInteger(parsed?.alertsCreated),
    persistence: asPersistenceSummary(parsed?.persistence),
  };
}

/**
 * Creates the production invoker.
 *
 * Construction fails closed when any required server value is missing, so a
 * misconfigured deployment cannot issue unauthenticated stage calls.
 */
export function createEdgeStageInvoker(
  options: EdgeStageInvokerOptions,
): ScheduledStageInvoker {
  if (options.baseUrl.trim().length === 0) {
    throw new Error("scheduled ingestion requires a Functions base URL");
  }
  if (options.gatewayKey.trim().length === 0) {
    throw new Error("scheduled ingestion requires a Functions gateway key");
  }
  if (options.internalJobSecret.trim().length === 0) {
    throw new Error("scheduled ingestion requires the internal-job secret");
  }

  return {
    invokeBe4: (scope) => post(options, BE4_FUNCTION_NAME, be4Body(scope)),
    invokeBe5: (scope) => post(options, BE5_FUNCTION_NAME, be5Body(scope)),
  };
}
