/**
 * Fake of the BE-5 alert store port.
 *
 * It mirrors the proposed V1 migration: alerts are deduplicated on
 * `(observation_id, rule_id)` exactly as `alert_observation_rule_key` does, and
 * an insert ignoring duplicates returns only the rows actually created. That
 * lets the adapter and the alert run be verified without a live database.
 *
 * All values here are fixture values for tests.
 */

import type {
  AlertInsert,
  AlertRuleInsert,
  AlertStore,
  AlertStoreError,
  AlertStoreResult,
  LatestObservationQuery,
  ObservationHistoryQuery,
  ObservationRow,
} from "../../supabase/functions/baseline-alerts/alert-persistence";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Builds an ISO instant `days` after `baseIso`. */
export function isoAt(baseIso: string, days: number): string {
  return new Date(Date.parse(baseIso) + days * DAY_MS).toISOString();
}

export interface ObservationSeed {
  propertyKey: string;
  featureId: string;
  phenomenonTime: string;
  value: number | string;
  id?: string;
  sourceId?: string;
}

export class FakeAlertStore implements AlertStore {
  readonly observations = new Map<string, ObservationRow>();
  readonly alerts: AlertInsert[] = [];
  readonly alertBatches: AlertInsert[][] = [];
  readonly ruleUpserts: AlertRuleInsert[][] = [];
  readonly historyQueries: ObservationHistoryQuery[] = [];
  readonly latestQueries: LatestObservationQuery[] = [];
  readonly observationIdLookups: string[] = [];

  featureId: string | null = "feature-whole-area-1";
  featureError: AlertStoreError | null = null;
  observationReadError: AlertStoreError | null = null;
  historyError: AlertStoreError | null = null;
  ruleError: AlertStoreError | null = null;
  alertError: AlertStoreError | null = null;

  private readonly alertKeys = new Set<string>();
  private nextId = 0;

  /** Seeds one observation row and returns it. */
  addObservation(seed: ObservationSeed): ObservationRow {
    this.nextId += 1;
    const row: ObservationRow = {
      id: seed.id ?? `observation-${this.nextId}`,
      property_key: seed.propertyKey,
      feature_id: seed.featureId,
      source_id: seed.sourceId ?? "sentinel-2-l2a",
      phenomenon_time: seed.phenomenonTime,
      value: seed.value,
    };
    this.observations.set(row.id, row);
    return row;
  }

  /** Seeds a daily observation series and returns the created rows. */
  addSeries(
    propertyKey: string,
    featureId: string,
    values: readonly number[],
    startIso: string,
  ): ObservationRow[] {
    return values.map((value, index) =>
      this.addObservation({
        propertyKey,
        featureId,
        phenomenonTime: isoAt(startIso, index),
        value,
      }),
    );
  }

  async findWholeAreaFeatureId(): Promise<AlertStoreResult<{ id: string }>> {
    if (this.featureError) return { data: null, error: this.featureError };
    return { data: this.featureId ? { id: this.featureId } : null, error: null };
  }

  async findObservationById(observationId: string): Promise<AlertStoreResult<ObservationRow>> {
    this.observationIdLookups.push(observationId);
    if (this.observationReadError) return { data: null, error: this.observationReadError };
    return { data: this.observations.get(observationId) ?? null, error: null };
  }

  async findLatestObservation(
    query: LatestObservationQuery,
  ): Promise<AlertStoreResult<ObservationRow>> {
    this.latestQueries.push(query);
    if (this.observationReadError) return { data: null, error: this.observationReadError };

    const cutoff = Date.parse(query.atOrBefore);
    const candidates = [...this.observations.values()]
      .filter(
        (row) =>
          row.property_key === query.propertyKey &&
          row.feature_id === query.featureId &&
          row.source_id === query.sourceKey &&
          Date.parse(row.phenomenon_time) <= cutoff,
      )
      .sort((a, b) => Date.parse(b.phenomenon_time) - Date.parse(a.phenomenon_time));

    return { data: candidates[0] ?? null, error: null };
  }

  async findObservationHistory(
    query: ObservationHistoryQuery,
  ): Promise<AlertStoreResult<ObservationRow[]>> {
    this.historyQueries.push(query);
    if (this.historyError) return { data: null, error: this.historyError };

    const from = Date.parse(query.from);
    const to = Date.parse(query.to);
    const rows = [...this.observations.values()]
      .filter(
        (row) =>
          row.property_key === query.propertyKey &&
          row.feature_id === query.featureId &&
          (query.sourceKey === undefined || row.source_id === query.sourceKey) &&
          Date.parse(row.phenomenon_time) >= from &&
          Date.parse(row.phenomenon_time) <= to,
      )
      .sort((a, b) => Date.parse(a.phenomenon_time) - Date.parse(b.phenomenon_time));

    return { data: rows, error: null };
  }

  async upsertAlertRules(rows: readonly AlertRuleInsert[]): Promise<AlertStoreResult<unknown>> {
    this.ruleUpserts.push([...rows]);
    if (this.ruleError) return { data: null, error: this.ruleError };
    return { data: null, error: null };
  }

  async insertAlertsIgnoringDuplicates(
    rows: readonly AlertInsert[],
  ): Promise<AlertStoreResult<Array<{ id: string }>>> {
    this.alertBatches.push([...rows]);
    if (this.alertError) return { data: null, error: this.alertError };

    const created: Array<{ id: string }> = [];
    for (const row of rows) {
      const key = `${row.observation_id}|${row.rule_id}`;
      if (this.alertKeys.has(key)) continue;
      this.alertKeys.add(key);
      this.alerts.push(row);
      created.push({ id: `alert-${this.alerts.length}` });
    }
    return { data: created, error: null };
  }

  get alertRowCount(): number {
    return this.alerts.length;
  }
}
