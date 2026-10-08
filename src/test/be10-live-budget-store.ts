/**
 * Live Supabase adapters for the guarded BE-10 suites.
 *
 * The Edge modules use Deno's `npm:` specifier, which the Node test runtime
 * cannot import, so the live suites talk to the real tables and RPCs through a
 * compact adapter here. It mirrors `supabase-budget-store.ts` and
 * `supabase-credit-status.ts`; the atomic allowance logic stays in the
 * `reserve_budget`/`reconcile_budget` SQL functions, which these call directly.
 *
 * Every consumer is gated by `assertApprovedDevTestTarget` and an explicit
 * opt-in, so this never runs against an unapproved project.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  ActivePolicyQuery,
  BudgetStore,
  CreditGapQuery,
  ReserveBudgetRequest,
  UsageTotals,
} from "../../supabase/functions/copernicus-data/budget-store";
import {
  reservationOutcomeFromRpc,
  type BudgetPolicy,
  type BudgetReservationOutcome,
  type BudgetUsageRecord,
  type CreditGapRecord,
  type NotificationClaim,
} from "../../supabase/functions/copernicus-data/budget-domain";
import type {
  CreditStatus,
  CreditStatusReader,
  Phase1PropertyKey,
} from "../../supabase/functions/dashboard-api/domain";
import { isPhase1PropertyKey } from "../../supabase/functions/dashboard-api/domain";
import type {
  AlertRow,
  DashboardStore,
  DashboardStoreResult,
  ObservationRow,
} from "../../supabase/functions/dashboard-api/dashboard-store";

const POLICY_COLUMNS = "id,name,measurement_unit,period,limit_value,active,effective_from,notes";

function firstRow(data: unknown): Record<string, unknown> | null {
  if (Array.isArray(data)) return data.length > 0 ? (data[0] as Record<string, unknown>) : null;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toPolicy(row: Record<string, unknown>): BudgetPolicy {
  return {
    id: String(row.id),
    name: String(row.name),
    measurementUnit: "request_count",
    period: "utc_day",
    limitValue: numberOrNull(row.limit_value) ?? 0,
    active: row.active === true,
    effectiveFrom: String(row.effective_from),
    notes: row.notes === null || row.notes === undefined ? null : String(row.notes),
  };
}

/** Live BudgetStore over the confirmed BE-10 tables and SQL functions. */
export class LiveBudgetStore implements BudgetStore {
  constructor(private readonly client: SupabaseClient) {}

