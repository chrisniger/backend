import { describe, expect, it } from "vitest";
import {
  ALERT_CONFLICT_TARGET,
  ALERT_RULE_CONFLICT_TARGET,
  AlertPersistenceError,
  SupabaseAlertSink,
  alertInsertFrom,
  alertRuleInsertFrom,
} from "../../supabase/functions/baseline-alerts/alert-persistence";
import type { AlertCandidate } from "../../supabase/functions/baseline-alerts/domain";
import { fixtureRule } from "./be5-fixtures";
import { FakeAlertStore } from "./be5-alert-store-fixture";

/** FIXTURE alert candidate, shaped exactly as the rule engine produces one. */
const candidate: AlertCandidate = {
  dedupKey: "observation-9::turbidity-v1-high",
  observationId: "observation-9",
  ruleId: "turbidity-v1-high",
  indicator: "turbidity",
  featureId: "feature-whole-area-1",
  severity: "high",
  currentValue: 25,
  baselineValue: 14,
  deviationScore: 3.889,
  observedAt: "2026-09-14T00:00:00.000Z",
  message: "Turbidity deviation score 3.89 is at or above the configured threshold 3",
};

describe("BE-5 alert persistence contract", () => {
  it("uses the V1 duplicate-alert identity as the conflict target", () => {
    // Matches `alert_observation_rule_key` in the proposed migration.
    expect(ALERT_CONFLICT_TARGET).toBe("observation_id,rule_id");
    // Alert rules are keyed by the configured rule id.
    expect(ALERT_RULE_CONFLICT_TARGET).toBe("id");
  });

  it("maps a candidate onto exactly the proposed alert columns", () => {
    expect(alertInsertFrom(candidate)).toEqual({
      observation_id: "observation-9",
      rule_id: "turbidity-v1-high",
      feature_id: "feature-whole-area-1",
      indicator: "turbidity",
      severity: "high",
      current_value: 25,
      baseline_value: 14,
      deviation_score: 3.889,
      observed_at: "2026-09-14T00:00:00.000Z",
      message: "Turbidity deviation score 3.89 is at or above the configured threshold 3",
    });
  });

  it("maps a configured rule onto exactly the proposed alert_rule columns", () => {
    const rule = fixtureRule({
      indicator: "turbidity",
      ruleId: "turbidity-v1-moderate",
      threshold: 2,
      severity: "moderate",
    });

    expect(alertRuleInsertFrom(rule)).toEqual({
      id: "turbidity-v1-moderate",
      indicator: "turbidity",
      operator: "deviation_above",
      threshold: 2,
      severity: "moderate",
      enabled: true,
      description: null,
    });
  });
});

describe("BE-5 Supabase AlertSink adapter", () => {
  it("inserts one alert row on a first breach", async () => {
    const store = new FakeAlertStore();
    const sink = new SupabaseAlertSink(store);

    const result = await sink.emit(candidate);

    expect(result).toEqual({ created: true });
    expect(store.alertBatches).toHaveLength(1);
    expect(store.alertRowCount).toBe(1);
    expect(store.alerts[0]).toMatchObject({
      observation_id: "observation-9",
      rule_id: "turbidity-v1-high",
      severity: "high",
      deviation_score: 3.889,
    });
  });

  it("reports a duplicate instead of creating a second alert row", async () => {
    const store = new FakeAlertStore();
    const sink = new SupabaseAlertSink(store);

    const first = await sink.emit(candidate);
    const second = await sink.emit(candidate);

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    // The database ignored the duplicate: one row, two attempts.
    expect(store.alertBatches).toHaveLength(2);
    expect(store.alertRowCount).toBe(1);
  });

  it("creates a separate alert for a different rule on the same observation", async () => {
    const store = new FakeAlertStore();
    const sink = new SupabaseAlertSink(store);

    await sink.emit(candidate);
    await sink.emit({
      ...candidate,
      ruleId: "turbidity-v1-moderate",
      dedupKey: "observation-9::turbidity-v1-moderate",
      severity: "moderate",
    });

    expect(store.alertRowCount).toBe(2);
  });

  it("throws a persistence error rather than reporting a silent success", async () => {
    const store = new FakeAlertStore();
    store.alertError = { message: "relation \"alert\" does not exist", code: "42P01" };
    const sink = new SupabaseAlertSink(store);

    await expect(sink.emit(candidate)).rejects.toThrow(AlertPersistenceError);
    await expect(sink.emit(candidate)).rejects.toThrow('relation "alert" does not exist');
  });

  it("syncs the configured rule catalogue before any alert is written", async () => {
    const store = new FakeAlertStore();
    const sink = new SupabaseAlertSink(store);

    const rules = [
      fixtureRule({ indicator: "turbidity", ruleId: "turbidity-v1-high", severity: "high" }),
      fixtureRule({ indicator: "water_extent", ruleId: "water_extent-v1-high", severity: "high" }),
    ];

    await expect(sink.syncRules(rules)).resolves.toBe(2);

    expect(store.ruleUpserts).toHaveLength(1);
    expect(store.ruleUpserts[0].map((row) => row.id)).toEqual([
      "turbidity-v1-high",
      "water_extent-v1-high",
    ]);
  });

  it("surfaces a rule-sync failure, because alert.rule_id is a foreign key", async () => {
    const store = new FakeAlertStore();
    store.ruleError = { message: "permission denied for table alert_rule", code: "42501" };
    const sink = new SupabaseAlertSink(store);

    await expect(
      sink.syncRules([fixtureRule({ indicator: "turbidity" })]),
    ).rejects.toThrow("alert_rule upsert failed");
  });

  it("does not query the database when there are no rules to sync", async () => {
    const store = new FakeAlertStore();

    await expect(new SupabaseAlertSink(store).syncRules([])).resolves.toBe(0);
    expect(store.ruleUpserts).toHaveLength(0);
  });
});
