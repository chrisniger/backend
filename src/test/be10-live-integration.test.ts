/**
 * BE-10 live dev/test integration — opt-in, dev/test only.
 *
 * Runs the budget guard against the real BE-10 tables and SQL functions:
 * atomic reservation, accounting, the 70% admin warning, exhaustion with
 * credit_exhausted gaps, BE-6 freshness and next-period recovery.
 *
 * It never touches real accounting periods. Every case uses a synthetic UTC day
 * in 2030, so the current-period placeholder budget and real observations are
 * unaffected. Reservations, gaps and notification claims for those periods are
 * removed in afterAll; usage rows are append-only by design and retained.
 *
 * Opt in with BE10_LIVE_INTEGRATION=1 and BE10_LIVE_EXPECTED_PROJECT_REF set to
 * the approved dev/test ref. The target is checked before any privileged client
 * is constructed.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { assertApprovedDevTestTarget, isLiveWriteOptedIn } from "./live-project-guard";
import {
  LiveBudgetStore,
  cleanupBudgetPeriods,
  createLiveCreditStatusReader,
  createLiveDashboardStore,
} from "./be10-live-budget-store";
import { createBudgetGuard, successfulAttempt } from "../../supabase/functions/copernicus-data/budget-guard";
import type { BudgetRequestContext } from "../../supabase/functions/copernicus-data/budget-guard";
import {
  evaluateBudgetNotifications,
  type BudgetNotification,
  type BudgetNotificationSink,
} from "../../supabase/functions/copernicus-data/budget-notifications";
import {
  persistCreditExhaustionGaps,
  type LatestObservationLookup,
} from "../../supabase/functions/copernicus-data/budget-gap";
import { loadDashboard, parseDashboardRequest } from "../../supabase/functions/dashboard-api/dashboard-service";
import type { Phase1Indicator } from "../../supabase/functions/copernicus-data/domain";

const APPROVED_REF = "wgbdrverontxeqnaspcn";
const REGION = "vembanad";
const SOURCE = "sentinel-2-l2a";

const url = process.env.BE10_LIVE_SUPABASE_URL ?? process.env.SUPABASE_URL;
const serviceRoleKey = process.env.BE10_LIVE_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY;
const LIVE_OPT_IN = isLiveWriteOptedIn(process.env.BE10_LIVE_INTEGRATION);
if (LIVE_OPT_IN) {
  assertApprovedDevTestTarget({
    url,
    expectedProjectRef: process.env.BE10_LIVE_EXPECTED_PROJECT_REF,
    suiteName: "BE-10 live integration",
  });
}
const LIVE_READY = LIVE_OPT_IN && Boolean(url && serviceRoleKey);

/** Synthetic periods, each isolating one case. */
const DAY = {
  reserve: "2030-01-15T02:30:00.000Z",
  guard: "2030-01-16T02:30:00.000Z",
  threshold: "2030-01-17T02:30:00.000Z",
  gaps: "2030-01-18T02:30:00.000Z",
  exhausted: "2030-01-19T02:30:00.000Z",
  recovery: "2030-01-20T02:30:00.000Z",
} as const;
const PERIODS = Object.values(DAY).map((instant) => instant.slice(0, 10));

const PROPERTY_KEYS: Record<Phase1Indicator, string> = { ndti: "ndti", ndci: "ndci", ndwi: "ndwi" };

class CollectingSink implements BudgetNotificationSink {
  readonly delivered: BudgetNotification[] = [];
  async deliver(notification: BudgetNotification): Promise<void> {
    this.delivered.push(notification);
  }
}

