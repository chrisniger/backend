/**
 * Supabase implementation of the BE-10 budget store port.
 *
 * This is the only BE-10 module that talks to PostgREST/the RPC layer, and it
 * must never be imported by browser code: it requires the server-side
 * service-role key. The atomic reservation is delegated to the
 * `reserve_budget` SQL function, so overlapping Edge Function instances cannot
 * exceed the ceiling; this adapter never computes the allowance itself.
 */

import { createClient } from "npm:@supabase/supabase-js@2";
import type {
  BudgetPolicy,
  BudgetReservation,
  BudgetReservationOutcome,
  BudgetUsageRecord,
  CreditGapRecord,
  NotificationClaim,
} from "./budget-domain.ts";
import type { Phase1Indicator } from "./domain.ts";
import type { LatestObservationLookup } from "./budget-gap.ts";
import {
  BudgetStoreError,
  type ActivePolicyQuery,
  type BudgetStore,
  type CreditGapQuery,
  type ReserveBudgetRequest,
  type UsageTotals,
} from "./budget-store.ts";

interface PostgrestLikeError {
  message?: string;
  code?: string;
  details?: string;
}

function fail(operation: string, error: PostgrestLikeError | null): never {
  throw new BudgetStoreError(`${operation} failed: ${error?.message ?? "Supabase request failed"}`);
}

function firstRow(data: unknown): Record<string, unknown> | null {
  if (Array.isArray(data)) {
    return data.length > 0 ? (data[0] as Record<string, unknown>) : null;
  }
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : value === null || value === undefined
      ? null
      : (() => {
          const parsed = Number(value);
          return Number.isFinite(parsed) ? parsed : null;
        })();
}

function toPolicy(row: Record<string, unknown>): BudgetPolicy | null {
  const measurementUnit = String(row.measurement_unit ?? "");
  const period = String(row.period ?? "");
  if (measurementUnit !== "request_count" || period !== "utc_day") return null;
  const limit = numberOrNull(row.limit_value);
  if (limit === null) return null;
  return {
    id: String(row.id),
    name: String(row.name),
    measurementUnit,
    period,
    limitValue: limit,
    active: row.active === true,
    effectiveFrom: String(row.effective_from),
    notes: row.notes === null || row.notes === undefined ? null : String(row.notes),
  };
}

function toReservationOutcome(row: Record<string, unknown>): BudgetReservationOutcome {
  if (row.granted !== true) {
    const reason = row.denial_reason === "not_configured" ? "not_configured" : "exhausted";
    return {
      granted: false,
      reason,
      snapshot: {
        policyId: row.policy_id === null || row.policy_id === undefined ? null : String(row.policy_id),
        measurementUnit: row.limit_value === null || row.limit_value === undefined ? null : "request_count",
        limitValue: numberOrNull(row.limit_value),
        usedUnits: numberOrNull(row.used_units),
        accountingPeriod:
          row.accounting_period === null || row.accounting_period === undefined
            ? null
            : String(row.accounting_period),
        resetsAt: row.resets_at === null || row.resets_at === undefined ? null : String(row.resets_at),
      },
    };
  }

  const reservation: BudgetReservation = {
    reservationId: String(row.reservation_id),
    policyId: String(row.policy_id),
    accountingPeriod: String(row.accounting_period),
    reservedUnits: numberOrNull(row.reserved_units) ?? 0,
    limitValue: numberOrNull(row.limit_value) ?? 0,
    usedUnits: numberOrNull(row.used_units) ?? 0,
    remainingUnits: numberOrNull(row.remaining_units) ?? 0,
    resetsAt: String(row.resets_at),
  };
  return { granted: true, reservation };
}

/**
 * Reads the last persisted observation instant for a credit_exhausted gap.
 *
 * The whole-area feature is resolved from the confirmed reference data rather
 * than assumed, and a missing property-key mapping returns `null` so the gap is
 * still recorded instead of failing the reporting step.
 */
