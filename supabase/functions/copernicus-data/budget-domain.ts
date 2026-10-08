/**
 * BE-10 credit budget domain types and pure accounting helpers.
 *
 * This module is deliberately runtime-neutral: no Deno, no Supabase, no
 * database imports. It names the budget concepts, computes the UTC accounting
 * period, classifies an attempt outcome, and derives notification dedup keys.
 * The guard (Phase 3) and the persistence adapters are built on top of it, so
 * the accounting rules live in one tested place instead of being re-derived at
 * each call site.
 *
 * Measurement unit: the CDSE Statistical API does not return a per-call cost,
 * so `request_count` is the only supported unit today and is a provisional
 * guard, never an authoritative credit cost.
 */

import type { Phase1Indicator } from "./domain.ts";

export const BUDGET_MEASUREMENT_UNITS = ["request_count"] as const;
export type BudgetMeasurementUnit = (typeof BUDGET_MEASUREMENT_UNITS)[number];

export const BUDGET_PERIODS = ["utc_day"] as const;
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];

/**
 * The active ceiling read from `public.budget_policy`.
 *
 * `id` is a database identifier, not a secret. `effectiveFrom` is an ISO-8601
 * UTC instant; the active policy is the newest active row whose instant has
 * passed.
 */
export interface BudgetPolicy {
  id: string;
  name: string;
  measurementUnit: BudgetMeasurementUnit;
  period: BudgetPeriod;
  limitValue: number;
  active: boolean;
  effectiveFrom: string;
  notes: string | null;
}

/** Why a chargeable request was not allowed to proceed. */
export type BudgetDenialReason = "exhausted" | "not_configured";

/**
 * Period accounting reported with a denial, so the caller can record an honest
 * budget snapshot without a second read. Every field is null when no policy is
 * configured.
 */
export interface BudgetDenialSnapshot {
  policyId: string | null;
  measurementUnit: BudgetMeasurementUnit | null;
  limitValue: number | null;
  usedUnits: number | null;
  accountingPeriod: string | null;
  resetsAt: string | null;
}

/** A granted reservation and the resulting period accounting. */
export interface BudgetReservation {
  reservationId: string;
  policyId: string;
  /** UTC `YYYY-MM-DD` accounting period the reservation belongs to. */
  accountingPeriod: string;
  reservedUnits: number;
  limitValue: number;
  /** Committed counter after this reservation (reserved + consumed). */
  usedUnits: number;
  remainingUnits: number;
  /** Next UTC midnight, when the period resets. */
  resetsAt: string;
}

/**
 * Result of the atomic pre-call check.
 *
 * A denial is a normal operational outcome, not an error: `exhausted` means the
 * ceiling is reached, `not_configured` means no active policy exists and the
 * caller must fail closed.
 */
export type BudgetReservationOutcome =
  | { granted: true; reservation: BudgetReservation }
  | { granted: false; reason: BudgetDenialReason; snapshot: BudgetDenialSnapshot };

export const USAGE_OUTCOMES = [
  "success",
  "non_2xx",
  "not_attempted",
  "timeout",
  "transport_error",
  "uncertain",
] as const;
export type UsageOutcome = (typeof USAGE_OUTCOMES)[number];

/**
 * How a reservation is settled after the attempt.
 *
 * `consume` keeps capacity committed (a 2XX success). `release` returns it (a
 * definitive non-2XX rejection, which the provider documents as not billable,
 * or a pre-call failure that never issued a chargeable request). `retain`
 * leaves it reserved: a timeout or transport failure carries no response, so
 * the request may still have executed and be billable, and the PRD requires
 * that such an attempt is never silently erased.
 */
export type ReservationDisposition = "consume" | "release" | "retain";

/**
 * One Statistical API attempt, mirroring `public.copernicus_usage`.
 *
 * `requestId` is the correlation id used for the reservation replay check.
 * Sizes and costs are nullable because they are not always measurable and the
 * provider does not return a per-call cost.
 */
export interface BudgetUsageRecord {
  requestId: string;
  occurredAt: string;
  accountingPeriod: string;
  policyId: string | null;
  reservationId: string | null;
  regionKey: string;
  sourceKey: string;
  polygonRef: string | null;
  geometrySnapshot: unknown;
  outcome: UsageOutcome;
  httpStatus: number | null;
  requestBytes: number | null;
  responseBytes: number | null;
  providerReportedCost: number | null;
  costUnit: string | null;
  costProvenance: string | null;
  reservedUnits: number;
  consumedUnits: number;
  failureClass: string | null;
  runReference: string | null;
}

/** One credit_exhausted gap for an affected indicator, mirroring the gap table. */
export interface CreditGapRecord {
  policyId: string;
  accountingPeriod: string;
  regionKey: string;
  sourceKey: string;
  indicator: Phase1Indicator;
  lastSuccessfulObservedAt: string | null;
  budgetSnapshot: Record<string, unknown>;
  detectedAt: string;
}

