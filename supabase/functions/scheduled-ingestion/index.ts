/**
 * DO-3 scheduled ingestion HTTP boundary.
 *
 * Triggered by the Supabase Cron job (the proposed, not-yet-applied DO-3
 * migration) and authenticated with the internal-job secret, so the privileged
 * pipeline cannot be run by an unauthenticated caller. It runs the approved
 * bounded scope, chains BE-5 only after usable BE-4 persistence, and emits a
 * redacted failure notification. It owns no scientific logic.
 *
 * This endpoint is server-to-server only: the scheduler is the sole caller, so
 * no browser is allowed to reach it and no CORS headers are sent (audit F-11).
 * Authorization is the shared internal-job boundary used by BE-4/BE-5.
 */

import { createEdgeStageInvoker } from "./edge-invoker.ts";
import { LoggingNotifier, redactSecrets } from "./notifier.ts";
import { reportUnexpectedBoundaryFailure, runScheduledIngestion, safeScheduledLog } from "./orchestrator.ts";
import {
  createInternalJobRequestHandler,
  jsonResponse,
  type InternalJobContext,
} from "../_shared/internal-job-boundary.ts";
import { INTERNAL_JOB_SECRET_ENV } from "../_shared/security.ts";

/**
 * Deliberately empty. `scheduled-ingestion` is an internal server-to-server
 * function; a browser must not be given cross-origin access to it. Responses
 * therefore carry no `Access-Control-Allow-*` header.
 */
const corsHeaders: Record<string, string> = {};

async function runScheduledIngestionRequest(
  _req: Request,
  context: InternalJobContext,
): Promise<Response> {
  const notifier = new LoggingNotifier();
  const environment = Deno.env.get("BLUE_SENTINEL_ENVIRONMENT")?.trim() || "scheduled";
  const now = () => new Date();
  const startedAt = now().toISOString();

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !serviceRoleKey) {
      return jsonResponse(
        corsHeaders,
        { error: "Supabase server configuration is not set", errorCode: "configuration" },
        500,
      );
    }

    // `context.internalJobSecret` is non-empty here: authorization above fails
    // closed when it is unset.
    const invoker = createEdgeStageInvoker({
      baseUrl: `${url.replace(/\/+$/, "")}/functions/v1`,
      gatewayKey: serviceRoleKey,
      internalJobSecret: context.internalJobSecret,
    });

    const result = await runScheduledIngestion({ invoker, notifier, environment, now });

    console.info("[DO-3] scheduled run completed", safeScheduledLog(result));

    // A failed run is reported as a gateway-visible failure so the scheduler's
    // own retry/alerting can react; no-data is a successful operational outcome.
    return jsonResponse(corsHeaders, result, result.status === "failed" ? 502 : 200);
  } catch (error) {
    // An exception outside a stage (misconfigured invoker, unexpected boundary
    // fault) must be operational, not just a log line: it is reported as one
    // failed run and one sanitized notification through the shared notifier
    // path, and the response carries only a redacted message (audit F-02/F-10).
    const message = error instanceof Error && error.message.length > 0
      ? error.message
      : "Unexpected scheduled ingestion boundary error";

    // Never log the raw message: it may contain a credential-shaped value.
    console.error("[DO-3] scheduled run could not start", {
      name: error instanceof Error ? error.name : "unknown",
    });

    const failedRun = await reportUnexpectedBoundaryFailure({
      notifier,
      environment,
      now,
      message,
      startedAt,
    });

    return jsonResponse(
      corsHeaders,
      {
        status: failedRun.status,
        error: redactSecrets(message),
        errorCode: failedRun.failure?.category ?? "unknown",
      },
      500,
    );
  }
}

Deno.serve(
  createInternalJobRequestHandler({
    label: "[DO-3]",
    corsHeaders,
    readServerSecret: () => Deno.env.get(INTERNAL_JOB_SECRET_ENV),
    handle: runScheduledIngestionRequest,
  }),
);
