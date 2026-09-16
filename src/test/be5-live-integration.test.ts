/**
 * BE-5 live integration suite — development/test Supabase project only.
 *
 * This suite is SKIPPED unless the environment supplies a dev/test project, so
 * it never runs by accident and the ordinary `npm test` result is unaffected.
 * It is the executable half of `docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md`.
 *
 * What it validates: the proposed V1 schema and its constraints — foreign keys,
 * check constraints, and the database-enforced `(observation_id, rule_id)`
 * duplicate protection — driven through the real BE-5 evaluation run.
 *
 * It seeds only `observation` rows (cleaned up afterwards; deleting them
 * cascades to the alerts they referenced) and never touches `baseline_cache`.
 * The production PostgREST adapter is covered by runbook step 7, not here.
 *
 * NEVER point this at production.
 *
 * Required environment:
 *   BE5_LIVE_SUPABASE_URL, BE5_LIVE_SERVICE_ROLE_KEY, BE5_LIVE_FEATURE_ID,
 *   BE5_LIVE_PROPERTY_KEY_NDTI, BE5_LIVE_PROPERTY_KEY_NDCI,
 *   BE5_LIVE_PROPERTY_KEY_NDWI
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { runAlertEvaluation } from "../../supabase/functions/baseline-alerts/alert-run";
import { buildV1Config } from "../../supabase/functions/baseline-alerts/config";
import {
  ALERT_CONFLICT_TARGET,
  ALERT_RULE_CONFLICT_TARGET,
  type AlertInsert,
  type AlertRuleInsert,
  type AlertStore,
  type AlertStoreResult,
  type ObservationRow,
} from "../../supabase/functions/baseline-alerts/alert-persistence";
import {
  PHASE1_INDICATORS,
  PHASE2_INDICATORS,
  type Phase1Indicator,
} from "../../supabase/functions/baseline-alerts/domain";

const DAY_MS = 24 * 60 * 60 * 1000;

const url = process.env.BE5_LIVE_SUPABASE_URL;
const serviceRoleKey = process.env.BE5_LIVE_SERVICE_ROLE_KEY;
const featureId = process.env.BE5_LIVE_FEATURE_ID;

/**
 * Confirmed `observed_property.key` values supplied by the operator. BE-5 never
 * guesses these, so the suite skips until they are provided.
 */
const PROPERTY_KEYS: Partial<Record<Phase1Indicator, string>> = {
  turbidity: process.env.BE5_LIVE_PROPERTY_KEY_NDTI,
  chlorophyll: process.env.BE5_LIVE_PROPERTY_KEY_NDCI,
  water_extent: process.env.BE5_LIVE_PROPERTY_KEY_NDWI,
};

const REGION_KEY = process.env.BE5_LIVE_REGION ?? "vembanad";
const SOURCE_KEY = process.env.BE5_LIVE_SOURCE ?? "sentinel-2-l2a";

const LIVE_READY =
  Boolean(url && serviceRoleKey && featureId) &&
  PHASE1_INDICATORS.every((indicator) => Boolean(PROPERTY_KEYS[indicator]));

const OBSERVATION_COLUMNS = "id,property_key,feature_id,source_id,phenomenon_time,value";

/** Live store mirroring the proposed V1 contract against a real PostgREST API. */
class LiveAlertStore implements AlertStore {
  constructor(private readonly client: SupabaseClient) {}

  async findWholeAreaFeatureId(regionId: string): Promise<AlertStoreResult<{ id: string }>> {
    const { data, error } = await this.client
      .from("feature_of_interest")
      .select("id")
      .eq("region_id", regionId)
      .eq("kind", "whole_area")
      .maybeSingle();

    if (error) return { data: null, error: { message: error.message, code: error.code } };
    return { data: data?.id ? { id: String(data.id) } : null, error: null };
  }

  async findObservationById(observationId: string): Promise<AlertStoreResult<ObservationRow>> {
    const { data, error } = await this.client
      .from("observation")
      .select(OBSERVATION_COLUMNS)
      .eq("id", observationId)
      .maybeSingle();

    if (error) return { data: null, error: { message: error.message, code: error.code } };
    return { data: (data as ObservationRow | null) ?? null, error: null };
  }

