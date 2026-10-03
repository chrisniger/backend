/**
 * BE-5 live integration suite — development/test Supabase project only.
 *
 * This suite is SKIPPED unless BE5_LIVE_INTEGRATION=1 is explicitly set. An
 * enabled run must also name the approved expected dev/test project ref and
 * exact service URL before any privileged client can be constructed.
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
 *   BE5_LIVE_INTEGRATION=1, BE5_LIVE_SUPABASE_URL,
 *   BE5_LIVE_EXPECTED_PROJECT_REF, BE5_LIVE_SERVICE_ROLE_KEY, BE5_LIVE_FEATURE_ID,
 *   BE5_LIVE_PROPERTY_KEY_NDTI, BE5_LIVE_PROPERTY_KEY_NDCI,
 *   BE5_LIVE_PROPERTY_KEY_NDWI
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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
import { assertApprovedDevTestTarget, isLiveWriteOptedIn } from "./live-project-guard";

const DAY_MS = 24 * 60 * 60 * 1000;

const url = process.env.BE5_LIVE_SUPABASE_URL;
const serviceRoleKey = process.env.BE5_LIVE_SERVICE_ROLE_KEY;
const featureId = process.env.BE5_LIVE_FEATURE_ID;
const LIVE_OPT_IN = isLiveWriteOptedIn(process.env.BE5_LIVE_INTEGRATION);
if (LIVE_OPT_IN) {
  assertApprovedDevTestTarget({
    url,
    expectedProjectRef: process.env.BE5_LIVE_EXPECTED_PROJECT_REF,
    suiteName: "BE-5 live integration",
  });
  if (!serviceRoleKey || !featureId) {
    throw new Error("BE-5 live integration opt-in requires the dev/test service-role key and feature id");
  }
}

/**
 * Confirmed Vembanad `observed_property.key` values. Environment overrides are
 * retained only to allow an explicitly approved alternate dev/test data set.
 */
const PROPERTY_KEYS: Partial<Record<Phase1Indicator, string>> = {
  turbidity: process.env.BE5_LIVE_PROPERTY_KEY_NDTI ?? "ndti",
  chlorophyll: process.env.BE5_LIVE_PROPERTY_KEY_NDCI ?? "ndci",
  water_extent: process.env.BE5_LIVE_PROPERTY_KEY_NDWI ?? "ndwi",
};

const REGION_KEY = "vembanad";
const SOURCE_KEY = "sentinel-2-l2a";
const REAL_SEASONAL_ENABLED = process.env.BE5_LIVE_REAL_SEASONAL === "1";

