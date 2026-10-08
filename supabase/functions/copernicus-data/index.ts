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
import { safeBoundaryError } from "../_shared/redaction.ts";
import {
  SupabasePersistenceAdapter,
  UnconfiguredPersistenceAdapter,
  type IngestionPersistenceAdapter,
} from "./persistence.ts";
import { createSupabasePersistenceStore } from "./supabase-store.ts";
import {
  createSupabaseBudgetStore,
  createSupabaseLatestObservationLookup,
} from "./supabase-budget-store.ts";
import { createBudgetGuard, type BudgetGuard } from "./budget-guard.ts";
import { persistCreditExhaustionGaps, type LatestObservationLookup } from "./budget-gap.ts";
import {
  evaluateBudgetNotifications,
  LoggingBudgetNotificationSink,
} from "./budget-notifications.ts";
import type { BudgetStore } from "./budget-store.ts";
import { parseIngestionRequest } from "./request.ts";

// Server-to-server only: no browser CORS permissions are advertised.
const boundaryHeaders: Record<string, string> = {};

/** Log-only today; replace when an external notification channel is approved. */
const budgetNotificationSink = new LoggingBudgetNotificationSink();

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

/**
 * BE-10 dependencies resolved from the same server configuration as BE-4
 * persistence: the budget store, the guard that reserves against it, and the
 * latest-observation reader used when recording a credit_exhausted gap.
 */
interface BudgetDependencies {
  store: BudgetStore;
  guard: BudgetGuard;
  latest: LatestObservationLookup;
}

/**
 * Builds the credit budget dependencies for the confirmed schema.
 *
 * The guard reads the active policy from `budget_policy` at request time and
 * reserves capacity atomically before the chargeable request. It is absent only
 * when Supabase server configuration is missing, and in that case persistence
 * already fails the run closed before any provider call.
 */
function resolveBudget(): BudgetDependencies | undefined {
  const url = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceRoleKey) return undefined;

  const store = createSupabaseBudgetStore(url, serviceRoleKey);
  return {
    store,
    guard: createBudgetGuard(store),
    latest: createSupabaseLatestObservationLookup(
      url,
      serviceRoleKey,
      readObservedPropertyKeys((name) => Deno.env.get(name)),
    ),
  };
}

async function runIngestionRequest(req: Request): Promise<Response> {
  let parsingRequest = false;
  try {
    const clientId = Deno.env.get("COPERNICUS_CLIENT_ID");
    const clientSecret = Deno.env.get("COPERNICUS_CLIENT_SECRET");

    if (!clientId || !clientSecret) {
      return jsonResponse(boundaryHeaders, {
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

    parsingRequest = true;
    const request = parseIngestionRequest(body);
    parsingRequest = false;
    const provider = createCopernicusIngestionProvider({ clientId, clientSecret });
    const persistence = resolvePersistence();
    const budget = resolveBudget();
    const result = await runIngestion(request, provider, persistence, budget?.guard);

    console.info("[BE-4] ingestion result", safeIngestionLog(result));

    // A credit_exhausted run records one explicit gap per affected indicator, so
    // exhausted-budget missing data is distinguishable from cloud/no-data and
    // provider failure and the last successful update is preserved. No
    // observation is written for the gap.
    if (result.status === "credit_exhausted" && budget && result.budgetSnapshot.policyId) {
      try {
        await persistCreditExhaustionGaps(budget.store, budget.latest, {
          policyId: result.budgetSnapshot.policyId,
          accountingPeriod: result.budgetSnapshot.accountingPeriod ?? "",
          regionKey: result.request.regionKey,
          sourceKey: result.request.sourceKey,
          indicators: result.affectedIndicators,
          budgetSnapshot: { ...result.budgetSnapshot },
          detectedAt: new Date().toISOString(),
        });
      } catch {
        console.error("[BE-4] credit exhaustion gaps could not be recorded");
      }
    }

    // Evaluate the 70% admin threshold and the exhaustion notice from persisted
    // accounting. Delivery is log-only: no external channel is approved yet.
    if (budget) {
      try {
        await evaluateBudgetNotifications(budget.store, budgetNotificationSink, {
          now: new Date(),
          environment: Deno.env.get("BLUE_SENTINEL_ENVIRONMENT")?.trim() || "be4",
          regionKey: request.regionKey,
          sourceKey: request.sourceKey,
        });
      } catch {
        console.error("[BE-4] budget notification evaluation failed");
      }
    }

    if (result.status === "failed") {
      const safeFailure = safeBoundaryError(new Error(result.failure.message));
      console.error("[BE-4] ingestion stage failed", safeFailure);
      const status = result.failure.category === "persistence" ? 503 : 502;
      return jsonResponse(boundaryHeaders, {
        ...result,
        failure: { ...result.failure, message: safeFailure.message },
        errorCode: result.failure.category,
      }, status);
    }

    return jsonResponse(boundaryHeaders, result);
  } catch (error) {
    const safeError = safeBoundaryError(error);
    console.error("[BE-4] ingestion boundary error", safeError);
    const isValidation = parsingRequest && error instanceof Error;
    return jsonResponse(boundaryHeaders, {
      error: safeError.message,
      errorCode: isValidation ? "validation" : "unknown",
    }, isValidation ? 400 : 500);
  }
}

Deno.serve(
  createInternalJobRequestHandler({
    label: "[BE-4]",
    corsHeaders: boundaryHeaders,
    readServerSecret: () => Deno.env.get(INTERNAL_JOB_SECRET_ENV),
    handle: runIngestionRequest,
  }),
);