  async findLatestObservation(query: {
    propertyKey: string;
    featureId: string;
    atOrBefore: string;
  }): Promise<AlertStoreResult<ObservationRow>> {
    const { data, error } = await this.client
      .from("observation")
      .select(OBSERVATION_COLUMNS)
      .eq("property_key", query.propertyKey)
      .eq("feature_id", query.featureId)
      .lte("phenomenon_time", query.atOrBefore)
      .order("phenomenon_time", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) return { data: null, error: { message: error.message, code: error.code } };
    return { data: (data as ObservationRow | null) ?? null, error: null };
  }

  async findObservationHistory(query: {
    propertyKey: string;
    featureId: string;
    from: string;
    to: string;
  }): Promise<AlertStoreResult<ObservationRow[]>> {
    const { data, error } = await this.client
      .from("observation")
      .select(OBSERVATION_COLUMNS)
      .eq("property_key", query.propertyKey)
      .eq("feature_id", query.featureId)
      .gte("phenomenon_time", query.from)
      .lte("phenomenon_time", query.to)
      .order("phenomenon_time", { ascending: true });

    if (error) return { data: null, error: { message: error.message, code: error.code } };
    return { data: (data as ObservationRow[] | null) ?? null, error: null };
  }

  async upsertAlertRules(rows: readonly AlertRuleInsert[]): Promise<AlertStoreResult<unknown>> {
    const { error } = await this.client
      .from("alert_rule")
      .upsert([...rows], { onConflict: ALERT_RULE_CONFLICT_TARGET })
      .select("id");

    if (error) return { data: null, error: { message: error.message, code: error.code } };
    return { data: null, error: null };
  }

  async insertAlertsIgnoringDuplicates(
    rows: readonly AlertInsert[],
  ): Promise<AlertStoreResult<Array<{ id: string }>>> {
    const { data, error } = await this.client
      .from("alert")
      .upsert([...rows], { onConflict: ALERT_CONFLICT_TARGET, ignoreDuplicates: true })
      .select("id");

    if (error) return { data: null, error: { message: error.message, code: error.code } };
    return {
      data: Array.isArray(data) ? data.map((row) => ({ id: String(row.id) })) : [],
      error: null,
    };
  }
}

/**
 * Values chosen so the arithmetic is checkable: mean 14, sample standard
 * deviation sqrt(8). A reading of 25 scores about 3.89 (High) and a reading of
 * 20 scores about 2.12 (Moderate).
 */
const HEALTHY_SERIES = [10, 12, 14, 14, 16, 18] as const;
const SERIES_MEAN = 14;
const HIGH_VALUE = 25;
const MODERATE_VALUE = 20;
const BELOW_MEAN_VALUE = 3;