export function createSupabaseLatestObservationLookup(
  url: string,
  serviceRoleKey: string,
  observedPropertyKeys: Partial<Record<Phase1Indicator, string>>,
): LatestObservationLookup {
  const client = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return {
    async latestObservedAt({ regionKey, sourceKey, indicator }) {
      const propertyKey = observedPropertyKeys[indicator];
      if (!propertyKey) return null;

      const { data: feature, error: featureError } = await client
        .from("feature_of_interest")
        .select("id")
        .eq("region_id", regionKey)
        .eq("kind", "whole_area")
        .maybeSingle();
      if (featureError) fail("whole-area feature lookup", featureError);
      if (!feature?.id) return null;

      const { data, error } = await client
        .from("observation")
        .select("phenomenon_time")
        .eq("property_key", propertyKey)
        .eq("feature_id", String(feature.id))
        .eq("source_id", sourceKey)
        .order("phenomenon_time", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) fail("latest observation lookup", error);
      return data?.phenomenon_time ? String(data.phenomenon_time) : null;
    },
  };
}

/**
 * Creates the production budget store.
 *
 * Reads use the confirmed BE-10 tables; the reservation and reconciliation are
 * SQL functions, so the client cannot accidentally re-implement the allowance
 * arithmetic in JavaScript.
 */