const LIVE_READY =
  LIVE_OPT_IN && Boolean(url && serviceRoleKey && featureId) &&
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
    sourceKey: string;
    atOrBefore: string;
  }): Promise<AlertStoreResult<ObservationRow>> {
    const { data, error } = await this.client
      .from("observation")
      .select(OBSERVATION_COLUMNS)
      .eq("property_key", query.propertyKey)
      .eq("feature_id", query.featureId)
      .eq("source_id", query.sourceKey)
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
    sourceKey?: string;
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
  /** Retained rolling-window scenarios use an explicit rolling primary. */
  const config = buildV1Config({ baselineMethod: "rolling_window" });
  /** V1.1 production policy: seasonal primary with rolling fallback. */
  const seasonalConfig = buildV1Config();

  /** Observation ids created by the current scenario only. */
  let scenarioObservationIds: string[] = [];
  let baselineCacheCountBefore: number | null = null;

  const INDICATOR_ID_PART: Record<Phase1Indicator, string> = {
    turbidity: "01",
    chlorophyll: "02",
    water_extent: "03",
  };

  /**
   * A deterministic time window dedicated to one test case.
   *
   * Each case gets its own year, keeping rolling windows disjoint even though the
   * live project has one shared feature/property scope. The dates are deliberately
   * in a future dev/test-only range to avoid colliding with real pilot history.
   */
  function scenarioEvaluatedAt(slot: number): string {
    return new Date(Date.UTC(2080 + slot, 6, 15, 12)).toISOString();
  }

  function scenarioInstant(slot: number, daysAgo: number, sequence: number): string {
    return new Date(
      Date.parse(scenarioEvaluatedAt(slot)) - daysAgo * DAY_MS + sequence * 1000,
    ).toISOString();
  }

  /** Stable UUIDs let a rerun remove residue from an interrupted earlier run. */
  function scenarioObservationId(
    slot: number,
    indicator: Phase1Indicator,
    sequence: number,
  ): string {
    const suffix = `${String(slot).padStart(2, "0")}${INDICATOR_ID_PART[indicator]}${String(sequence).padStart(8, "0")}`;
    return `00000000-0000-4000-8000-${suffix}`;
  }

  async function removeScenarioRows(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;

    const { error: alertError } = await client.from("alert").delete().in("observation_id", ids);
    if (alertError) throw new Error(`live alert cleanup failed: ${alertError.message}`);

    const { error: observationError } = await client.from("observation").delete().in("id", ids);
    if (observationError) {
      throw new Error(`live observation cleanup failed: ${observationError.message}`);
    }
  }

  /** Seeds one daily series plus an optional current observation. */
  async function seedSeries(
    slot: number,
    indicator: Phase1Indicator,
    values: readonly number[],
    current?: number,
  ): Promise<{ historyIds: string[]; currentId: string | null }> {
    const propertyKey = PROPERTY_KEYS[indicator];
    if (!propertyKey) throw new Error(`no live property key for ${indicator}`);

    const rows = values.map((value, index) => ({
      id: scenarioObservationId(slot, indicator, index + 1),
      property_key: propertyKey,
      feature_id: featureId,
      source_id: SOURCE_KEY,
      phenomenon_time: scenarioInstant(slot, 40 - index, index + 1),
      value,
    }));
    if (current !== undefined) {
      rows.push({
        id: scenarioObservationId(slot, indicator, values.length + 1),
        property_key: propertyKey,
        feature_id: featureId,
        source_id: SOURCE_KEY,
        phenomenon_time: scenarioInstant(slot, 1, values.length + 1),
        value: current,
      });
    }

    const requestedIds = rows.map((row) => row.id);
    // Exact pre-cleanup makes the case safe to rerun after an interrupted prior
    // execution without deleting unrelated dev/test observations.
    await removeScenarioRows(requestedIds);

    const { data, error } = await client.from("observation").insert(rows).select("id");
    if (error) throw new Error(`live observation seed failed: ${error.message}`);

    const insertedIds = (data ?? []).map((row) => String(row.id));
    scenarioObservationIds.push(...requestedIds);
    // A conflict here means leftover rows from an aborted run; fail loudly.
    if (insertedIds.length !== rows.length) {
      throw new Error(`expected ${rows.length} seeded observations, got ${insertedIds.length}`);
    }

    const currentId = current === undefined ? null : rows[rows.length - 1].id;
    return {
      historyIds:
        current === undefined ? requestedIds : rows.slice(0, -1).map((row) => row.id),
      currentId,
    };
  }

  /**
   * Seeds all valid July observations in each prior seasonal year, a current-
   * year July distractor, and the observation to evaluate. The distractor
   * proves that the evaluation year is excluded as a whole, not merely that
   * the evaluated row is excluded.
   */
  async function seedSeasonalSeries(
    slot: number,
    indicator: Phase1Indicator,
    values: readonly number[],
    current: number,
  ): Promise<{ currentId: string }> {
    const propertyKey = PROPERTY_KEYS[indicator];
    if (!propertyKey) throw new Error(`no live property key for ${indicator}`);

    const evaluationYear = 2080 + slot;
    const rows = values.map((value, index) => ({
      id: scenarioObservationId(slot, indicator, index + 1),
      property_key: propertyKey,
      feature_id: featureId,
      source_id: SOURCE_KEY,
      phenomenon_time: new Date(Date.UTC(evaluationYear - 3 + Math.floor(index / 2), 6, 5 + (index % 2) * 5, 12)).toISOString(),
      value,
    }));
    rows.push({
      id: scenarioObservationId(slot, indicator, values.length + 1),
      property_key: propertyKey,
      feature_id: featureId,
      source_id: SOURCE_KEY,
      phenomenon_time: new Date(Date.UTC(evaluationYear, 6, 1, 12)).toISOString(),
      value: 999,
    });
    const currentId = scenarioObservationId(slot, indicator, values.length + 2);
    rows.push({
      id: currentId,
      property_key: propertyKey,
      feature_id: featureId,
      source_id: SOURCE_KEY,
      phenomenon_time: new Date(Date.UTC(evaluationYear, 6, 14, 12)).toISOString(),
      value: current,
    });

    const ids = rows.map((row) => row.id);
    await removeScenarioRows(ids);
    const { data, error } = await client.from("observation").insert(rows).select("id");
    if (error) throw new Error(`live seasonal observation seed failed: ${error.message}`);
    if ((data ?? []).length !== rows.length) {
      throw new Error(`expected ${rows.length} seeded seasonal observations, got ${(data ?? []).length}`);
    }
    scenarioObservationIds.push(...ids);
    return { currentId };
  }

  function run(slot: number, observationIds?: Partial<Record<Phase1Indicator, string>>) {
    return runWithConfig(config, slot, observationIds);
  }

  function runWithConfig(
    selectedConfig: ReturnType<typeof buildV1Config>,
    slot: number,
    observationIds?: Partial<Record<Phase1Indicator, string>>,
  ) {
    return runAlertEvaluation(
      { store, config: selectedConfig, propertyKeys: PROPERTY_KEYS },
      {
        regionKey: REGION_KEY,
        sourceKey: SOURCE_KEY,
        evaluatedAt: scenarioEvaluatedAt(slot),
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

  afterEach(async () => {
    await removeScenarioRows(scenarioObservationIds);
    scenarioObservationIds = [];
  });

  afterAll(async () => {
    // The legacy prototype table must be exactly as it was before the suite.
    expect(await baselineCacheCount()).toBe(baselineCacheCountBefore);
  });

  it("1. calculates a baseline from 6 historical observations, excluding the current one", async () => {
    const slot = 1;
    const { historyIds, currentId } = await seedSeries(slot, "turbidity", HEALTHY_SERIES, HIGH_VALUE);
    expect(historyIds).toHaveLength(6);

    const result = await run(slot, { turbidity: currentId ?? "" });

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
    const slot = 2;
    const { currentId } = await seedSeries(slot, "turbidity", HEALTHY_SERIES, MODERATE_VALUE);

    const result = await run(slot, { turbidity: currentId ?? "" });
    expect(result.alertsCreated).toBe(1);

    const stored = await alertsFor(currentId ?? "");
    expect(stored).toHaveLength(1);
    expect(stored[0].severity).toBe("moderate");
    expect(stored[0].rule_id).toBe("turbidity-v1-moderate");
    expect(Number(stored[0].deviation_score)).toBeCloseTo(6 / Math.sqrt(8), 3);
  });

  it("3. persists a High alert", async () => {
    const slot = 3;
    const { currentId } = await seedSeries(slot, "turbidity", HEALTHY_SERIES, HIGH_VALUE);

    const result = await run(slot, { turbidity: currentId ?? "" });
    expect(result.alertsCreated).toBe(1);

    const stored = await alertsFor(currentId ?? "");
    expect(stored).toHaveLength(1);
    expect(stored[0].severity).toBe("high");
    expect(stored[0].rule_id).toBe("turbidity-v1-high");
  });

  it("4. lets High outrank Moderate — exactly one alert for the observation", async () => {
    const slot = 4;
    const { currentId } = await seedSeries(slot, "turbidity", HEALTHY_SERIES, HIGH_VALUE);

    const result = await run(slot, { turbidity: currentId ?? "" });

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
    const slot = 5;
    const { currentId } = await seedSeries(slot, "turbidity", HEALTHY_SERIES, HIGH_VALUE);
    const observationIds = { turbidity: currentId ?? "" };

    const first = await run(slot, observationIds);
    const second = await run(slot, observationIds);
    const third = await run(slot, observationIds);

    expect(first.alertsCreated).toBe(1);
    expect(second.alertsCreated).toBe(0);
    expect(second.alertsAlreadyPresent).toBe(1);
    expect(third.alertsCreated).toBe(0);

    const stored = await alertsFor(currentId ?? "");
    expect(stored).toHaveLength(1);
  });

  it("6a. runs water_extent end to end and treats a rise as adverse", async () => {
    const slot = 6;
    const { currentId } = await seedSeries(slot, "water_extent", HEALTHY_SERIES, HIGH_VALUE);

    const result = await run(slot, { water_extent: currentId ?? "" });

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
    const slot = 7;
    const { currentId } = await seedSeries(slot, "water_extent", HEALTHY_SERIES, BELOW_MEAN_VALUE);

    const result = await run(slot, { water_extent: currentId ?? "" });

    const evaluation = result.indicatorEvaluations.find(
      (entry) => entry.indicator === "water_extent",
    );
    if (evaluation?.evaluated !== true) throw new Error("water_extent was not evaluated");
    expect(evaluation.deviationScore).toBeLessThan(0);

    expect(result.alerts).toHaveLength(0);
    expect(await alertsFor(currentId ?? "")).toHaveLength(0);
  });

  it("7. reports insufficient_history and writes no alert", async () => {
    const slot = 8;
    const { currentId } = await seedSeries(slot, "turbidity", [10, 12, 14, 16, 18], HIGH_VALUE);

    const result = await run(slot, { turbidity: currentId ?? "" });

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
    const slot = 9;
    const { currentId } = await seedSeries(slot, "turbidity", [14, 14, 14, 14, 14, 14], HIGH_VALUE);

    const result = await run(slot, { turbidity: currentId ?? "" });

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
    const slot = 10;
    const { currentId: chlorophyllId } = await seedSeries(
      slot,
      "chlorophyll",
      HEALTHY_SERIES,
      HIGH_VALUE,
    );

    const result = await run(slot, {
      // An explicit absent id prevents any unrelated turbidity row already in
      // the dev project from being selected as this scenario's current reading.
      turbidity: scenarioObservationId(slot, "turbidity", 999),
      chlorophyll: chlorophyllId ?? "",
    });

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
    const slot = 11;
    const { currentId } = await seedSeries(slot, "turbidity", HEALTHY_SERIES, HIGH_VALUE);
    await run(slot, { turbidity: currentId ?? "" });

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
    const slot = 12;
    const { currentId } = await seedSeries(slot, "turbidity", HEALTHY_SERIES, HIGH_VALUE);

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
      {
        regionKey: REGION_KEY,
        sourceKey: SOURCE_KEY,
        evaluatedAt: scenarioEvaluatedAt(slot),
        observationIds: { turbidity: currentId ?? "" },
      },
    );

    expect(result.status).toBe("failed");
    expect(result.failure?.category).toBe("persistence");
    expect(result.failure?.message).toContain("injected alert insert failure");
    // The failure was not silently swallowed into a stored alert.
    expect(await alertsFor(currentId ?? "")).toHaveLength(0);
  });

  it("12. is rejected by the database when the same alert is inserted twice", async () => {
    const slot = 13;
    const { currentId } = await seedSeries(slot, "turbidity", HEALTHY_SERIES, HIGH_VALUE);
    await run(slot, { turbidity: currentId ?? "" });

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

  it("13. pools three prior same-month years with seasonal_monthly primary and alerts", async () => {
    const slot = 14;
    const { currentId } = await seedSeasonalSeries(slot, "turbidity", HEALTHY_SERIES, HIGH_VALUE);

    const result = await runWithConfig(seasonalConfig, slot, { turbidity: currentId });
    expect(result.status).toBe("success");
    expect(result.baselineMethod).toBe("seasonal_monthly");

    const evaluation = result.indicatorEvaluations.find((entry) => entry.indicator === "turbidity");
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;
    expect(evaluation.baseline.method).toBe("seasonal_monthly");
    expect(evaluation.baseline.quality).toBe("standard");
    // Six prior-July rows are pooled. The current-year July distractor (999)
    // and the current observation are both excluded by the seasonal year scope.
    expect(evaluation.baseline.sampleCount).toBe(6);
    expect(evaluation.baseline.baselineValue).toBeCloseTo(SERIES_MEAN, 10);
    expect(result.alertsCreated).toBe(1);
    expect(await alertsFor(currentId)).toHaveLength(1);
  });

  it("14. uses rolling_fallback only for absent seasonal history and suppresses alerts", async () => {
    const slot = 15;
    // These six rows are within the rolling window, but none falls in July of
    // the three prior years. Seasonal history is genuinely absent.
    const { currentId } = await seedSeries(slot, "turbidity", HEALTHY_SERIES, HIGH_VALUE);

    const result = await runWithConfig(seasonalConfig, slot, { turbidity: currentId ?? "" });
    expect(result.status).toBe("success");
    // This is the configured primary policy; the per-indicator provenance
    // below records the method actually selected for this reading.
    expect(result.baselineMethod).toBe("seasonal_monthly");

    const evaluation = result.indicatorEvaluations.find((entry) => entry.indicator === "turbidity");
    expect(evaluation?.evaluated).toBe(true);
    if (evaluation?.evaluated !== true) return;
    expect(evaluation.baseline.method).toBe("rolling_window");
    expect(evaluation.baseline.quality).toBe("fallback");
    expect(evaluation.reportedMethod).toBe("rolling_fallback");
    expect(evaluation.alertsEnabled).toBe(false);
    expect(result.alertsCreated).toBe(0);
    expect(await alertsFor(currentId ?? "")).toHaveLength(0);
  });

  it.skipIf(!REAL_SEASONAL_ENABLED)("15. evaluates the real January 2026 observations with pooled seasonal history", async () => {
    const request = {
      regionKey: REGION_KEY,
      sourceKey: SOURCE_KEY,
      // Keeps latest-observation selection anchored after the bounded January
      // 2026 ingest and before any later calendar month can participate.
      evaluatedAt: "2026-01-31T23:59:59.000Z",
    };
    const first = await runAlertEvaluation(
      { store, config: seasonalConfig, propertyKeys: PROPERTY_KEYS },
      request,
    );
    expect(first.status).toBe("success");
    expect(first.baselineMethod).toBe("seasonal_monthly");

    for (const indicator of PHASE1_INDICATORS) {
      const evaluation = first.indicatorEvaluations.find((entry) => entry.indicator === indicator);
      expect(evaluation?.evaluated).toBe(true);
      if (evaluation?.evaluated !== true) continue;
      expect(evaluation.baseline.method).toBe("seasonal_monthly");
      expect(evaluation.baseline.quality).toBe("standard");
      expect(evaluation.baseline.sampleCount).toBeGreaterThanOrEqual(6);
      expect(Number.isFinite(evaluation.baseline.baselineValue)).toBe(true);
      expect(Number.isFinite(evaluation.baseline.standardDeviation)).toBe(true);
      expect(Number.isFinite(evaluation.deviationScore)).toBe(true);
      expect(evaluation.alertsEnabled).toBe(true);
    }

    const second = await runAlertEvaluation(
      { store, config: seasonalConfig, propertyKeys: PROPERTY_KEYS },
      request,
    );
    expect(second.status).toBe("success");
    expect(second.alertsCreated).toBe(0);
    console.info("[BE-5 real January seasonal acceptance]", {
      firstAlertsCreated: first.alertsCreated,
      secondAlertsCreated: second.alertsCreated,
      secondAlertsAlreadyPresent: second.alertsAlreadyPresent,
      evaluations: first.indicatorEvaluations,
    });
  });
});
