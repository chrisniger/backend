/**
 * BE-5 V1 configuration from environment variables.
 *
 * Implements the configuration surface V1 §13 requires — baseline window,
 * minimum samples, thresholds, indicator direction, indicator enablement and
 * rule enablement — without moving any default into the environment. An unset
 * variable keeps its V1 engineering default from `config.ts`, so a deployment
 * with no BE-5 variables still behaves exactly as specified.
 *
 * The environment reader is injected rather than imported so this module stays
 * free of Deno globals and is unit-testable.
 *
 * A malformed value throws instead of falling back to the default: silently
 * ignoring an operator typo would run the pilot with numbers nobody chose.
 */

import type { AlertConfiguration, V1ConfigOverrides } from "./config.ts";
import { buildV1Config, V1_MODERATE_THRESHOLD, V1_HIGH_THRESHOLD } from "./config.ts";
import { PHASE1_INDICATORS, type IndicatorDirection, type Phase1Indicator } from "./domain.ts";

export const BE5_ENV = {
  baselineWindowDays: "BE5_BASELINE_WINDOW_DAYS",
  minimumSamples: "BE5_MINIMUM_SAMPLES",
  normalRangeMultiplier: "BE5_NORMAL_RANGE_MULTIPLIER",
  moderateThreshold: "BE5_MODERATE_THRESHOLD",
  highThreshold: "BE5_HIGH_THRESHOLD",
  /** Comma-separated `indicator=direction` pairs, e.g. `water_extent=-1`. */
  indicatorDirection: "BE5_INDICATOR_DIRECTION",
  /** Comma-separated Phase 1 indicators to switch off. */
  indicatorsDisabled: "BE5_INDICATORS_DISABLED",
  /** Comma-separated rule ids to switch off, e.g. `turbidity-v1-high`. */
  rulesDisabled: "BE5_RULES_DISABLED",
} as const;

export type ReadEnv = (name: string) => string | undefined;

/** Raised when a BE-5 environment variable is present but unusable. */
export class InvalidBe5ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidBe5ConfigurationError";
  }
}

function readNumber(readEnv: ReadEnv, name: string): number | undefined {
  const raw = readEnv(name);
  if (raw === undefined || raw.trim().length === 0) return undefined;

  const value = Number(raw.trim());
  if (!Number.isFinite(value)) {
    throw new InvalidBe5ConfigurationError(`${name} must be a finite number, received '${raw}'`);
  }
  return value;
}