describe.skipIf(!LIVE_READY)("BE-5 live integration (dev/test database)", () => {
  // Assigned in `beforeAll`. A skipped suite still executes this factory, so
  // constructing the client here would throw before the skip can take effect.
  let client: SupabaseClient;
  let store: LiveAlertStore;
  /**
   * V1.1 note: these scenarios verify the retained rolling-window mechanics
   * against a live database, so the rolling method is selected explicitly as the
   * primary method. The seasonal primary method needs 3 years of same-month
   * history and a completed backfill, which this unseeded project cannot provide,
   * so it is covered by the unit suites instead.
   */
  const config = buildV1Config({ baselineMethod: "rolling_window" });

  /** Every observation id this suite created, so cleanup is exact. */
  const seededObservationIds: string[] = [];
  let baselineCacheCountBefore: number | null = null;
  let salt = 0;

  /**
   * Unique, recent instants.
   *
   * The confirmed observation unique key includes `phenomenon_time`, so a
   * per-run salt keeps this suite's rows distinct from any earlier run's while
   * staying inside the 90-day baseline window.
   */
  function instant(daysAgo: number): string {
    salt += 1;
    return new Date(Date.now() - daysAgo * DAY_MS + salt * 1000).toISOString();
  }

  /** Seeds one daily series plus an optional current observation. */
  async function seedSeries(
    indicator: Phase1Indicator,
    values: readonly number[],
    current?: number,
  ): Promise<{ historyIds: string[]; currentId: string | null }> {
    const propertyKey = PROPERTY_KEYS[indicator];
    if (!propertyKey) throw new Error(`no live property key for ${indicator}`);

    const rows = values.map((value, index) => ({
      property_key: propertyKey,
      feature_id: featureId,
      source_id: SOURCE_KEY,
      phenomenon_time: instant(40 - index),
      value,
    }));
    if (current !== undefined) {
      rows.push({
        property_key: propertyKey,
        feature_id: featureId,
        source_id: SOURCE_KEY,
        phenomenon_time: instant(1),
        value: current,
      });
    }

    const { data, error } = await client.from("observation").insert(rows).select("id");
    if (error) throw new Error(`live observation seed failed: ${error.message}`);

    const ids = (data ?? []).map((row) => String(row.id));
    // A conflict here means leftover rows from an aborted run; fail loudly.
    if (ids.length !== rows.length) {
      throw new Error(`expected ${rows.length} seeded observations, got ${ids.length}`);
    }
    seededObservationIds.push(...ids);

    const currentId = current === undefined ? null : ids[ids.length - 1];
    return { historyIds: current === undefined ? ids : ids.slice(0, -1), currentId };
  }

  function run(evaluatedAt: string, observationIds?: Partial<Record<Phase1Indicator, string>>) {
    return runAlertEvaluation(
      { store, config, propertyKeys: PROPERTY_KEYS },
      {
        regionKey: REGION_KEY,
        sourceKey: SOURCE_KEY,
        evaluatedAt,
        ...(observationIds === undefined ? {} : { observationIds }),
      },
    );
  }

  /** Alerts currently stored for one observation, straight from the database. */
  async function alertsFor(observationId: string) {
    const { data, error } = await client
      .from("alert")
      .select("id,rule_id,severity,deviation_score,indicator,message")
      .eq("observation_id", observationId);
    if (error) throw new Error(`live alert read failed: ${error.message}`);
    return data ?? [];
  }

  async function baselineCacheCount(): Promise<number | null> {
    const { count, error } = await client
      .from("baseline_cache")
      .select("id", { count: "exact", head: true });
    return error ? null : (count ?? null);
  }

  beforeAll(async () => {
    client = createClient(url ?? "", serviceRoleKey ?? "", {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    store = new LiveAlertStore(client);

    baselineCacheCountBefore = await baselineCacheCount();

    // Fail fast with a clear message when the migration has not been applied.
    const { error } = await client.from("alert_rule").select("id").limit(1);
    if (error) {
      throw new Error(
        `BE-5 live preconditions not met (${error.message}). ` +
          "Apply supabase/migrations/20260915120000_be5_alert_persistence.sql to the dev/test project first.",
      );
    }
  });

  afterAll(async () => {
    if (seededObservationIds.length > 0) {
      // Alerts reference these observations with ON DELETE CASCADE; deleting
      // them explicitly keeps the cleanup independent of that behavior.
      await client.from("alert").delete().in("observation_id", seededObservationIds);
      await client.from("observation").delete().in("id", seededObservationIds);
    }

    // The legacy prototype table must be exactly as it was before the suite.
    expect(await baselineCacheCount()).toBe(baselineCacheCountBefore);
  });

  it("1. calculates a baseline from 6 historical observations, excluding the current one", async () => {
    const { historyIds, currentId } = await seedSeries("turbidity", HEALTHY_SERIES, HIGH_VALUE);
    expect(historyIds).toHaveLength(6);

    const result = await run(new Date().toISOString());

    expect(result.status).toBe("success");
    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;

    // Seven rows sit inside the window; the current observation is not its own history.
    expect(evaluation.baseline.sampleCount).toBe(6);
    expect(evaluation.baseline.baselineValue).toBeCloseTo(SERIES_MEAN, 10);
    expect(evaluation.baseline.standardDeviation).toBeCloseTo(Math.sqrt(8), 10);
    expect(evaluation.baseline.referenceRange.lowerBound).toBeCloseTo(
      SERIES_MEAN - 2 * Math.sqrt(8),
      10,
    );

    // The alert references the current observation row, not a history row.
    expect(result.alerts[0]?.observationId).toBe(currentId);
  });

  it("2. persists a Moderate alert", async () => {
    const { currentId } = await seedSeries("turbidity", HEALTHY_SERIES, MODERATE_VALUE);

    const result = await run(new Date().toISOString());
    expect(result.alertsCreated).toBe(1);

    const stored = await alertsFor(currentId ?? "");
    expect(stored).toHaveLength(1);
    expect(stored[0].severity).toBe("moderate");
    expect(stored[0].rule_id).toBe("turbidity-v1-moderate");
    expect(Number(stored[0].deviation_score)).toBeCloseTo(6 / Math.sqrt(8), 3);
  });

  it("3. persists a High alert", async () => {
    const { currentId } = await seedSeries("turbidity", HEALTHY_SERIES, HIGH_VALUE);

    const result = await run(new Date().toISOString());
    expect(result.alertsCreated).toBe(1);

    const stored = await alertsFor(currentId ?? "");
    expect(stored).toHaveLength(1);
    expect(stored[0].severity).toBe("high");
    expect(stored[0].rule_id).toBe("turbidity-v1-high");
  });

  it("4. lets High outrank Moderate — exactly one alert for the observation", async () => {
    const { currentId } = await seedSeries("turbidity", HEALTHY_SERIES, HIGH_VALUE);

    const result = await run(new Date().toISOString());

    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0].severity).toBe("high");
    expect(result.skippedRules).toContainEqual({
      indicator: "turbidity",
      ruleId: "turbidity-v1-moderate",
      reason: "outranked_by_higher_severity",
    });

    const stored = await alertsFor(currentId ?? "");
    expect(stored).toHaveLength(1);
    expect(stored[0].severity).toBe("high");
  });

  it("5. creates no duplicate alert when the evaluation is repeated", async () => {
    const { currentId } = await seedSeries("turbidity", HEALTHY_SERIES, HIGH_VALUE);

    const first = await run(new Date().toISOString());
    const second = await run(new Date().toISOString());
    const third = await run(new Date().toISOString());

    expect(first.alertsCreated).toBe(1);
    expect(second.alertsCreated).toBe(0);
    expect(second.alertsAlreadyPresent).toBe(1);
    expect(third.alertsCreated).toBe(0);

    const stored = await alertsFor(currentId ?? "");
    expect(stored).toHaveLength(1);
  });

  it("6a. runs water_extent end to end and treats a rise as adverse", async () => {
    const { currentId } = await seedSeries("water_extent", HEALTHY_SERIES, HIGH_VALUE);

    const result = await run(new Date().toISOString());

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "water_extent",
    );
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;
    expect(evaluation.direction).toBe(1);
    expect(evaluation.deviationScore).toBeGreaterThan(0);

    const stored = await alertsFor(currentId ?? "");
    expect(stored).toHaveLength(1);
    expect(stored[0].severity).toBe("high");
    expect(String(stored[0].message)).toContain("Water extent");
    expect(String(stored[0].message).toLowerCase()).not.toContain("water level");
  });

  it("6b. creates no water_extent alert for a fall of the same magnitude", async () => {
    const { currentId } = await seedSeries("water_extent", HEALTHY_SERIES, BELOW_MEAN_VALUE);

    const result = await run(new Date().toISOString());

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "water_extent",
    );
    if (evaluation?.evaluated !== true) throw new Error("water_extent was not evaluated");
    expect(evaluation.deviationScore).toBeLessThan(0);

    expect(result.alerts).toHaveLength(0);
    expect(await alertsFor(currentId ?? "")).toHaveLength(0);
  });

  it("7. reports insufficient_history and writes no alert", async () => {
    const { currentId } = await seedSeries("turbidity", [10, 12, 14, 16, 18], HIGH_VALUE);

    const result = await run(new Date().toISOString());

    expect(result.alertsCreated).toBe(0);
    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation?.evaluated).toBe(false);
    if (evaluation?.evaluated !== false) return;
    expect(evaluation.reason).toBe("insufficient_history");
    expect(await alertsFor(currentId ?? "")).toHaveLength(0);
  });

  it("8. reports zero_variance and writes no alert", async () => {
    const { currentId } = await seedSeries("turbidity", [14, 14, 14, 14, 14, 14], HIGH_VALUE);

    const result = await run(new Date().toISOString());

    expect(result.alertsCreated).toBe(0);
    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(evaluation?.evaluated).toBe(false);
    if (evaluation?.evaluated !== false) return;
    expect(evaluation.reason).toBe("zero_variance");
    expect(await alertsFor(currentId ?? "")).toHaveLength(0);
  });

  it("9. reports missing_observation without inventing a reading", async () => {
    // Only chlorophyll has data, as happens when a cloudy scene yields nothing
    // for one indicator while another is usable.
    await seedSeries("chlorophyll", HEALTHY_SERIES, HIGH_VALUE);

    const result = await run(new Date().toISOString());

    const turbidity = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "turbidity",
    );
    expect(turbidity?.evaluated).toBe(false);
    if (turbidity?.evaluated !== false) return;
    expect(turbidity.reason).toBe("missing_observation");
    expect(turbidity).not.toHaveProperty("currentValue");
    expect(result.alerts.some((alert) => alert.indicator === "turbidity")).toBe(false);
  });

  it("10. keeps Phase 2 indicators disabled at the database level", async () => {
    await seedSeries("turbidity", HEALTHY_SERIES, HIGH_VALUE);
    await run(new Date().toISOString());

    expect(config.phase2.map((entry) => entry.indicator)).toEqual([...PHASE2_INDICATORS]);
    expect(config.phase2.every((entry) => entry.enabled === false)).toBe(true);

    const { count, error } = await client
      .from("alert")
      .select("id", { count: "exact", head: true })
      .in("indicator", [...PHASE2_INDICATORS]);
    expect(error).toBeNull();
    expect(count).toBe(0);
  });

  it("11. reports a persistence failure instead of a clean pass", async () => {
    const { currentId } = await seedSeries("turbidity", HEALTHY_SERIES, HIGH_VALUE);

    // Injected failure at the persistence boundary; everything else is live.
    // Delegated explicitly because a spread would not copy the class methods.
    const failingStore: AlertStore = {
      findWholeAreaFeatureId: (regionId) => store.findWholeAreaFeatureId(regionId),
      findObservationById: (id) => store.findObservationById(id),
      findLatestObservation: (query) => store.findLatestObservation(query),
      findObservationHistory: (query) => store.findObservationHistory(query),
      upsertAlertRules: (rows) => store.upsertAlertRules(rows),
      insertAlertsIgnoringDuplicates: () =>
        Promise.resolve({ data: null, error: { message: "injected alert insert failure" } }),
    };

    const result = await runAlertEvaluation(
      { store: failingStore, config, propertyKeys: PROPERTY_KEYS },
      { regionKey: REGION_KEY, sourceKey: SOURCE_KEY, evaluatedAt: new Date().toISOString() },
    );

    expect(result.status).toBe("failed");
    expect(result.failure?.category).toBe("persistence");
    expect(result.failure?.message).toContain("injected alert insert failure");
    // The failure was not silently swallowed into a stored alert.
    expect(await alertsFor(currentId ?? "")).toHaveLength(0);
  });

  it("12. is rejected by the database when the same alert is inserted twice", async () => {
    const { currentId } = await seedSeries("turbidity", HEALTHY_SERIES, HIGH_VALUE);
    await run(new Date().toISOString());

    const { data: existing, error: readError } = await client
      .from("alert")
      .select("observation_id,rule_id,feature_id,indicator,severity,current_value,baseline_value,deviation_score,observed_at,message")
      .eq("observation_id", currentId ?? "")
      .single();
    expect(readError).toBeNull();
    expect(existing).not.toBeNull();

    // A second identical row must violate alert_observation_rule_key itself.
    const { error } = await client.from("alert").insert(existing);
    expect(error).not.toBeNull();
    expect(error?.code).toBe("23505");
  });
});
