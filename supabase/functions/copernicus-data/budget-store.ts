/**
 * BE-10 budget store port.
 *
 * The guard and the persistence adapters depend on this narrow interface rather
 * than on Supabase, so the accounting flow can be exercised against a fake and
 * the atomic reservation has exactly one production implementation
 * (`supabase-budget-store.ts`).
 *
 * The critical method is {@link BudgetStore.reserve}: the production adapter
 * delegates it to the `reserve_budget` SQL function, which locks the active
 * policy row before it reads the counter and inserts. That is what makes the
 * ceiling safe under overlapping manual (BE-4) and scheduled (DO-3) runs.
 *
 * Failures throw {@link BudgetStoreError}; a denied reservation is a normal
 * result value, not an error.
 */

import type {
  BudgetPolicy,
  BudgetReservationOutcome,
  BudgetUsageRecord,
  CreditGapRecord,
  NotificationClaim,
} from "./budget-domain.ts";

/** Raised when a budget persistence read or write fails. */
export class BudgetStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetStoreError";
  }
}

export interface ActivePolicyQuery {
  now: Date;
  /** Explicit policy id; resolves the newest active policy when omitted. */
  policyId?: string;
}

export interface ReserveBudgetRequest {
  requestId: string;
  units: number;
  now: Date;
  policyId?: string;
}

/**
 * Reported usage for one policy and period.
 *
 * These are audit totals from the append-only history. The live allowance
 * counter is {@link BudgetStore.committedUnits}, because a usage row alone does
 * not say whether its reservation was later released.
 */
export interface UsageTotals {
  /** Sum of units reserved across attempts. */
  reservedUnits: number;
  /** Sum of units actually consumed (billable successes). */
  consumedUnits: number;
}

export interface CreditGapQuery {
  policyId: string;
  accountingPeriod: string;
}

export interface BudgetStore {
  /** Resolve the active policy, or `null` when none exists (fail closed). */
  resolveActivePolicy(query: ActivePolicyQuery): Promise<BudgetPolicy | null>;

  /**
   * Atomically reserve capacity for one chargeable request.
   *
   * Must not exceed the policy ceiling even when called concurrently.
   */
  reserve(request: ReserveBudgetRequest): Promise<BudgetReservationOutcome>;

  /** Settle a reservation as `consumed` or `released`. Idempotent on replay. */
  reconcile(requestId: string, disposition: "consume" | "release"): Promise<void>;

  /** Append one attempt to the usage history. */
  recordUsage(record: BudgetUsageRecord): Promise<void>;

  /** Sum recorded usage for a policy and accounting period (reporting). */
  sumUsage(policyId: string, accountingPeriod: string): Promise<UsageTotals>;

  /**
   * Capacity no longer available this period, i.e. the sum of reservation units
   * whose state is `reserved` or `consumed`. This is the counter the allowance
   * and the admin threshold use; released reservations do not count.
   */
  committedUnits(policyId: string, accountingPeriod: string): Promise<number>;

  /** Record a credit_exhausted gap, idempotent per indicator and period. */
  upsertCreditGap(gap: CreditGapRecord): Promise<void>;

  /** Read recorded credit_exhausted gaps for a policy and period. */
  findCreditGaps(query: CreditGapQuery): Promise<CreditGapRecord[]>;

  /**
   * Claim the right to deliver one notification.
   *
   * Returns `true` only for the caller that created the dedup row, so a repeated
   * run cannot deliver the same threshold notification twice.
   */
  claimNotification(claim: NotificationClaim): Promise<boolean>;
}