function readList(readEnv: ReadEnv, name: string): string[] {
  const raw = readEnv(name);
  if (raw === undefined || raw.trim().length === 0) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function isPhase1Indicator(value: string): value is Phase1Indicator {
  return (PHASE1_INDICATORS as readonly string[]).includes(value);
}

function readDirections(readEnv: ReadEnv): Partial<Record<Phase1Indicator, IndicatorDirection>> {
  const directions: Partial<Record<Phase1Indicator, IndicatorDirection>> = {};

  for (const entry of readList(readEnv, BE5_ENV.indicatorDirection)) {
    const [rawIndicator, rawDirection, ...rest] = entry.split("=");
    if (rawDirection === undefined || rest.length > 0) {
      throw new InvalidBe5ConfigurationError(
        `${BE5_ENV.indicatorDirection} entries must use 'indicator=1' or 'indicator=-1', received '${entry}'`,
      );
    }

    const indicator = rawIndicator.trim();
    if (!isPhase1Indicator(indicator)) {
      throw new InvalidBe5ConfigurationError(
        `${BE5_ENV.indicatorDirection} names an unknown indicator '${indicator}'`,
      );
    }

    const direction = Number(rawDirection.trim());
    if (direction !== 1 && direction !== -1) {
      throw new InvalidBe5ConfigurationError(
        `${BE5_ENV.indicatorDirection} direction for '${indicator}' must be 1 or -1, received '${rawDirection}'`,
      );
    }

    directions[indicator] = direction;
  }

  return directions;
}

function readDisabledIndicators(readEnv: ReadEnv): Partial<Record<Phase1Indicator, boolean>> {
  const enabled: Partial<Record<Phase1Indicator, boolean>> = {};

  for (const name of readList(readEnv, BE5_ENV.indicatorsDisabled)) {
    if (!isPhase1Indicator(name)) {
      throw new InvalidBe5ConfigurationError(
        `${BE5_ENV.indicatorsDisabled} names an unknown indicator '${name}'`,
      );
    }
    enabled[name] = false;
  }

  return enabled;
}

/** Disables the named rules, refusing ids that are not in the V1 catalogue. */
function withDisabledRules(
  config: AlertConfiguration,
  disabledRuleIds: ReadonlySet<string>,
): AlertConfiguration {
  if (disabledRuleIds.size === 0) return config;

  const known = new Set<string>();
  for (const indicator of PHASE1_INDICATORS) {
    for (const rule of config.indicators[indicator].rules) known.add(rule.ruleId);
  }

  for (const ruleId of disabledRuleIds) {
    if (!known.has(ruleId)) {
      throw new InvalidBe5ConfigurationError(
        `${BE5_ENV.rulesDisabled} names an unknown rule '${ruleId}'`,
      );
    }
  }

  const indicators = { ...config.indicators };
  for (const indicator of PHASE1_INDICATORS) {
    const configuration = indicators[indicator];
    indicators[indicator] = {
      ...configuration,
      rules: configuration.rules.map((rule) =>
        disabledRuleIds.has(rule.ruleId) ? { ...rule, enabled: false } : rule,
      ),
    };
  }

  return { ...config, indicators };
}

/**
 * Builds the V1 configuration from the environment, keeping V1 defaults for
 * anything that is unset.
 */
export function resolveV1ConfigFromEnv(readEnv: ReadEnv): AlertConfiguration {
  const moderateThreshold = readNumber(readEnv, BE5_ENV.moderateThreshold);
  const highThreshold = readNumber(readEnv, BE5_ENV.highThreshold);

  const effectiveModerate = moderateThreshold ?? V1_MODERATE_THRESHOLD;
  const effectiveHigh = highThreshold ?? V1_HIGH_THRESHOLD;
  if (effectiveModerate > effectiveHigh) {
    throw new InvalidBe5ConfigurationError(
      `the Moderate threshold (${effectiveModerate}) must not exceed the High threshold (${effectiveHigh})`,
    );
  }

  const windowDays = readNumber(readEnv, BE5_ENV.baselineWindowDays);
  if (windowDays !== undefined && windowDays <= 0) {
    throw new InvalidBe5ConfigurationError(`${BE5_ENV.baselineWindowDays} must be greater than zero`);
  }

  const minimumSampleCount = readNumber(readEnv, BE5_ENV.minimumSamples);
  if (minimumSampleCount !== undefined && minimumSampleCount < 2) {
    // Sample variance divides by n-1, so a minimum below two is not usable.
    throw new InvalidBe5ConfigurationError(
      `${BE5_ENV.minimumSamples} must be at least 2 for the sample variance basis`,
    );
  }

  const normalRangeMultiplier = readNumber(readEnv, BE5_ENV.normalRangeMultiplier);
  if (normalRangeMultiplier !== undefined && normalRangeMultiplier < 0) {
    throw new InvalidBe5ConfigurationError(`${BE5_ENV.normalRangeMultiplier} must not be negative`);
  }

  const overrides: V1ConfigOverrides = {
    directions: readDirections(readEnv),
    enabled: readDisabledIndicators(readEnv),
    ...(moderateThreshold === undefined ? {} : { moderateThreshold }),
    ...(highThreshold === undefined ? {} : { highThreshold }),
    ...(windowDays === undefined ? {} : { windowDays }),
    ...(minimumSampleCount === undefined ? {} : { minimumSampleCount }),
    ...(normalRangeMultiplier === undefined ? {} : { normalRangeMultiplier }),
  };

  const config = buildV1Config(overrides);
  return withDisabledRules(config, new Set(readList(readEnv, BE5_ENV.rulesDisabled)));
}
