import { describe, expect, it } from "vitest";
import { alertDedupKey, evaluateRules } from "../../supabase/functions/baseline-alerts/rules";
import { v1BandRules } from "../../supabase/functions/baseline-alerts/config";
import type {
  DeviationValue,
  IndicatorDirection,
} from "../../supabase/functions/baseline-alerts/domain";
import { FIXTURE_FEATURE_ID, fixtureCurrent, fixtureRule } from "./be5-fixtures";

/** FIXTURE directional deviation, defaulting to the shared fixture direction. */
function deviation(deviationScore: number, direction: IndicatorDirection = 1): DeviationValue {
  return {
    deviationScore,
    zScore: deviationScore * direction,
    direction,
    baselineValue: 14,
    standardDeviation: Math.sqrt(10),
  };
}

describe("BE-5 alert rule evaluation", () => {
  it("produces one candidate when the deviation breaches the threshold", () => {
    const observation = fixtureCurrent("turbidity", 20);
    const outcome = evaluateRules(observation, deviation(2.5), [
      fixtureRule({ indicator: "turbidity", threshold: 2 }),
    ]);

    expect(outcome.candidates).toHaveLength(1);
    expect(outcome.skipped).toHaveLength(0);

    const [candidate] = outcome.candidates;
    expect(candidate.indicator).toBe("turbidity");
    expect(candidate.featureId).toBe(FIXTURE_FEATURE_ID);
    expect(candidate.severity).toBe("moderate");
    expect(candidate.currentValue).toBe(20);
    expect(candidate.baselineValue).toBe(14);
    expect(candidate.deviationScore).toBe(2.5);
    expect(candidate.dedupKey).toBe(alertDedupKey(observation.observationId, "rule-turbidity"));
  });

  it("produces no candidate when the deviation is within the threshold", () => {
    const outcome = evaluateRules(fixtureCurrent("turbidity", 15), deviation(0.4), [
      fixtureRule({ indicator: "turbidity", threshold: 2 }),
    ]);

    expect(outcome.candidates).toHaveLength(0);
  });

  it("fires at exactly the threshold, matching the inclusive V1 band table", () => {
    const outcome = evaluateRules(fixtureCurrent("turbidity", 20), deviation(2), [
      fixtureRule({ indicator: "turbidity", threshold: 2 }),
    ]);

    // V1 §7: Moderate covers scores >= 2.0, so the boundary itself alerts.
    expect(outcome.candidates).toHaveLength(1);
  });

  it("honours the below operator", () => {
    const outcome = evaluateRules(fixtureCurrent("chlorophyll", 5), deviation(0.4), [
      fixtureRule({ indicator: "chlorophyll", operator: "deviation_below", threshold: 1 }),
    ]);

    expect(outcome.candidates).toHaveLength(1);
    expect(outcome.candidates[0].message).toContain("at or below");
  });

  it("honours the absolute operator for a negative deviation", () => {
    const outcome = evaluateRules(fixtureCurrent("water_extent", 0.1), deviation(-2.5), [
      fixtureRule({
        indicator: "water_extent",
        operator: "absolute_deviation_above",
        threshold: 2,
      }),
    ]);

    expect(outcome.candidates).toHaveLength(1);
    // The stored score keeps its sign; only the comparison ignored direction.
    expect(outcome.candidates[0].deviationScore).toBe(-2.5);
  });

  it("does not trigger an absolute rule on a negative deviation inside the threshold", () => {
    const outcome = evaluateRules(fixtureCurrent("water_extent", 0.1), deviation(-0.4), [
      fixtureRule({
        indicator: "water_extent",
        operator: "absolute_deviation_above",
        threshold: 2,
      }),
    ]);

    expect(outcome.candidates).toHaveLength(0);
  });

  it("skips a disabled rule with an explicit reason", () => {
    const outcome = evaluateRules(fixtureCurrent("turbidity", 20), deviation(2.5), [
      fixtureRule({ indicator: "turbidity", ruleId: "rule-off", enabled: false }),
    ]);

    expect(outcome.candidates).toHaveLength(0);
    expect(outcome.skipped).toEqual([
      { indicator: "turbidity", ruleId: "rule-off", reason: "rule_disabled" },
    ]);
  });

  it("skips a rule whose threshold is not a finite number", () => {
    const outcome = evaluateRules(fixtureCurrent("turbidity", 20), deviation(2.5), [
      fixtureRule({ indicator: "turbidity", ruleId: "rule-unset", threshold: Number.NaN }),
    ]);

    expect(outcome.candidates).toHaveLength(0);
    expect(outcome.skipped).toEqual([
      { indicator: "turbidity", ruleId: "rule-unset", reason: "configuration_incomplete" },
    ]);
  });

  it("raises no alert for a reading scored against a fallback baseline", () => {
    const rules = v1BandRules("turbidity", { moderate: 2, high: 3 });
    const observation = fixtureCurrent("turbidity", 25);

    // The score below is comfortably in the High band, so only the alerting
    // switch can be responsible for the empty result.
    const enabled = evaluateRules(observation, deviation(3.9), rules, { alertsEnabled: false });

    expect(enabled.candidates).toHaveLength(0);
    expect(enabled.skipped.map((entry) => [entry.ruleId, entry.reason])).toEqual([
      ["turbidity-v1-moderate", "fallback_alerts_disabled"],
      ["turbidity-v1-high", "fallback_alerts_disabled"],
    ]);

    // The same inputs still alert when alerting is enabled.
    expect(evaluateRules(observation, deviation(3.9), rules, { alertsEnabled: true }).candidates)
      .toHaveLength(1);
  });

  it("ignores rules belonging to another indicator", () => {
    const outcome = evaluateRules(fixtureCurrent("turbidity", 20), deviation(2.5), [
      fixtureRule({ indicator: "chlorophyll" }),
    ]);

    expect(outcome.candidates).toHaveLength(0);
    expect(outcome.skipped).toHaveLength(0);
  });

  it("emits at most one alert per indicator, highest severity winning", () => {
    const outcome = evaluateRules(fixtureCurrent("turbidity", 20), deviation(2.5), [
      fixtureRule({ indicator: "turbidity", ruleId: "rule-a", threshold: 2 }),
      fixtureRule({
        indicator: "turbidity",
        ruleId: "rule-b",
        threshold: 1.5,
        severity: "high",
      }),
      fixtureRule({ indicator: "turbidity", ruleId: "rule-c", threshold: 5 }),
    ]);

    expect(outcome.candidates.map((candidate) => candidate.ruleId)).toEqual(["rule-b"]);
    // The outranked rule stays visible rather than silently disappearing.
    expect(outcome.skipped).toEqual([
      { indicator: "turbidity", ruleId: "rule-a", reason: "outranked_by_higher_severity" },
    ]);
  });

  it("keeps a Moderate and a High band rule to a single banded outcome", () => {
    const rules = v1BandRules("turbidity", { moderate: 2, high: 3 });
    const observation = fixtureCurrent("turbidity", 20);

    expect(evaluateRules(observation, deviation(1.9), rules).candidates).toHaveLength(0);

    const moderate = evaluateRules(observation, deviation(2.5), rules).candidates;
    expect(moderate).toHaveLength(1);
    expect(moderate[0].severity).toBe("moderate");

    // V1 §7: >= 3.0 is High, not Moderate *and* High.
    const high = evaluateRules(observation, deviation(3), rules).candidates;
    expect(high).toHaveLength(1);
    expect(high[0].severity).toBe("high");

    expect(evaluateRules(observation, deviation(4.2), rules).candidates[0].severity).toBe("high");
  });

  it("labels the water indicator as water extent, never water level", () => {
    const outcome = evaluateRules(fixtureCurrent("water_extent", 0.1), deviation(2.5), [
      fixtureRule({ indicator: "water_extent" }),
    ]);

    expect(outcome.candidates[0].message).toContain("Water extent");
    expect(outcome.candidates[0].message.toLowerCase()).not.toContain("water level");
  });
});
