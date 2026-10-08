/**
 * BE-10 budget notifications.
 *
 * Two distinct notifications are required:
 *
 * - `admin_threshold` at 70% usage, for platform administrators to plan the
 *   pilot; and
 * - `user_stale_data` at exhaustion, because affected indicators become stale.
 *
 * Delivery is behind {@link BudgetNotificationSink}. No external channel or
 * recipient mechanism is approved in this repository, so the shipped sink is
 * log-only and every payload is marked `delivery: "log_only"`. Implementing the
 * boundary and the dedup state is not the same as delivering; external delivery
 * is BLOCKED pending an approved channel.
 *
 * Deduplication is a database guarantee: the caller claims a notification
 * through `budget_notification.dedup_key`, and only the process that created the
 * row delivers it, so repeated runs cannot cause an alert storm.
 *
 * Runtime-neutral: the budget store and the sink are injected ports.
 */

import {
  ADMIN_USAGE_THRESHOLD_PERCENT,
  adminThresholdCrossed,
  adminThresholdDedupKey,
  usagePercent,
  userStaleDataDedupKey,
  utcAccountingPeriod,
  type NotificationClaim,
} from "./budget-domain.ts";
import type { BudgetStore } from "./budget-store.ts";

export type BudgetNotificationKind = "admin_threshold" | "user_stale_data";

/** A structured, redacted notification payload. It never contains a secret. */
export interface BudgetNotification {
  kind: BudgetNotificationKind;
  policyId: string;
  policyName: string;
  accountingPeriod: string;
  environment: string;
  regionKey: string;
  sourceKey: string;
  measurementUnit: string;
  limitValue: number;
  committedUnits: number;
  usagePercent: number;
  threshold: number;
  detectedAt: string;
  /** No external channel is approved; this stays `log_only` until one is. */
  delivery: "log_only";
}

export interface BudgetNotificationSink {
  deliver(notification: BudgetNotification): Promise<void>;
}

/**
 * Log-only sink.
 *
 * This is the shipped implementation while no channel is approved. It writes
 * the allowlisted payload to stderr, so the condition is observable without
 * inventing recipients.
 */
export class LoggingBudgetNotificationSink implements BudgetNotificationSink {
  async deliver(notification: BudgetNotification): Promise<void> {
    console.error("[BE-10] budget notification (log-only, no channel approved)", safeBudgetNotification(notification));
  }
}

/** Explicit field list that leaves the process; the payload is pre-redacted. */
export function safeBudgetNotification(notification: BudgetNotification): Record<string, unknown> {
  return {
    kind: notification.kind,
    policyId: notification.policyId,
    policyName: notification.policyName,
    accountingPeriod: notification.accountingPeriod,
    environment: notification.environment,
    regionKey: notification.regionKey,
    sourceKey: notification.sourceKey,
    measurementUnit: notification.measurementUnit,
    limitValue: notification.limitValue,
    committedUnits: notification.committedUnits,
    usagePercent: notification.usagePercent,
    threshold: notification.threshold,
    detectedAt: notification.detectedAt,
    delivery: notification.delivery,
  };
}

export interface BudgetNotificationContext {
  now: Date;
  environment: string;
  regionKey: string;
  sourceKey: string;
}

export interface BudgetNotificationOutcome {
  policyId: string | null;
  accountingPeriod: string | null;
  committedUnits: number;
  usagePercent: number;
  adminNotificationClaimed: boolean;
  staleDataNotificationClaimed: boolean;
  delivered: BudgetNotificationKind[];
}

/**
 * Delivers a notification without letting a sink failure change the run.
 *
 * The claim row already exists, so a delivery failure is recorded but not
 * retried here; the dedup state and the failure remain for investigation.
 */
async function deliverSafely(
  sink: BudgetNotificationSink,
  notification: BudgetNotification,
): Promise<void> {
  try {
    await sink.deliver(notification);
  } catch {
    console.error("[BE-10] budget notification could not be delivered", {
      kind: notification.kind,
    });
  }
}

/**
 * Evaluates the admin 70% threshold and the exhaustion notification for the
 * current UTC period, claiming each at most once.
 *
 * Uses the committed reservation counter, not the usage history, so the
 * percentage is the same number the allowance enforces.
 */
export async function evaluateBudgetNotifications(
  store: BudgetStore,
  sink: BudgetNotificationSink,
  context: BudgetNotificationContext,
): Promise<BudgetNotificationOutcome> {
  const policy = await store.resolveActivePolicy({ now: context.now });
  if (!policy) {
    return {
      policyId: null,
      accountingPeriod: null,
      committedUnits: 0,
      usagePercent: 0,
      adminNotificationClaimed: false,
      staleDataNotificationClaimed: false,
      delivered: [],
    };
  }

  const accountingPeriod = utcAccountingPeriod(context.now);
  const committedUnits = await store.committedUnits(policy.id, accountingPeriod);
  const percent = usagePercent(committedUnits, policy.limitValue);
  const delivered: BudgetNotificationKind[] = [];

  const build = (kind: BudgetNotificationKind, threshold: number): BudgetNotification => ({
    kind,
    policyId: policy.id,
    policyName: policy.name,
    accountingPeriod,
    environment: context.environment,
    regionKey: context.regionKey,
    sourceKey: context.sourceKey,
    measurementUnit: policy.measurementUnit,
    limitValue: policy.limitValue,
    committedUnits,
    usagePercent: percent,
    threshold,
    detectedAt: context.now.toISOString(),
    delivery: "log_only",
  });

  let adminNotificationClaimed = false;
  if (adminThresholdCrossed(committedUnits, policy.limitValue)) {
    const notification = build("admin_threshold", ADMIN_USAGE_THRESHOLD_PERCENT);
    const claim: NotificationClaim = {
      dedupKey: adminThresholdDedupKey(policy.id, accountingPeriod),
      policyId: policy.id,
      accountingPeriod,
      kind: "admin_threshold",
      threshold: ADMIN_USAGE_THRESHOLD_PERCENT,
      payload: safeBudgetNotification(notification),
    };
    adminNotificationClaimed = await store.claimNotification(claim);
    if (adminNotificationClaimed) {
      await deliverSafely(sink, notification);
      delivered.push("admin_threshold");
    }
  }

  let staleDataNotificationClaimed = false;
  if (committedUnits >= policy.limitValue) {
    const notification = build("user_stale_data", 100);
    const claim: NotificationClaim = {
      dedupKey: userStaleDataDedupKey(policy.id, accountingPeriod),
      policyId: policy.id,
      accountingPeriod,
      kind: "user_stale_data",
      threshold: 100,
      payload: safeBudgetNotification(notification),
    };
    staleDataNotificationClaimed = await store.claimNotification(claim);
    if (staleDataNotificationClaimed) {
      await deliverSafely(sink, notification);
      delivered.push("user_stale_data");
    }
  }

  return {
    policyId: policy.id,
    accountingPeriod,
    committedUnits,
    usagePercent: percent,
    adminNotificationClaimed,
    staleDataNotificationClaimed,
    delivered,
  };
}
