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
import { runAlertEvaluation, type AlertRunRequest } from "./alert-run.ts";
import { createSupabaseAlertStore } from "./supabase-alert-store.ts";
import {
  createInternalJobRequestHandler,
  jsonResponse,
} from "../_shared/internal-job-boundary.ts";
import { INTERNAL_JOB_SECRET_ENV } from "../_shared/security.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version, x-blue-sentinel-job-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Confirmed seeded identifiers from BE-2 Migration 1.
const REGION_KEY = "vembanad";
const SOURCE_KEY = "sentinel-2-l2a";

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPhase1Indicator(value: string): value is Phase1Indicator {
  return (PHASE1_INDICATORS as readonly string[]).includes(value);
}

function parseRequest(body: unknown): AlertRunRequest {
  const request: AlertRunRequest = {
    regionKey: REGION_KEY,
    sourceKey: SOURCE_KEY,
    evaluatedAt: new Date().toISOString(),
  };

  if (!isRecord(body)) return request;

  if (typeof body.regionKey === "string" && body.regionKey.length > 0) {
    request.regionKey = body.regionKey;
  }
  if (typeof body.sourceKey === "string" && body.sourceKey.length > 0) {
    request.sourceKey = body.sourceKey;
  }

  if (body.evaluatedAt !== undefined) {
    if (typeof body.evaluatedAt !== "string" || Number.isNaN(Date.parse(body.evaluatedAt))) {
      throw new Error("evaluatedAt must be an ISO-8601 instant");
    }
    request.evaluatedAt = new Date(body.evaluatedAt).toISOString();
  }

  if (body.observationIds !== undefined) {
    if (!isRecord(body.observationIds)) {
      throw new Error("observationIds must be an object keyed by indicator");
    }
    const observationIds: Partial<Record<Phase1Indicator, string>> = {};
    for (const [key, value] of Object.entries(body.observationIds)) {
      if (!isPhase1Indicator(key)) {
        throw new Error(`observationIds names an unsupported indicator '${key}'`);
      }
      if (typeof value !== "string" || value.length === 0) {
        throw new Error(`observationIds.${key} must be a non-empty observation id`);
      }
      observationIds[key] = value;
    }
    request.observationIds = observationIds;
  }

  return request;
}

async function runAlertEvaluationRequest(req: Request): Promise<Response> {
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

    let body: unknown = {};
    try {
      body = await req.json();
    } catch {
      body = {};
    }

    const request = parseRequest(body);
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
            result.failure?.reason === "observation_source_mismatch"
          ? 400
          : 500;
      return jsonResponse(
        corsHeaders,
        { ...result, errorCode: result.failure?.category ?? "unknown" },
        status,
      );
    }

    return jsonResponse(corsHeaders, result);
  } catch (error) {
    if (error instanceof InvalidBe5ConfigurationError) {
      console.error("[BE-5] invalid configuration", { message: error.message });
      return jsonResponse(corsHeaders, { error: error.message, errorCode: "configuration" }, 500);
    }

    if (error instanceof Error) {
      console.error("[BE-5] invalid alert evaluation request", { message: error.message });
      return jsonResponse(corsHeaders, { error: error.message, errorCode: "validation" }, 400);
    }

    console.error("[BE-5] unexpected alert evaluation boundary error");
    return jsonResponse(corsHeaders, { error: "Alert evaluation failed", errorCode: "unknown" }, 500);
  }
}

Deno.serve(
  createInternalJobRequestHandler({
    label: "[BE-5]",
    corsHeaders,
    readServerSecret: () => Deno.env.get(INTERNAL_JOB_SECRET_ENV),
    handle: runAlertEvaluationRequest,
  }),
);
