import { describe, expect, it } from "vitest";
import {
  BE5_ENV,
  InvalidBe5ConfigurationError,
  resolveV1ConfigFromEnv,
  type ReadEnv,
} from "../../supabase/functions/baseline-alerts/env-config";
import {
  resolveBaselineParameters,
  resolveThresholds,
} from "../../supabase/functions/baseline-alerts/config";
import { PHASE1_INDICATORS } from "../../supabase/functions/baseline-alerts/domain";

/** Builds an environment reader from a plain map, as Deno.env.get would behave. */
function env(values: Record<string, string>): ReadEnv {
  return (name) => values[name];
}

describe("BE-5 environment configuration", () => {
  it("falls back to the V1 defaults when nothing is set", () => {
    const config = resolveV1ConfigFromEnv(env({}));

    expect(resolveBaselineParameters(config.baseline)).toEqual({
      statistic: "mean",
      windowDays: 90,
      minimumSampleCount: 6,
      varianceBasis: "sample",
      normalRangeMultiplier: 2,
    });
    expect(resolveThresholds(config.thresholds)).toEqual({ moderate: 2, high: 3 });
  });

  it("treats blank variables as unset rather than as zero", () => {
    const config = resolveV1ConfigFromEnv(
      env({ [BE5_ENV.baselineWindowDays]: "", [BE5_ENV.minimumSamples]: "   " }),
    );

    const parameters = resolveBaselineParameters(config.baseline);
    expect(parameters?.windowDays).toBe(90);
    expect(parameters?.minimumSampleCount).toBe(6);
  });

  it("applies numeric overrides", () => {
    const config = resolveV1ConfigFromEnv(
      env({
        [BE5_ENV.baselineWindowDays]: "30",
        [BE5_ENV.minimumSamples]: "8",
        [BE5_ENV.normalRangeMultiplier]: "1.5",
        [BE5_ENV.moderateThreshold]: "1.5",
        [BE5_ENV.highThreshold]: "2.5",
      }),
    );

    expect(resolveBaselineParameters(config.baseline)).toEqual({
      statistic: "mean",
      windowDays: 30,
      minimumSampleCount: 8,
      varianceBasis: "sample",
      normalRangeMultiplier: 1.5,
    });
    expect(resolveThresholds(config.thresholds)).toEqual({ moderate: 1.5, high: 2.5 });
    // The band rules follow the configured thresholds.
    expect(config.indicators.turbidity.rules.map((rule) => rule.threshold)).toEqual([1.5, 2.5]);
  });

  it("resolves all three Phase 1 directions by default and allows an override", () => {
    const defaults = resolveV1ConfigFromEnv(env({}));
    for (const indicator of PHASE1_INDICATORS) {
      expect(defaults.indicators[indicator].direction).toEqual({ status: "configured", value: 1 });
    }

    const inverted = resolveV1ConfigFromEnv(
      env({ [BE5_ENV.indicatorDirection]: "water_extent=-1" }),
    );
    expect(inverted.indicators.water_extent.direction).toEqual({
      status: "configured",
      value: -1,
    });
    // The other indicators keep the V1 direction.
    expect(inverted.indicators.turbidity.direction).toEqual({ status: "configured", value: 1 });
  });

  it("switches off a named indicator", () => {
    const config = resolveV1ConfigFromEnv(env({ [BE5_ENV.indicatorsDisabled]: "water_extent" }));

    expect(config.indicators.water_extent.enabled).toBe(false);
    expect(config.indicators.turbidity.enabled).toBe(true);
  });

  it("switches off a named rule without removing it from the catalogue", () => {
    const config = resolveV1ConfigFromEnv(
      env({ [BE5_ENV.rulesDisabled]: "turbidity-v1-high,water_extent-v1-moderate" }),
    );

    const rules = config.indicators.turbidity.rules;
    expect(rules.map((rule) => [rule.ruleId, rule.enabled])).toEqual([
      ["turbidity-v1-moderate", true],
      ["turbidity-v1-high", false],
    ]);
    expect(config.indicators.water_extent.rules.map((rule) => rule.enabled)).toEqual([false, true]);
    expect(config.indicators.chlorophyll.rules.every((rule) => rule.enabled)).toBe(true);
  });
});

describe("BE-5 environment configuration — malformed input fails loudly", () => {
  const malformed: Array<[string, Record<string, string>]> = [
    ["a non-numeric window", { [BE5_ENV.baselineWindowDays]: "ninety" }],
    ["a non-numeric threshold", { [BE5_ENV.highThreshold]: "high" }],
    ["a zero window", { [BE5_ENV.baselineWindowDays]: "0" }],
    ["a minimum sample count below two", { [BE5_ENV.minimumSamples]: "1" }],
    ["a negative reference multiplier", { [BE5_ENV.normalRangeMultiplier]: "-1" }],
    ["a Moderate threshold above High", { [BE5_ENV.moderateThreshold]: "4" }],
    ["an unknown indicator name", { [BE5_ENV.indicatorsDisabled]: "salt" }],
    ["an unknown rule id", { [BE5_ENV.rulesDisabled]: "turbidity-v1-critical" }],
    ["an unknown direction indicator", { [BE5_ENV.indicatorDirection]: "salinity=1" }],
    ["a direction that is not ±1", { [BE5_ENV.indicatorDirection]: "turbidity=2" }],
    ["a malformed direction pair", { [BE5_ENV.indicatorDirection]: "turbidity" }],
  ];

  it.each(malformed)("throws for %s", (_case, values) => {
    // Falling back to the default would run the pilot with numbers nobody chose.
    expect(() => resolveV1ConfigFromEnv(env(values))).toThrow(InvalidBe5ConfigurationError);
  });

  it("names the offending variable so an operator can fix it", () => {
    expect(() =>
      resolveV1ConfigFromEnv(env({ [BE5_ENV.rulesDisabled]: "turbidity-v1-critical" })),
    ).toThrow(/BE5_RULES_DISABLED/);
  });
});
