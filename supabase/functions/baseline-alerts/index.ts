/**
 * BE-5 baseline and alert evaluation HTTP boundary.
 *
 * Reachable only by the scheduled internal job (DO-3), chained after BE-4:
 * evaluation reads confirmed Migration 1 tables and writes the proposed V1
 * alert tables, so the internal-job secret is checked before any Supabase read
 * or write. The authorization wiring lives in
 * `_shared/internal-job-boundary.ts` so it cannot drift from BE-4.
 *
 * Per request it resolves the current observation, loads the history the
 * configured baseline method needs, applies the baseline/deviation/rule stages
 * and persists at most one alert per observation and rule. See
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
import {
  createInternalJobRequestHandler,
  jsonResponse,
} from "../_shared/internal-job-boundary.ts";
import { INTERNAL_JOB_SECRET_ENV } from "../_shared/security.ts";
import { safeBoundaryError } from "../_shared/redaction.ts";
import { parseAlertRunRequest } from "./request.ts";

// Server-to-server only: no browser CORS permissions are advertised.
const boundaryHeaders: Record<string, string> = {};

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

async function runAlertEvaluationRequest(req: Request): Promise<Response> {
  let parsingRequest = false;
  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !serviceRoleKey) {
      return jsonResponse(
        boundaryHeaders,
        { error: "Supabase server configuration is not set", errorCode: "configuration" },
        500,
      );
    }

    let body: unknown = {};
    try {
      body = await req.json();
    } catch {
      body = {};
    }

    parsingRequest = true;
    const request = parseAlertRunRequest(body);
    parsingRequest = false;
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
      const safeFailure = safeBoundaryError(new Error(result.failure?.message ?? "Alert evaluation failed"));
      console.error("[BE-5] alert evaluation failed", safeFailure);
      const safeResult = {
        ...result,
        ...(result.failure ? { failure: { ...result.failure, message: safeFailure.message } } : {}),
      };
      const status = result.failure?.category === "persistence"
        ? 503
        : result.failure?.reason === "future_observation" ||
            result.failure?.reason === "observation_source_mismatch"
          ? 400
          : 500;
      return jsonResponse(
        boundaryHeaders,
        { ...safeResult, errorCode: result.failure?.category ?? "unknown" },
        status,
      );
    }

    return jsonResponse(boundaryHeaders, result);
  } catch (error) {
    const safeError = safeBoundaryError(error);
    const isConfiguration = error instanceof InvalidBe5ConfigurationError;
    const isValidation = parsingRequest && error instanceof Error && !isConfiguration;
    console.error("[BE-5] alert evaluation boundary error", safeError);
    return jsonResponse(boundaryHeaders, {
      error: safeError.message,
      errorCode: isConfiguration ? "configuration" : isValidation ? "validation" : "unknown",
    }, isConfiguration || !isValidation ? 500 : 400);
  }
}

Deno.serve(
  createInternalJobRequestHandler({
    label: "[BE-5]",
    corsHeaders: boundaryHeaders,
    readServerSecret: () => Deno.env.get(INTERNAL_JOB_SECRET_ENV),
    handle: runAlertEvaluationRequest,
  }),
);