export const NOTIFICATION_KINDS = ["admin_threshold", "user_stale_data"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/** The PRD threshold at which platform administrators are notified. */
export const ADMIN_USAGE_THRESHOLD_PERCENT = 70;

/** Dedup state is unique on this key, so it is stable per period and threshold. */
export interface NotificationClaim {
  dedupKey: string;
  policyId: string;
  accountingPeriod: string;
  kind: NotificationKind;
  threshold: number;
  payload: Record<string, unknown>;
}

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

/** UTC `YYYY-MM-DD` accounting period of an instant. */
export function utcAccountingPeriod(instant: Date): string {
  return instant.toISOString().slice(0, 10);
}

/**
 * Next UTC midnight after an instant.
 *
 * This is the reset boundary the caller reports; it is always strictly after
 * the instant, so a reservation made late on a day still resets the next day.
 */
export function utcPeriodResetsAt(instant: Date): string {
  const midnight = Date.UTC(
    instant.getUTCFullYear(),
    instant.getUTCMonth(),
    instant.getUTCDate(),
  );
  return new Date(midnight + MILLISECONDS_PER_DAY).toISOString();
}

/** Capacity committed by an outcome, given the units that were reserved. */
export function reservationDisposition(outcome: UsageOutcome): ReservationDisposition {
  switch (outcome) {
    case "success":
      return "consume";
    case "non_2xx":
      return "release";
    // No chargeable request was issued (for example a token/configuration
    // failure before the Statistics call), so the reservation is returned.
    case "not_attempted":
      return "release";
    // timeout, transport_error, uncertain: no usable response was received, so
    // the attempt may be billable and the reservation is retained.
    default:
      return "retain";
  }
}

/** Units consumed by an attempt; only a success consumes its reservation. */
export function consumedUnitsFor(outcome: UsageOutcome, reservedUnits: number): number {
  return outcome === "success" ? reservedUnits : 0;
}

/** Usage as a percentage of the ceiling; `0` when the ceiling is not usable. */
export function usagePercent(usedUnits: number, limitValue: number): number {
  if (!Number.isFinite(limitValue) || limitValue <= 0) return 0;
  return (usedUnits / limitValue) * 100;
}

function rpcNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function rpcStringOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/**
 * Maps one `reserve_budget` RPC row into the domain reservation outcome.
 *
 * Kept here, not in the Supabase adapter, so the mapping is runtime-neutral and
 * unit-testable in Node (the adapter imports Deno's `npm:` specifier). The RPC
 * returns the period counter (`used_units`) and the ceiling, but not the units
 * held by this request, so the reserved amount is the amount that was requested
 * — the value the SQL function inserts. Reading a non-existent `reserved_units`
 * column here silently recorded zero accounting units.
 */
export function reservationOutcomeFromRpc(
  row: Record<string, unknown>,
  requestedUnits: number,
): BudgetReservationOutcome {
  if (row.granted !== true) {
    const reason: BudgetDenialReason = row.denial_reason === "not_configured" ? "not_configured" : "exhausted";
    return {
      granted: false,
      reason,
      snapshot: {
        policyId: rpcStringOrNull(row.policy_id),
        measurementUnit: row.limit_value === null || row.limit_value === undefined ? null : "request_count",
        limitValue: rpcNumberOrNull(row.limit_value),
        usedUnits: rpcNumberOrNull(row.used_units),
        accountingPeriod: rpcStringOrNull(row.accounting_period),
        resetsAt: rpcStringOrNull(row.resets_at),
      },
    };
  }

  return {
    granted: true,
    reservation: {
      reservationId: String(row.reservation_id),
      policyId: String(row.policy_id),
      accountingPeriod: String(row.accounting_period),
      reservedUnits: requestedUnits,
      limitValue: rpcNumberOrNull(row.limit_value) ?? 0,
      usedUnits: rpcNumberOrNull(row.used_units) ?? 0,
      remainingUnits: rpcNumberOrNull(row.remaining_units) ?? 0,
      resetsAt: String(row.resets_at),
    },
  };
}

/**
 * Whether the admin threshold has been reached.
 *
 * The comparison is inclusive: exactly 70% counts as crossing, so the boundary
 * cannot be missed between runs.
 */
export function adminThresholdCrossed(
  usedUnits: number,
  limitValue: number,
  thresholdPercent: number = ADMIN_USAGE_THRESHOLD_PERCENT,
): boolean {
  return usagePercent(usedUnits, limitValue) >= thresholdPercent;
}

/** Stable dedup key for the admin threshold notification of one period. */
export function adminThresholdDedupKey(
  policyId: string,
  accountingPeriod: string,
  thresholdPercent: number = ADMIN_USAGE_THRESHOLD_PERCENT,
): string {
  return `${policyId}|${accountingPeriod}|admin_threshold|${thresholdPercent}`;
}

/** Stable dedup key for the user-facing stale-data notification of one period. */
export function userStaleDataDedupKey(policyId: string, accountingPeriod: string): string {
  return `${policyId}|${accountingPeriod}|user_stale_data|100`;
}

/**
 * Validates a usage record before it is persisted.
 *
 * Throws on a malformed required field or a negative size/cost, so a bad
 * measurement is reported instead of stored as plausible-looking usage.
 */
export function assertValidUsageRecord(record: BudgetUsageRecord): void {
  if (!record.requestId || record.requestId.trim().length === 0) {
    throw new Error("usage record requires a requestId");
  }
  if (!record.regionKey || !record.sourceKey) {
    throw new Error("usage record requires regionKey and sourceKey");
  }
  if (!(USAGE_OUTCOMES as readonly string[]).includes(record.outcome)) {
    throw new Error(`usage record outcome '${record.outcome}' is not supported`);
  }
  if (record.reservedUnits < 0 || record.consumedUnits < 0) {
    throw new Error("usage record units must not be negative");
  }
  for (const [label, value] of [
    ["requestBytes", record.requestBytes],
    ["responseBytes", record.responseBytes],
    ["providerReportedCost", record.providerReportedCost],
  ] as const) {
    if (value !== null && (!Number.isFinite(value) || value < 0)) {
      throw new Error(`usage record ${label} must be a non-negative number or null`);
    }
  }
  if (
    record.httpStatus !== null &&
    (!Number.isInteger(record.httpStatus) || record.httpStatus < 100 || record.httpStatus > 599)
  ) {
    throw new Error("usage record httpStatus must be an HTTP status code or null");
  }
}
