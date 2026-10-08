/**
 * Fake of the BE-10 budget store port.
 *
 * It mirrors the proposed migration's semantics so the accounting flow can be
 * tested without a live database:
 *
 * - the period counter is `sum(reserved_units)` over reservations whose state is
 *   `reserved` or `consumed`, and a `released` reservation is excluded;
 * - `reserve` is serialized per policy, the way `reserve_budget` takes a row lock
 *   on the active policy, so concurrent callers cannot jointly exceed the ceiling;
 * - usage rows are append-only and keyed by `request_id`;
 * - credit gaps and notification claims are deduplicated on their unique keys.
 *
 * This is a fixture: it proves the contract the guard relies on. The real
 * concurrency guarantee lives in the SQL function and is validated against the
 * dev/test database in the live phase.
 */

import type {
  BudgetPolicy,
  BudgetReservation,
  BudgetReservationOutcome,
  BudgetUsageRecord,
  CreditGapRecord,
  NotificationClaim,
} from "../../supabase/functions/copernicus-data/budget-domain";
import { utcAccountingPeriod, utcPeriodResetsAt } from "../../supabase/functions/copernicus-data/budget-domain";
import type {
  ActivePolicyQuery,
  BudgetStore,
  CreditGapQuery,
  ReserveBudgetRequest,
  UsageTotals,
} from "../../supabase/functions/copernicus-data/budget-store";

interface StoredReservation {
  id: string;
  requestId: string;
  policyId: string;
  accountingPeriod: string;
  reservedUnits: number;
  state: "reserved" | "consumed" | "released";
}

/** A conservative fixture policy, independent of any real pilot value. */
export function fakePolicy(limitValue: number, overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    id: "policy-1",
    name: "dev-test-placeholder",
    measurementUnit: "request_count",
    period: "utc_day",
    limitValue,
    active: true,
    effectiveFrom: "2026-01-01T00:00:00.000Z",
    notes: null,
    ...overrides,
  };
}

export class FakeBudgetStore implements BudgetStore {
  policies: BudgetPolicy[] = [];
  readonly reservations: StoredReservation[] = [];
  readonly usage: BudgetUsageRecord[] = [];
  readonly gaps = new Map<string, CreditGapRecord>();
  readonly claimedKeys = new Set<string>();
  readonly deliveredKeys: string[] = [];

  /** Serializes reserve calls, standing in for the SQL row lock. */
  private queue: Promise<unknown> = Promise.resolve();
  private nextId = 0;

  constructor(policies: readonly BudgetPolicy[] = []) {
    this.policies = [...policies];
  }

  setPolicyLimit(limitValue: number): void {
    this.policies = this.policies.map((policy) => ({ ...policy, limitValue }));
  }

  private withLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private counter(policyId: string, accountingPeriod: string): number {
    return this.reservations
      .filter(
        (reservation) =>
          reservation.policyId === policyId &&
          reservation.accountingPeriod === accountingPeriod &&
          (reservation.state === "reserved" || reservation.state === "consumed"),
      )
      .reduce((total, reservation) => total + reservation.reservedUnits, 0);
  }

  async resolveActivePolicy(query: ActivePolicyQuery): Promise<BudgetPolicy | null> {
    if (query.policyId) {
      return this.policies.find((policy) => policy.id === query.policyId) ?? null;
    }
    const eligible = this.policies
      .filter((policy) => policy.active && Date.parse(policy.effectiveFrom) <= query.now.getTime())
      .sort((a, b) => Date.parse(b.effectiveFrom) - Date.parse(a.effectiveFrom));
    return eligible[0] ?? null;
  }

  async reserve(request: ReserveBudgetRequest): Promise<BudgetReservationOutcome> {
    const policy = await this.resolveActivePolicy({ now: request.now, policyId: request.policyId });
    if (!policy) {
      return {
        granted: false,
        reason: "not_configured",
        snapshot: {
          policyId: null,
          measurementUnit: null,
          limitValue: null,
          usedUnits: null,
          accountingPeriod: null,
          resetsAt: null,
        },
      };
    }

    return this.withLock(async () => {
      const accountingPeriod = utcAccountingPeriod(request.now);
      const resetsAt = utcPeriodResetsAt(request.now);

      const existing = this.reservations.find((reservation) => reservation.requestId === request.requestId);
      const used = this.counter(policy.id, accountingPeriod);

      if (existing) {
        return {
          granted: true,
          reservation: this.toReservation(existing, policy, used, resetsAt),
        };
      }

      if (used + request.units > policy.limitValue) {
        return {
          granted: false,
          reason: "exhausted",
          snapshot: {
            policyId: policy.id,
            measurementUnit: policy.measurementUnit,
            limitValue: policy.limitValue,
            usedUnits: used,
            accountingPeriod,
            resetsAt,
          },
        };
      }

      this.nextId += 1;
      const stored: StoredReservation = {
        id: `reservation-${this.nextId}`,
        requestId: request.requestId,
        policyId: policy.id,
        accountingPeriod,
        reservedUnits: request.units,
        state: "reserved",
      };
      this.reservations.push(stored);

      return {
        granted: true,
        reservation: this.toReservation(stored, policy, used + request.units, resetsAt),
      };
    });
  }

  private toReservation(
    stored: StoredReservation,
    policy: BudgetPolicy,
    usedUnits: number,
    resetsAt: string,
  ): BudgetReservation {
    return {
      reservationId: stored.id,
      policyId: stored.policyId,
      accountingPeriod: stored.accountingPeriod,
      reservedUnits: stored.reservedUnits,
      limitValue: policy.limitValue,
      usedUnits,
      remainingUnits: Math.max(policy.limitValue - usedUnits, 0),
      resetsAt,
    };
  }

  async reconcile(requestId: string, disposition: "consume" | "release"): Promise<void> {
    const reservation = this.reservations.find((entry) => entry.requestId === requestId);
    if (!reservation || reservation.state !== "reserved") return;
    reservation.state = disposition === "consume" ? "consumed" : "released";
  }

  async recordUsage(record: BudgetUsageRecord): Promise<void> {
    if (this.usage.some((entry) => entry.requestId === record.requestId)) return;
    this.usage.push(record);
  }

  async sumUsage(policyId: string, accountingPeriod: string): Promise<UsageTotals> {
    const rows = this.usage.filter(
      (record) => record.policyId === policyId && record.accountingPeriod === accountingPeriod,
    );
    const reservedUnits = rows.reduce((total, record) => total + record.reservedUnits, 0);
    const consumedUnits = rows.reduce((total, record) => total + record.consumedUnits, 0);
    return { reservedUnits, consumedUnits };
  }

  async committedUnits(policyId: string, accountingPeriod: string): Promise<number> {
    return this.counter(policyId, accountingPeriod);
  }

  async upsertCreditGap(gap: CreditGapRecord): Promise<void> {
    const key = `${gap.policyId}|${gap.accountingPeriod}|${gap.regionKey}|${gap.sourceKey}|${gap.indicator}`;
    this.gaps.set(key, gap);
  }

  async findCreditGaps(query: CreditGapQuery): Promise<CreditGapRecord[]> {
    return [...this.gaps.values()].filter(
      (gap) => gap.policyId === query.policyId && gap.accountingPeriod === query.accountingPeriod,
    );
  }

  async claimNotification(claim: NotificationClaim): Promise<boolean> {
    if (this.claimedKeys.has(claim.dedupKey)) return false;
    this.claimedKeys.add(claim.dedupKey);
    return true;
  }
}
