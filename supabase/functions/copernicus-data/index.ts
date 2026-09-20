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
import { PHASE1_INDICATORS, type Phase1Indicator } from "./domain.ts";
import {
  SupabasePersistenceAdapter,
  UnconfiguredPersistenceAdapter,
  type IngestionPersistenceAdapter,
} from "./persistence.ts";
import { createSupabasePersistenceStore } from "./supabase-store.ts";
import { isAuthorizedInternalRequest, readBoundedJson } from "../_shared/security.ts";
import { parseIngestionRequest } from "./request-validation.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-blue-sentinel-internal-job-secret, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  // This endpoint spends provider quota and writes through a service-role key.
  // A separate internal secret keeps ordinary browser tokens from triggering it.
  if (!isAuthorizedInternalRequest(req, Deno.env.get("BLUE_SENTINEL_INTERNAL_JOB_SECRET"))) {
    return jsonResponse({ error: "Unauthorized", errorCode: "unauthorized" }, 401);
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

    const body = await readBoundedJson(req);
    const request = parseIngestionRequest(body);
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
