/**
 * BE-4 satellite ingestion HTTP boundary.
 *
 * Independently callable from the dashboard, so DO-3 can later schedule the
 * same entry point without the frontend triggering ingestion.
 */

import {
  createCopernicusIngestionProvider,
  runIngestion,
  safeIngestionLog,
} from "./ingestion.ts";
import { VEMBANAD_BBOX } from "./processing.ts";
import { PHASE1_INDICATORS, type IngestionRequest, type Phase1Indicator } from "./domain.ts";
import {
  SupabasePersistenceAdapter,
  UnconfiguredPersistenceAdapter,
  type IngestionPersistenceAdapter,
} from "./persistence.ts";
import { createSupabasePersistenceStore } from "./supabase-store.ts";
import {
  authorizeInternalJob,
  extractInternalJobSecret,
  INTERNAL_JOB_SECRET_ENV,
} from "../_shared/security.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Confirmed seeded identifiers from BE-2 Migration 1.
const REGION_KEY = "vembanad";
const SOURCE_KEY = "sentinel-2-l2a";
const DEFAULT_LOOKBACK_DAYS = 30;
const DEFAULT_MAX_CLOUD_COVERAGE = 30;

/**
 * Confirmed `observed_property.key` values for the active Phase 1 indicators.
 * Environment values may override these non-secret reference-data defaults for
 * an explicitly different approved database, while the shipped Vembanad
 * configuration remains directly usable.
 */
const OBSERVED_PROPERTY_KEY_ENV: Record<Phase1Indicator, string> = {
  ndti: "BE4_OBSERVED_PROPERTY_KEY_NDTI",
  ndci: "BE4_OBSERVED_PROPERTY_KEY_NDCI",
  ndwi: "BE4_OBSERVED_PROPERTY_KEY_NDWI",
};

const DEFAULT_OBSERVED_PROPERTY_KEYS: Record<Phase1Indicator, string> = {
  ndti: "ndti",
  ndci: "ndci",
  ndwi: "ndwi",
};

function readObservedPropertyKeys(
  readEnv: (name: string) => string | undefined,
): Partial<Record<Phase1Indicator, string>> {
  const keys: Partial<Record<Phase1Indicator, string>> = {};
  for (const indicator of PHASE1_INDICATORS) {
    const value = readEnv(OBSERVED_PROPERTY_KEY_ENV[indicator]);
    keys[indicator] = value?.trim() || DEFAULT_OBSERVED_PROPERTY_KEYS[indicator];
  }
  return keys;
}

/**
 * Selects the persistence adapter for the confirmed schema. Missing Supabase
 * server configuration keeps the run fail-closed instead of writing to an
 * unknown database.
 */
function resolvePersistence(): IngestionPersistenceAdapter {
  const url = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceRoleKey) return new UnconfiguredPersistenceAdapter();

  return new SupabasePersistenceAdapter({
    store: createSupabasePersistenceStore(url, serviceRoleKey),
    observedPropertyKeys: readObservedPropertyKeys((name) => Deno.env.get(name)),
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function isoDate(value: Date): string {
  return value.toISOString().split("T")[0];
}

function defaultRequest(): IngestionRequest {
  const to = new Date();
  const from = new Date(to.getTime() - DEFAULT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  return {
    regionKey: REGION_KEY,
    sourceKey: SOURCE_KEY,
    bbox: VEMBANAD_BBOX,
    fromDate: isoDate(from),
    toDate: isoDate(to),
    aggregationInterval: "P1D",
    maxCloudCoverage: DEFAULT_MAX_CLOUD_COVERAGE,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseRequest(body: unknown): IngestionRequest {
  const defaults = defaultRequest();
  if (!isRecord(body)) return defaults;

  const request: IngestionRequest = {
    regionKey: typeof body.regionKey === "string" && body.regionKey.length > 0
      ? body.regionKey
      : defaults.regionKey,
    sourceKey: typeof body.sourceKey === "string" && body.sourceKey.length > 0
      ? body.sourceKey
      : defaults.sourceKey,
    bbox: defaults.bbox,
    fromDate: typeof body.fromDate === "string" ? body.fromDate : defaults.fromDate,
    toDate: typeof body.toDate === "string" ? body.toDate : defaults.toDate,
    aggregationInterval: typeof body.aggregationInterval === "string"
      ? body.aggregationInterval
      : defaults.aggregationInterval,
    maxCloudCoverage: typeof body.maxCloudCoverage === "number"
      ? body.maxCloudCoverage
      : defaults.maxCloudCoverage,
    processingVersion: typeof body.processingVersion === "string"
      ? body.processingVersion
      : undefined,
  };

  if (!/^\d{4}-\d{2}-\d{2}$/.test(request.fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(request.toDate)) {
    throw new Error("fromDate and toDate must use YYYY-MM-DD format");
  }

  if (!Number.isFinite(request.maxCloudCoverage) || request.maxCloudCoverage < 0 || request.maxCloudCoverage > 100) {
    throw new Error("maxCloudCoverage must be between 0 and 100");
  }

  return request;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  // DO-3: privileged ingestion is reachable only by the scheduled internal job.
  // Authentication is checked before any credential is read or provider work
  // begins, so an unauthenticated caller can never trigger Copernicus usage or
  // a database write. Fail-closed when the secret is not configured.
  const auth = authorizeInternalJob(
    extractInternalJobSecret(req.headers),
    Deno.env.get(INTERNAL_JOB_SECRET_ENV),
  );
  // Explicit `=== false` comparison: this project typechecks without
  // `strictNullChecks`, where truthiness narrowing on a boolean-literal
  // discriminant is not applied.
  if (auth.authorized === false) {
    console.warn("[BE-4] rejected internal-job request", { errorCode: auth.errorCode });
    return jsonResponse({ error: auth.message, errorCode: auth.errorCode }, auth.status);
  }

  try {
    const clientId = Deno.env.get("COPERNICUS_CLIENT_ID");
    const clientSecret = Deno.env.get("COPERNICUS_CLIENT_SECRET");

    if (!clientId || !clientSecret) {
      return jsonResponse({
        error: "Copernicus credentials are not configured",
        errorCode: "configuration",
      }, 500);
    }

    let body: unknown = {};
    try {
      body = await req.json();
    } catch {
      body = {};
    }

    const request = parseRequest(body);
    const provider = createCopernicusIngestionProvider({ clientId, clientSecret });
    const persistence = resolvePersistence();
    const result = await runIngestion(request, provider, persistence);

    console.info("[BE-4] ingestion result", safeIngestionLog(result));

    if (result.status === "failed") {
      const status = result.failure.category === "persistence" ? 503 : 502;
      return jsonResponse({ ...result, errorCode: result.failure.category }, status);
    }

    return jsonResponse(result);
  } catch (error) {
    if (error instanceof Error) {
      console.error("[BE-4] invalid ingestion request", { message: error.message });
      return jsonResponse({ error: error.message, errorCode: "validation" }, 400);
    }

    console.error("[BE-4] unexpected ingestion boundary error");
    return jsonResponse({ error: "Satellite ingestion failed", errorCode: "unknown" }, 500);
  }
});