  async resolveActivePolicy(query: ActivePolicyQuery): Promise<BudgetPolicy | null> {
    if (query.policyId) {
      const { data, error } = await this.client
        .from("budget_policy")
        .select(POLICY_COLUMNS)
        .eq("id", query.policyId)
        .maybeSingle();
      if (error) throw new Error(`active-policy lookup failed: ${error.message}`);
      return data ? toPolicy(data as Record<string, unknown>) : null;
    }
    const { data, error } = await this.client
      .from("budget_policy")
      .select(POLICY_COLUMNS)
      .eq("active", true)
      .lte("effective_from", query.now.toISOString())
      .order("effective_from", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(`active-policy lookup failed: ${error.message}`);
    return data ? toPolicy(data as Record<string, unknown>) : null;
  }

  async reserve(request: ReserveBudgetRequest): Promise<BudgetReservationOutcome> {
    const { data, error } = await this.client.rpc("reserve_budget", {
      p_request_id: request.requestId,
      p_reserved_units: request.units,
      p_now: request.now.toISOString(),
      p_policy_id: request.policyId ?? null,
    });
    if (error) throw new Error(`budget reservation failed: ${error.message}`);
    const row = firstRow(data);
    if (!row) throw new Error("budget reservation returned no row");
    return reservationOutcomeFromRpc(row, request.units);
  }

  async reconcile(requestId: string, disposition: "consume" | "release"): Promise<void> {
    const { error } = await this.client.rpc("reconcile_budget", {
      p_request_id: requestId,
      p_state: disposition === "consume" ? "consumed" : "released",
    });
    if (error) throw new Error(`budget reconciliation failed: ${error.message}`);
  }

  async recordUsage(record: BudgetUsageRecord): Promise<void> {
    const { error } = await this.client.from("copernicus_usage").upsert(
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
    if (error) throw new Error(`usage record write failed: ${error.message}`);
  }

  async sumUsage(policyId: string, accountingPeriod: string): Promise<UsageTotals> {
    const { data, error } = await this.client
      .from("copernicus_usage")
      .select("reserved_units,consumed_units")
      .eq("policy_id", policyId)
      .eq("accounting_period", accountingPeriod);
    if (error) throw new Error(`usage sum failed: ${error.message}`);
    let reservedUnits = 0;
    let consumedUnits = 0;
    for (const row of Array.isArray(data) ? data : []) {
      const record = row as Record<string, unknown>;
      reservedUnits += numberOrNull(record.reserved_units) ?? 0;
      consumedUnits += numberOrNull(record.consumed_units) ?? 0;
    }
    return { reservedUnits, consumedUnits };
  }

  async committedUnits(policyId: string, accountingPeriod: string): Promise<number> {
    const { data, error } = await this.client
      .from("budget_reservation")
      .select("reserved_units")
      .eq("policy_id", policyId)
      .eq("accounting_period", accountingPeriod)
      .in("state", ["reserved", "consumed"]);
    if (error) throw new Error(`committed units read failed: ${error.message}`);
    let committed = 0;
    for (const row of Array.isArray(data) ? data : []) {
      committed += numberOrNull((row as Record<string, unknown>).reserved_units) ?? 0;
    }
    return committed;
  }

  async upsertCreditGap(gap: CreditGapRecord): Promise<void> {
    const { error } = await this.client.from("copernicus_credit_gap").upsert(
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
      { onConflict: "policy_id,accounting_period,region_key,source_key,indicator" },
    );
    if (error) throw new Error(`credit gap write failed: ${error.message}`);
  }

  async findCreditGaps(query: CreditGapQuery): Promise<CreditGapRecord[]> {
    const { data, error } = await this.client
      .from("copernicus_credit_gap")
      .select("policy_id,accounting_period,region_key,source_key,indicator,last_successful_observed_at,budget_snapshot,detected_at")
      .eq("policy_id", query.policyId)
      .eq("accounting_period", query.accountingPeriod);
    if (error) throw new Error(`credit gap read failed: ${error.message}`);
    return (Array.isArray(data) ? data : []).map((row): CreditGapRecord => {
      const record = row as Record<string, unknown>;
      return {
        policyId: String(record.policy_id),
        accountingPeriod: String(record.accounting_period),
        regionKey: String(record.region_key),
        sourceKey: String(record.source_key),
        indicator: String(record.indicator) as CreditGapRecord["indicator"],
        lastSuccessfulObservedAt:
          record.last_successful_observed_at === null || record.last_successful_observed_at === undefined
            ? null
            : String(record.last_successful_observed_at),
        budgetSnapshot:
          typeof record.budget_snapshot === "object" && record.budget_snapshot !== null
            ? (record.budget_snapshot as Record<string, unknown>)
            : {},
        detectedAt: String(record.detected_at),
      };
    });
  }

  async claimNotification(claim: NotificationClaim): Promise<boolean> {
    const { data, error } = await this.client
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
    if (error) throw new Error(`notification claim failed: ${error.message}`);
    return Array.isArray(data) && data.length > 0;
  }
}

/** Live read-only credit-status reader mirroring the BE-6 Edge reader. */
export function createLiveCreditStatusReader(client: SupabaseClient): CreditStatusReader {
  return {
    async currentStatus(now: string): Promise<CreditStatus | null> {
      const { data: policy, error: policyError } = await client
        .from("budget_policy")
        .select("id,limit_value")
        .eq("active", true)
        .lte("effective_from", now)
        .order("effective_from", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (policyError) throw new Error(`credit policy lookup failed: ${policyError.message}`);
      if (!policy?.id) return null;

      const policyId = String(policy.id);
      const limitValue = numberOrNull(policy.limit_value) ?? 0;
      const accountingPeriod = now.slice(0, 10);

      const [reservations, gaps] = await Promise.all([
        client
          .from("budget_reservation")
          .select("reserved_units")
          .eq("policy_id", policyId)
          .eq("accounting_period", accountingPeriod)
          .in("state", ["reserved", "consumed"]),
        client
          .from("copernicus_credit_gap")
          .select("indicator")
          .eq("policy_id", policyId)
          .eq("accounting_period", accountingPeriod),
      ]);
      if (reservations.error) throw new Error(`credit reservation read failed: ${reservations.error.message}`);
      if (gaps.error) throw new Error(`credit gap read failed: ${gaps.error.message}`);

      let committedUnits = 0;
      for (const row of Array.isArray(reservations.data) ? reservations.data : []) {
        committedUnits += numberOrNull((row as Record<string, unknown>).reserved_units) ?? 0;
      }

      const exhaustedIndicators = (Array.isArray(gaps.data) ? gaps.data : [])
        .map((row) => String((row as Record<string, unknown>).indicator))
        .filter(isPhase1PropertyKey) as Phase1PropertyKey[];

      return {
        policyId,
        accountingPeriod,
        limitValue,
        committedUnits,
        usagePercent: limitValue > 0 ? (committedUnits / limitValue) * 100 : 0,
        exhaustedIndicators,
      };
    },
  };
}

const OBSERVATION_COLUMNS =
  "id,property_key,feature_id,source_id,phenomenon_time,value,std_dev,sample_count,valid_fraction,scene:scene_id(scene_date)";
const ALERT_COLUMNS =
  "id,observation_id,rule_id,feature_id,indicator,severity,current_value,baseline_value,deviation_score,observed_at,message,created_at,observation!inner(source_id)";

function result<T>(data: T | null, error: { message?: string; code?: string } | null): DashboardStoreResult<T> {
  return { data, error: error ? { message: error.message ?? "Supabase request failed", code: error.code } : null };
}

function toObservations(data: unknown): ObservationRow[] {
  if (!Array.isArray(data)) return [];
  return data.map((item) => {
    const row = item as Record<string, unknown>;
    const scene = row.scene as Record<string, unknown> | null;
    return {
      id: String(row.id),
      property_key: String(row.property_key),
      feature_id: String(row.feature_id),
      source_id: String(row.source_id),
      phenomenon_time: String(row.phenomenon_time),
      value: row.value as number | string,
      std_dev: row.std_dev as number | string | null,
      sample_count: row.sample_count as number | null,
      valid_fraction: row.valid_fraction as number | string | null,
      scene_date: scene?.scene_date ? String(scene.scene_date) : null,
    };
  });
}

function toAlerts(data: unknown): AlertRow[] {
  if (!Array.isArray(data)) return [];
  return data.map((item) => {
    const row = item as Record<string, unknown>;
    const observation = row.observation as Record<string, unknown> | null;
    return {
      id: String(row.id),
      observation_id: String(row.observation_id),
      rule_id: String(row.rule_id),
      feature_id: String(row.feature_id),
      indicator: String(row.indicator),
      severity: String(row.severity),
      current_value: row.current_value as number | string,
      baseline_value: row.baseline_value as number | string,
      deviation_score: row.deviation_score as number | string,
      observed_at: String(row.observed_at),
      message: String(row.message),
      created_at: String(row.created_at),
      source_id: observation?.source_id ? String(observation.source_id) : null,
    };
  });
}

/** Minimal live dashboard store so the BE-6 DTO runs against real reads. */
export function createLiveDashboardStore(client: SupabaseClient): DashboardStore {
  return {
    async findRegion(regionId) {
      const { data, error } = await client.from("region").select("id").eq("id", regionId).maybeSingle();
      return result(data?.id ? { id: String(data.id) } : null, error);
    },
    async findSource(sourceId) {
      const { data, error } = await client.from("source").select("id").eq("id", sourceId).maybeSingle();
      return result(data?.id ? { id: String(data.id) } : null, error);
    },
    async findFeatures(regionId) {
      const { data, error } = await client.from("feature_of_interest").select("id,region_id,kind").eq("region_id", regionId);
      return result(
        Array.isArray(data) ? data.map((row) => ({ id: String(row.id), region_id: String(row.region_id), kind: String(row.kind) })) : [],
        error,
      );
    },
    async findObservedProperties(keys) {
      const { data, error } = await client.from("observed_property").select("key,active").in("key", [...keys]);
      return result(
        Array.isArray(data) ? data.map((row) => ({ key: String(row.key), active: row.active === true })) : [],
        error,
      );
    },
    async findLatestObservation(query) {
      let request = client
        .from("observation")
        .select(OBSERVATION_COLUMNS)
        .eq("feature_id", query.featureId)
        .eq("property_key", query.propertyKey)
        .order("phenomenon_time", { ascending: false })
        .limit(1);
      if (query.sourceId) request = request.eq("source_id", query.sourceId);
      const { data, error } = await request;
      return result(toObservations(data)[0] ?? null, error);
    },
    async findObservationHistory(query) {
      let request = client
        .from("observation")
        .select(OBSERVATION_COLUMNS)
        .in("feature_id", [...query.featureIds])
        .in("property_key", [...query.propertyKeys])
        .gte("phenomenon_time", query.from)
        .lte("phenomenon_time", query.to)
        .order("phenomenon_time", { ascending: true })
        .limit(query.limit);
      if (query.sourceId) request = request.eq("source_id", query.sourceId);
      const { data, error } = await request;
      return result(toObservations(data), error);
    },
    async findRecentAlerts(query) {
      let request = client
        .from("alert")
        .select(ALERT_COLUMNS)
        .in("feature_id", [...query.featureIds])
        .order("observed_at", { ascending: false })
        .limit(query.limit);
      if (query.sourceId) request = request.eq("observation.source_id", query.sourceId);
      const { data, error } = await request;
      return result(toAlerts(data), error);
    },
  };
}

/**
 * Removes BE-10 fixtures for the synthetic accounting periods a live run used.
 *
 * Only reservations, credit gaps and notification claims are removed. Usage rows
 * are append-only by design and are retained as an audit trail; synthetic
 * periods are chosen far in the future so real usage is never affected.
 */
export async function cleanupBudgetPeriods(
  client: SupabaseClient,
  periods: readonly string[],
): Promise<{ reservations: number; gaps: number; notifications: number }> {
  const [reservations, gaps, notifications] = await Promise.all([
    client.from("budget_reservation").delete({ count: "exact" }).in("accounting_period", [...periods]),
    client.from("copernicus_credit_gap").delete({ count: "exact" }).in("accounting_period", [...periods]),
    client.from("budget_notification").delete({ count: "exact" }).in("accounting_period", [...periods]),
  ]);
  if (reservations.error) throw new Error(`reservation cleanup failed: ${reservations.error.message}`);
  if (gaps.error) throw new Error(`gap cleanup failed: ${gaps.error.message}`);
  if (notifications.error) throw new Error(`notification cleanup failed: ${notifications.error.message}`);
  return {
    reservations: reservations.count ?? 0,
    gaps: gaps.count ?? 0,
    notifications: notifications.count ?? 0,
  };
}