function uniqueId(label: string): string {
  return `be10-live-${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

describe.skipIf(!LIVE_READY)("BE-10 live integration (blue-sentinel-dev_TEST only)", () => {
  let client: SupabaseClient;
  let store: LiveBudgetStore;

  beforeAll(() => {
    if (!url || process.env.BE10_LIVE_EXPECTED_PROJECT_REF !== APPROVED_REF) {
      throw new Error("BE-10 live refuses any project other than blue-sentinel-dev_TEST");
    }
    client = createClient(url, serviceRoleKey ?? "", { auth: { persistSession: false, autoRefreshToken: false } });
    store = new LiveBudgetStore(client);
  });

  afterAll(async () => {
    if (!client) return;
    const removed = await cleanupBudgetPeriods(client, PERIODS);
    console.info("[BE-10 live cleanup]", removed);
  });

  it("reserves up to the ceiling and denies the request that would exceed it", async () => {
    const now = new Date(DAY.reserve);
    const policy = await store.resolveActivePolicy({ now });
    expect(policy).not.toBeNull();
    if (policy === null) throw new Error("no active budget policy");

    const fillRequestId = uniqueId("fill");
    const fill = await store.reserve({ requestId: fillRequestId, units: policy.limitValue, now });
    expect(fill.granted).toBe(true);

    const denied = await store.reserve({ requestId: uniqueId("over"), units: 1, now });
    expect(denied.granted).toBe(false);
    if (denied.granted === false) {
      expect(denied.reason).toBe("exhausted");
      expect(denied.snapshot.limitValue).toBe(policy.limitValue);
      expect(denied.snapshot.usedUnits).toBe(policy.limitValue);
    }

    expect(await store.committedUnits(policy.id, DAY.reserve.slice(0, 10))).toBe(policy.limitValue);

    // Release the fill so the period's counters read back cleanly.
    await store.reconcile(fillRequestId, "release");
    expect(await store.committedUnits(policy.id, DAY.reserve.slice(0, 10))).toBe(0);
  });

  it("consumes the reservation and records usage for a successful attempt", async () => {
    const now = new Date(DAY.guard);
    const policy = await store.resolveActivePolicy({ now });
    if (policy === null) throw new Error("no active budget policy");

    const guard = createBudgetGuard(store, { now: () => now });
    const context: BudgetRequestContext = {
      requestId: uniqueId("guard"),
      regionKey: REGION,
      sourceKey: SOURCE,
      polygonRef: "whole_area",
      geometrySnapshot: { bbox: [76.3, 9.48, 76.45, 9.65] },
      runReference: "be10-live",
      now,
    };

    const decision = await guard.authorize(context);
    expect(decision.granted).toBe(true);
    if (decision.granted) {
      await guard.settle(context, decision.reservation, successfulAttempt({ httpStatus: 200, requestBytes: 128, responseBytes: 256 }));
    }

    expect(await store.committedUnits(policy.id, DAY.guard.slice(0, 10))).toBe(1);

    // Usage history is append-only and retained across runs, so assert on this
    // attempt's own row rather than a period sum, which accumulates.
    const { data, error } = await client
      .from("copernicus_usage")
      .select("outcome,http_status,request_bytes,response_bytes,reserved_units,consumed_units,cost_provenance")
      .eq("request_id", context.requestId)
      .maybeSingle();
    expect(error).toBeNull();
    expect(data).toMatchObject({
      outcome: "success",
      http_status: 200,
      request_bytes: 128,
      response_bytes: 256,
      reserved_units: 1,
      consumed_units: 1,
      cost_provenance: "not_exposed_by_provider",
    });
  });

  it("warns at 70% and notifies stale data at exhaustion, once per period", async () => {
    const now = new Date(DAY.threshold);
    const policy = await store.resolveActivePolicy({ now });
    if (policy === null) throw new Error("no active budget policy");

    const seventyPercent = Math.ceil(policy.limitValue * 0.7);
    await store.reserve({ requestId: uniqueId("70"), units: seventyPercent, now });

    const sink = new CollectingSink();
    const atSeventy = await evaluateBudgetNotifications(store, sink, {
      now,
      environment: "test",
      regionKey: REGION,
      sourceKey: SOURCE,
    });
    expect(atSeventy.adminNotificationClaimed).toBe(true);
    expect(atSeventy.staleDataNotificationClaimed).toBe(false);

    await store.reserve({ requestId: uniqueId("100"), units: policy.limitValue - seventyPercent, now });
    const atHundred = await evaluateBudgetNotifications(store, sink, {
      now,
      environment: "test",
      regionKey: REGION,
      sourceKey: SOURCE,
    });
    expect(atHundred.adminNotificationClaimed).toBe(false);
    expect(atHundred.staleDataNotificationClaimed).toBe(true);
    expect(sink.delivered.map((notification) => notification.kind)).toEqual(["admin_threshold", "user_stale_data"]);
    expect(sink.delivered.every((notification) => notification.delivery === "log_only")).toBe(true);

    const { count } = await client
      .from("budget_notification")
      .select("id", { count: "exact", head: true })
      .eq("accounting_period", DAY.threshold.slice(0, 10));
    expect(count).toBe(2);
  });

  it("records credit_exhausted gaps and exposes them through BE-6 freshness", async () => {
    const now = new Date(DAY.gaps);
    const policy = await store.resolveActivePolicy({ now });
    if (policy === null) throw new Error("no active budget policy");

    await store.reserve({ requestId: uniqueId("gap"), units: policy.limitValue, now });

    const lookup: LatestObservationLookup = {
      async latestObservedAt({ regionKey, sourceKey, indicator }) {
        const { data: feature } = await client
          .from("feature_of_interest")
          .select("id")
          .eq("region_id", regionKey)
          .eq("kind", "whole_area")
          .maybeSingle();
        if (!feature?.id) return null;
        const { data } = await client
          .from("observation")
          .select("phenomenon_time")
          .eq("property_key", PROPERTY_KEYS[indicator])
          .eq("feature_id", String(feature.id))
          .eq("source_id", sourceKey)
          .order("phenomenon_time", { ascending: false })
          .limit(1)
          .maybeSingle();
        return data?.phenomenon_time ? String(data.phenomenon_time) : null;
      },
    };

    const gaps = await persistCreditExhaustionGaps(store, lookup, {
      policyId: policy.id,
      accountingPeriod: DAY.gaps.slice(0, 10),
      regionKey: REGION,
      sourceKey: SOURCE,
      indicators: ["ndti", "ndci", "ndwi"],
      budgetSnapshot: { unit: "request_count", limit: policy.limitValue, used: policy.limitValue },
      detectedAt: now.toISOString(),
    });
    expect(gaps).toHaveLength(3);
    expect(gaps.every((gap) => gap.lastSuccessfulObservedAt !== null)).toBe(true);

    const dashboard = await loadDashboard(
      createLiveDashboardStore(client),
      parseDashboardRequest(
        new URL("https://local.test/functions/v1/dashboard-api?region=vembanad&source=sentinel-2-l2a&historyDays=90&alertLimit=50"),
        now.toISOString(),
      ),
      createLiveCreditStatusReader(client),
    );

    expect(dashboard.pipeline.creditExhausted).toBe(true);
    expect(dashboard.pipeline.budget?.committedUnits).toBe(policy.limitValue);
    const ndti = dashboard.features.flatMap((feature) => feature.indicators).find((indicator) => indicator.key === "ndti");
    expect(ndti?.availability.unavailableReason).toBe("credit_exhausted");
  });

  it("resumes ingestion on a new UTC accounting period", async () => {
    const exhausted = new Date(DAY.exhausted);
    const policy = await store.resolveActivePolicy({ now: exhausted });
    if (policy === null) throw new Error("no active budget policy");

    await store.reserve({ requestId: uniqueId("exhaust"), units: policy.limitValue, now: exhausted });
    const denied = await store.reserve({ requestId: uniqueId("exhaust2"), units: 1, now: exhausted });
    expect(denied.granted).toBe(false);

    const nextDay = new Date(DAY.recovery);
    const recovered = await store.reserve({ requestId: uniqueId("recover"), units: 1, now: nextDay });
    expect(recovered.granted).toBe(true);
    if (recovered.granted) {
      expect(recovered.reservation.accountingPeriod).toBe(DAY.recovery.slice(0, 10));
      expect(recovered.reservation.remainingUnits).toBe(policy.limitValue - 1);
    }
  });
});
