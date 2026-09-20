/**
 * BE-5 baseline and alert evaluation HTTP boundary.
 *
 * Independently callable, so DO-3 can later schedule the same entry point
 * without the dashboard triggering evaluation.
 *
 * Per request it resolves the current observation, loads the history the
 * configured baseline method needs, applies the baseline/deviation/rule stages
 * and persists at most one alert per observation and rule. Evaluation reads
 * confirmed Migration 1 tables and writes the proposed V1 alert tables; see
 * `docs/BE-5_ALERT_PERSISTENCE_V1.md`.
 *
 * V1.1: the primary method is the 3-year seasonal monthly baseline, read through
 * a deliberately wider lookback that is then narrowed to the evaluated calendar
 * month. The rolling method remains as the fallback for a feature/zone with no
 * seasonal history, and while a fallback baseline is in use the reading is
 * scored provisionally but raises no alert.
 */

import { PHASE1_INDICATORS, type Phase1Indicator } from "./domain.ts";
import { InvalidBe5ConfigurationError, resolveV1ConfigFromEnv } from "./env-config.ts";
import { runAlertEvaluation } from "./alert-run.ts";
import { createSupabaseAlertStore } from "./supabase-alert-store.ts";
import { isAuthorizedInternalRequest, readBoundedJson } from "../_shared/security.ts";
import { parseAlertRunRequest } from "./request-validation.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-blue-sentinel-internal-job-secret, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

/**
 * Environment variables holding the confirmed `observed_property.key` values.
 *
 * BE-5 indicators are named turbidity / chlorophyll / water_extent; the BE-4
 * keys are the confirmed NDTI / NDCI / NDWI properties those indicators come
 * from. Environment values can override the Vembanad defaults only for an
 * explicitly approved alternative reference-data set.
 */
const PROPERTY_KEY_ENV: Record<Phase1Indicator, string> = {
  turbidity: "BE4_OBSERVED_PROPERTY_KEY_NDTI",
  chlorophyll: "BE4_OBSERVED_PROPERTY_KEY_NDCI",
  water_extent: "BE4_OBSERVED_PROPERTY_KEY_NDWI",
};

const DEFAULT_PROPERTY_KEYS: Record<Phase1Indicator, string> = {
  turbidity: "ndti",
  chlorophyll: "ndci",
  water_extent: "ndwi",
};

function readPropertyKeys(
  readEnv: (name: string) => string | undefined,
): Partial<Record<Phase1Indicator, string>> {
  const keys: Partial<Record<Phase1Indicator, string>> = {};
  for (const indicator of PHASE1_INDICATORS) {
    const value = readEnv(PROPERTY_KEY_ENV[indicator]);
    keys[indicator] = value?.trim() || DEFAULT_PROPERTY_KEYS[indicator];
  }
  return keys;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  // Evaluation can create alerts through the service role, so it is available
  // only to the scheduler or an administrator holding the server-side secret.
  if (!isAuthorizedInternalRequest(req, Deno.env.get("BLUE_SENTINEL_INTERNAL_JOB_SECRET"))) {
    return jsonResponse({ error: "Unauthorized", errorCode: "unauthorized" }, 401);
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

    const body = await readBoundedJson(req);
    const request = parseAlertRunRequest(body);
    const config = resolveV1ConfigFromEnv((name) => Deno.env.get(name));
    const store = createSupabaseAlertStore(url, serviceRoleKey);

    const result = await runAlertEvaluation(
      {
        store,
        config,
        propertyKeys: readPropertyKeys((name) => Deno.env.get(name)),
      },
      request,
    );

    if (result.status === "failed") {
      const status = result.failure?.category === "persistence"
        ? 503
        : result.failure?.reason === "future_observation" ||
            result.failure?.reason === "observation_scope_mismatch"
          ? 400
          : 500;
      return jsonResponse({ ...result, errorCode: result.failure?.category ?? "unknown" }, status);
    }

    return jsonResponse(result);
  } catch (error) {
    if (error instanceof InvalidBe5ConfigurationError) {
      console.error("[BE-5] invalid configuration", { message: error.message });
      return jsonResponse({ error: error.message, errorCode: "configuration" }, 500);
    }

    if (error instanceof Error) {
      console.error("[BE-5] invalid alert evaluation request", { message: error.message });
      return jsonResponse({ error: error.message, errorCode: "validation" }, 400);
    }

    console.error("[BE-5] unexpected alert evaluation boundary error");
    return jsonResponse({ error: "Alert evaluation failed", errorCode: "unknown" }, 500);
  }
});