export function createSupabaseBudgetStore(
  url: string,
  serviceRoleKey: string,
): BudgetStore {
  const client = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return {
    async resolveActivePolicy(query: ActivePolicyQuery) {
      if (query.policyId) {
        const { data, error } = await client
          .from("budget_policy")
          .select("id,name,measurement_unit,period,limit_value,active,effective_from,notes")
          .eq("id", query.policyId)
          .maybeSingle();
        if (error) fail("active-policy lookup", error);
        return data ? toPolicy(data as Record<string, unknown>) : null;
      }

      const { data, error } = await client
        .from("budget_policy")
        .select("id,name,measurement_unit,period,limit_value,active,effective_from,notes")
        .eq("active", true)
        .lte("effective_from", query.now.toISOString())
        .order("effective_from", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) fail("active-policy lookup", error);
      return data ? toPolicy(data as Record<string, unknown>) : null;
    },

    async reserve(request: ReserveBudgetRequest) {
      const { data, error } = await client.rpc("reserve_budget", {
        p_request_id: request.requestId,
        p_reserved_units: request.units,
        p_now: request.now.toISOString(),
        p_policy_id: request.policyId ?? null,
      });
      if (error) fail("budget reservation", error);
      const row = firstRow(data);
      if (!row) throw new BudgetStoreError("budget reservation returned no row");
      return toReservationOutcome(row);
    },

    async reconcile(requestId: string, disposition: "consume" | "release") {
      const { error } = await client.rpc("reconcile_budget", {
        p_request_id: requestId,
        p_state: disposition === "consume" ? "consumed" : "released",
      });
      if (error) fail("budget reconciliation", error);
    },

    async recordUsage(record: BudgetUsageRecord) {
      const { error } = await client
        .from("copernicus_usage")
        .upsert(
          {
            request_id: record.requestId,
            occurred_at: record.occurredAt,
            accounting_period: record.accountingPeriod,
            policy_id: record.policyId,
            reservation_id: record.reservationId,
            region_key: record.regionKey,
            source_key: record.sourceKey,
            polygon_ref: record.polygonRef,
            geometry_snapshot: record.geometrySnapshot,
            outcome: record.outcome,
            http_status: record.httpStatus,
            request_bytes: record.requestBytes,
            response_bytes: record.responseBytes,
            provider_reported_cost: record.providerReportedCost,
            cost_unit: record.costUnit,
            cost_provenance: record.costProvenance,
            reserved_units: record.reservedUnits,
            consumed_units: record.consumedUnits,
            failure_class: record.failureClass,
            run_reference: record.runReference,
          },
          { onConflict: "request_id", ignoreDuplicates: true },
        );
      if (error) fail("usage record write", error);
    },

    async sumUsage(policyId: string, accountingPeriod: string): Promise<UsageTotals> {
      const { data, error } = await client
        .from("copernicus_usage")
        .select("reserved_units,consumed_units")
        .eq("policy_id", policyId)
        .eq("accounting_period", accountingPeriod);
      if (error) fail("usage sum", error);

      let reservedUnits = 0;
      let consumedUnits = 0;
      for (const row of Array.isArray(data) ? data : []) {
        const record = row as Record<string, unknown>;
        reservedUnits += numberOrNull(record.reserved_units) ?? 0;
        consumedUnits += numberOrNull(record.consumed_units) ?? 0;
      }
      return { reservedUnits, consumedUnits };
    },

    async committedUnits(policyId: string, accountingPeriod: string) {
      // The live counter is the reservation table, not the usage history: a
      // usage row cannot say whether its reservation was later released.
      const { data, error } = await client
        .from("budget_reservation")
        .select("reserved_units")
        .eq("policy_id", policyId)
        .eq("accounting_period", accountingPeriod)
        .in("state", ["reserved", "consumed"]);
      if (error) fail("committed units read", error);

      let committed = 0;
      for (const row of Array.isArray(data) ? data : []) {
        committed += numberOrNull((row as Record<string, unknown>).reserved_units) ?? 0;
      }
      return committed;
    },

    async upsertCreditGap(gap: CreditGapRecord) {
      const { error } = await client.from("copernicus_credit_gap").upsert(
        {
          policy_id: gap.policyId,
          accounting_period: gap.accountingPeriod,
          region_key: gap.regionKey,
          source_key: gap.sourceKey,
          indicator: gap.indicator,
          gap_reason: "credit_exhausted",
          last_successful_observed_at: gap.lastSuccessfulObservedAt,
          budget_snapshot: gap.budgetSnapshot,
          detected_at: gap.detectedAt,
        },
        {
          onConflict: "policy_id,accounting_period,region_key,source_key,indicator",
          ignoreDuplicates: false,
        },
      );
      if (error) fail("credit gap write", error);
    },

    async findCreditGaps(query: CreditGapQuery) {
      const { data, error } = await client
        .from("copernicus_credit_gap")
        .select("policy_id,accounting_period,region_key,source_key,indicator,last_successful_observed_at,budget_snapshot,detected_at")
        .eq("policy_id", query.policyId)
        .eq("accounting_period", query.accountingPeriod);
      if (error) fail("credit gap read", error);

      return (Array.isArray(data) ? data : []).map((row): CreditGapRecord => {
        const record = row as Record<string, unknown>;
        return {
          policyId: String(record.policy_id),
          accountingPeriod: String(record.accounting_period),
          regionKey: String(record.region_key),
          sourceKey: String(record.source_key),
          indicator: String(record.indicator) as CreditGapRecord["indicator"],
          lastSuccessfulObservedAt:
            record.last_successful_observed_at === null ||
            record.last_successful_observed_at === undefined
              ? null
              : String(record.last_successful_observed_at),
          budgetSnapshot:
            typeof record.budget_snapshot === "object" && record.budget_snapshot !== null
              ? (record.budget_snapshot as Record<string, unknown>)
              : {},
          detectedAt: String(record.detected_at),
        };
      });
    },

    async claimNotification(claim: NotificationClaim) {
      // `ignoreDuplicates: true` returns only the row this call created, so an
      // empty result means another run already owns this notification.
      const { data, error } = await client
        .from("budget_notification")
        .upsert(
          {
            dedup_key: claim.dedupKey,
            policy_id: claim.policyId,
            accounting_period: claim.accountingPeriod,
            notification_kind: claim.kind,
            threshold: claim.threshold,
            payload: claim.payload,
            status: "pending",
          },
          { onConflict: "dedup_key", ignoreDuplicates: true },
        )
        .select("id");
      if (error) fail("notification claim", error);
      return Array.isArray(data) && data.length > 0;
    },
  };
}
