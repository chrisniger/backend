/**
 * BE-10 budget notification tests.
 *
 * The 70% admin threshold and the exhaustion notice must be separate, delivered
 * at most once per accounting period, and never delivered without a claim.
 * Delivery here is log-only because no channel is approved.
 */

import { describe, expect, it } from "vitest";

import {
  evaluateBudgetNotifications,
  type BudgetNotification,
  type BudgetNotificationSink,
} from "../../supabase/functions/copernicus-data/budget-notifications";
import { FakeBudgetStore, fakePolicy } from "./be10-budget-store-fixture";

const NOW = new Date("2026-10-08T12:00:00.000Z");
const CONTEXT = {
  now: NOW,
  environment: "test",
  regionKey: "vembanad",
  sourceKey: "sentinel-2-l2a",
};

class CollectingSink implements BudgetNotificationSink {
  readonly delivered: BudgetNotification[] = [];
  async deliver(notification: BudgetNotification): Promise<void> {
    this.delivered.push(notification);
  }
}

async function committed(store: FakeBudgetStore, units: number): Promise<void> {
  await store.reserve({ requestId: `fill-${units}`, units, now: NOW });
}

describe("BE-10 budget notifications", () => {
  it("does not notify below the 70% threshold", async () => {
    const store = new FakeBudgetStore([fakePolicy(100)]);
    const sink = new CollectingSink();
    await committed(store, 69);

    const outcome = await evaluateBudgetNotifications(store, sink, CONTEXT);

    expect(outcome.adminNotificationClaimed).toBe(false);
    expect(outcome.staleDataNotificationClaimed).toBe(false);
    expect(sink.delivered).toHaveLength(0);
    expect(outcome.usagePercent).toBe(69);
  });

  it("notifies administrators at exactly 70% and only once per period", async () => {
    const store = new FakeBudgetStore([fakePolicy(100)]);
    const sink = new CollectingSink();
    await committed(store, 70);

    const first = await evaluateBudgetNotifications(store, sink, CONTEXT);
    expect(first.adminNotificationClaimed).toBe(true);
    expect(first.staleDataNotificationClaimed).toBe(false);
    expect(sink.delivered.map((notification) => notification.kind)).toEqual(["admin_threshold"]);
    expect(sink.delivered[0]?.delivery).toBe("log_only");
    expect(sink.delivered[0]?.usagePercent).toBe(70);

    const second = await evaluateBudgetNotifications(store, sink, CONTEXT);
    expect(second.adminNotificationClaimed).toBe(false);
    expect(sink.delivered).toHaveLength(1);
  });

  it("notifies users that data is stale at exhaustion", async () => {
    const store = new FakeBudgetStore([fakePolicy(100)]);
    const sink = new CollectingSink();
    await committed(store, 100);

    const outcome = await evaluateBudgetNotifications(store, sink, CONTEXT);

    expect(outcome.adminNotificationClaimed).toBe(true);
    expect(outcome.staleDataNotificationClaimed).toBe(true);
    expect(sink.delivered.map((notification) => notification.kind).sort()).toEqual([
      "admin_threshold",
      "user_stale_data",
    ]);
  });

  it("separates the admin and stale-data dedup keys across a crossing", async () => {
    const store = new FakeBudgetStore([fakePolicy(100)]);
    const sink = new CollectingSink();
    await committed(store, 70);
    await evaluateBudgetNotifications(store, sink, CONTEXT);

    await committed(store, 30);
    const outcome = await evaluateBudgetNotifications(store, sink, CONTEXT);

    // Admin was claimed at 70% and is not re-delivered at 100%.
    expect(outcome.adminNotificationClaimed).toBe(false);
    expect(outcome.staleDataNotificationClaimed).toBe(true);
    expect(sink.delivered.map((notification) => notification.kind)).toEqual([
      "admin_threshold",
      "user_stale_data",
    ]);
  });

  it("does nothing when no policy is configured", async () => {
    const store = new FakeBudgetStore([]);
    const sink = new CollectingSink();

    const outcome = await evaluateBudgetNotifications(store, sink, CONTEXT);

    expect(outcome.policyId).toBeNull();
    expect(sink.delivered).toHaveLength(0);
  });

  it("treats a per-period reset as a new notification window", async () => {
    const store = new FakeBudgetStore([fakePolicy(1)]);
    const sink = new CollectingSink();
    await committed(store, 1);
    await evaluateBudgetNotifications(store, sink, CONTEXT);

    const nextDay = { ...CONTEXT, now: new Date("2026-10-09T12:00:00.000Z") };
    await store.reserve({ requestId: "next-day", units: 1, now: nextDay.now });
    const outcome = await evaluateBudgetNotifications(store, sink, nextDay);

    // A new UTC day is a new accounting period, so both notices fire again.
    expect(outcome.adminNotificationClaimed).toBe(true);
    expect(outcome.staleDataNotificationClaimed).toBe(true);
    expect(outcome.accountingPeriod).toBe("2026-10-09");
    expect(sink.delivered).toHaveLength(4);
  });

  it("does not fail the run when delivery itself fails", async () => {
    const store = new FakeBudgetStore([fakePolicy(1)]);
    const failingSink: BudgetNotificationSink = {
      async deliver() {
        throw new Error("channel unavailable");
      },
    };
    await committed(store, 1);

    const outcome = await evaluateBudgetNotifications(store, failingSink, CONTEXT);

    // The claim is recorded even though delivery failed, so it is not retried
    // on every later run.
    expect(outcome.adminNotificationClaimed).toBe(true);
    expect(outcome.staleDataNotificationClaimed).toBe(true);
  });
});
