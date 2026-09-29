/**
 * BE-4 satellite ingestion HTTP boundary.
 *
 * Reachable only by the scheduled internal job (DO-3): ingestion consumes
 * Copernicus quota and writes confirmed-schema rows, so the internal-job
 * secret is checked before any credential is read or any provider work begins.
 *
 * All request-shape and authorization logic lives in runtime-neutral modules
 * (`request.ts`, `_shared/internal-job-boundary.ts`) so it can be tested in
 * Node; this file only wires the Deno environment to them.
 */

import {
  createCopernicusIngestionProvider,
  runIngestion,
  safeIngestionLog,
} from "./ingestion.ts";
import { PHASE1_INDICATORS, type Phase1Indicator } from "./domain.ts";
import {
  jsonResponse,
  createInternalJobRequestHandler,
} from "../_shared/internal-job-boundary.ts";
import { INTERNAL_JOB_SECRET_ENV } from "../_shared/security.ts";
import {
  SupabasePersistenceAdapter,
  UnconfiguredPersistenceAdapter,
  type IngestionPersistenceAdapter,
} from "./persistence.ts";
import { createSupabasePersistenceStore } from "./supabase-store.ts";
import { parseIngestionRequest } from "./request.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version, x-blue-sentinel-job-secret",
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

async function runIngestionRequest(req: Request): Promise<Response> {
  try {
    const clientId = Deno.env.get("COPERNICUS_CLIENT_ID");
    const clientSecret = Deno.env.get("COPERNICUS_CLIENT_SECRET");

    if (!clientId || !clientSecret) {
      return jsonResponse(corsHeaders, {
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

    const request = parseIngestionRequest(body);
    const provider = createCopernicusIngestionProvider({ clientId, clientSecret });
    const persistence = resolvePersistence();
    const result = await runIngestion(request, provider, persistence);

    console.info("[BE-4] ingestion result", safeIngestionLog(result));

    if (result.status === "failed") {
      const status = result.failure.category === "persistence" ? 503 : 502;
      return jsonResponse(corsHeaders, { ...result, errorCode: result.failure.category }, status);
    }

    return jsonResponse(corsHeaders, result);
  } catch (error) {
    if (error instanceof Error) {
      console.error("[BE-4] invalid ingestion request", { message: error.message });
      return jsonResponse(corsHeaders, { error: error.message, errorCode: "validation" }, 400);
    }

    console.error("[BE-4] unexpected ingestion boundary error");
    return jsonResponse(corsHeaders, { error: "Satellite ingestion failed", errorCode: "unknown" }, 500);
  }
}

Deno.serve(
  createInternalJobRequestHandler({
    label: "[BE-4]",
    corsHeaders,
    readServerSecret: () => Deno.env.get(INTERNAL_JOB_SECRET_ENV),
    handle: runIngestionRequest,
  }),
);
