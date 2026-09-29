/**
 * DO-3 scheduled ingestion HTTP boundary.
 *
 * Triggered by the Supabase Cron job (the proposed DO-3 migration) and
 * authenticated with the internal-job secret, so the privileged pipeline cannot
 * be run by an unauthenticated caller. It runs the approved bounded scope,
 * chains BE-5 only after usable BE-4 persistence, and emits a redacted failure
 * notification. It owns no scientific logic.
 */

import {
  authorizeInternalJob,
  extractInternalJobSecret,
  INTERNAL_JOB_SECRET_ENV,
} from "../_shared/security.ts";
import { createEdgeStageInvoker } from "./edge-invoker.ts";
import { LoggingNotifier } from "./notifier.ts";
import { runScheduledIngestion, safeScheduledLog } from "./orchestrator.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-blue-sentinel-job-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  const internalJobSecret = Deno.env.get(INTERNAL_JOB_SECRET_ENV);

  // DO-3: only the scheduler may run the pipeline. Checked before any Supabase
  // value is read or any stage is invoked. Fail-closed when unconfigured.
  const auth = authorizeInternalJob(extractInternalJobSecret(req.headers), internalJobSecret);
  if (auth.authorized === false) {
    console.warn("[DO-3] rejected internal-job request", { errorCode: auth.errorCode });
    return jsonResponse({ error: auth.message, errorCode: auth.errorCode }, auth.status);
  }

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !serviceRoleKey) {
      return jsonResponse(
        { error: "Supabase server configuration is not set", errorCode: "configuration" },
        500,
      );
    }

    // `internalJobSecret` is non-empty here: authorization above fails closed
    // when it is unset.
    const invoker = createEdgeStageInvoker({
      baseUrl: `${url.replace(/\/+$/, "")}/functions/v1`,
      gatewayKey: serviceRoleKey,
      internalJobSecret: internalJobSecret ?? "",
    });

    const result = await runScheduledIngestion({
      invoker,
      notifier: new LoggingNotifier(),
      environment: Deno.env.get("BLUE_SENTINEL_ENVIRONMENT")?.trim() || "scheduled",
      now: () => new Date(),
    });

    console.info("[DO-3] scheduled run completed", safeScheduledLog(result));

    // A failed run is reported as a gateway-visible failure so the scheduler's
    // own retry/alerting can react; no-data is a successful operational outcome.
    return jsonResponse(result, result.status === "failed" ? 502 : 200);
  } catch (error) {
    if (error instanceof Error) {
      console.error("[DO-3] scheduled run could not start", { name: error.name });
      return jsonResponse({ error: error.message, errorCode: "configuration" }, 500);
    }

    console.error("[DO-3] unexpected scheduled ingestion boundary error");
    return jsonResponse({ error: "Scheduled ingestion failed", errorCode: "unknown" }, 500);
  }
});
