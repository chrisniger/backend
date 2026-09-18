/**
 * BE-5 alert persistence boundary.
 *
 * Maps the schema-independent {@link AlertCandidate} onto the proposed
 * normalized V1 alert tables (`alert_rule` and `alert`) defined in
 * `supabase/migrations/20260915120000_be5_alert_persistence.sql` and described
 * in `docs/BE-5_ALERT_PERSISTENCE_V1.md`.
 *
 * The database client is supplied through a narrow store port so this module
 * stays free of Edge-runtime imports and remains unit-testable without a live
 * database. `supabase-alert-store.ts` provides the production implementation.
 *
 * Duplicate protection relies on the proposed unique constraint exactly as
 * BE-4 relies on the confirmed Migration 1 constraints: an insert that ignores
 * duplicates, never an application-side "check then insert". Until that
 * migration is reviewed and applied, this adapter cannot run against a live
 * project — the calculation and rule layer does not depend on it.
 */

import type { AlertCandidate, AlertRule } from "./domain.ts";
import type { AlertSink, AlertWriteResult } from "./alerts.ts";

/**
 * The BE-5 V1 duplicate-alert identity, matching
 * `alert_observation_rule_key` in the proposed migration.
 */
export const ALERT_CONFLICT_TARGET = "observation_id,rule_id";

/** `alert_rule.id` is the configured rule identifier, so the sync upserts on it. */
export const ALERT_RULE_CONFLICT_TARGET = "id";

export interface AlertStoreError {
  message: string;
  code?: string;
  details?: string;
}

export interface AlertStoreResult<T> {
  data: T | null;
  error: AlertStoreError | null;
}

/** Insert shape for the proposed `public.alert_rule`. */
export interface AlertRuleInsert {
  id: string;
  indicator: string;
  operator: string;
  threshold: number;
  severity: string;
  enabled: boolean;
  description: string | null;
}

/** Insert shape for the proposed `public.alert`. */
export interface AlertInsert {
  observation_id: string;
  rule_id: string;
  feature_id: string;
  indicator: string;
  severity: string;
  current_value: number;
  baseline_value: number;
  deviation_score: number;
  observed_at: string;
  message: string;
}

/**
 * A persisted BE-4 observation, read back for baseline calculation.
 *
 * Only confirmed Migration 1 columns are selected. `value` is Postgres
 * `NUMERIC`, which PostgREST may return as a string, so callers convert it
 * explicitly and reject non-finite results rather than coercing silently.
 */
export interface ObservationRow {
  id: string;
  property_key: string;
  feature_id: string;
  source_id: string;
  phenomenon_time: string;
  value: number | string;
}

export interface LatestObservationQuery {
  propertyKey: string;
  featureId: string;
  /** Current-observation selection is source-aware. */
  sourceKey: string;
  atOrBefore: string;
}

export interface ObservationHistoryQuery {
  propertyKey: string;
  featureId: string;
  from: string;
  to: string;
  /**
   * Optional source filter. Omitted deliberately preserves the established
   * BE-5 baseline scope of property/indicator + feature/zone.
   */
  sourceKey?: string;
}

/**
 * Minimal database port for BE-5 alert persistence and observation loading.
 *
 * Each method encodes one schema operation, including its idempotency
 * behavior, so the adapter and the alert run can be verified without a live
 * Supabase project.
 */
export interface AlertStore {
  /** Resolve the whole-area feature of interest for a confirmed region id. */
  findWholeAreaFeatureId(regionId: string): Promise<AlertStoreResult<{ id: string }>>;

  /** Load one persisted observation by its identifier. */
  findObservationById(observationId: string): Promise<AlertStoreResult<ObservationRow>>;

  /** Load the most recent observation at or before an instant. */
  findLatestObservation(query: LatestObservationQuery): Promise<AlertStoreResult<ObservationRow>>;

  /** Load the observations inside a half-open evaluation window, oldest first. */
  findObservationHistory(
    query: ObservationHistoryQuery,
  ): Promise<AlertStoreResult<ObservationRow[]>>;

  /** Upsert the configured alert rules, keyed by the configured rule id. */
  upsertAlertRules(rows: readonly AlertRuleInsert[]): Promise<AlertStoreResult<unknown>>;

  /**
   * Insert alerts, ignoring rows that already exist under
   * {@link ALERT_CONFLICT_TARGET}. Returns only the rows actually inserted, so
   * the caller can distinguish a first alert from a duplicate without a second
   * query.
   */
  insertAlertsIgnoringDuplicates(
    rows: readonly AlertInsert[],
  ): Promise<AlertStoreResult<Array<{ id: string }>>>;
}

/** Base class so the run boundary can classify alert-persistence failures at once. */
export class AlertPersistenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlertPersistenceError";
  }
}

/** Maps a configured rule onto the proposed `alert_rule` insert shape. */
export function alertRuleInsertFrom(rule: AlertRule): AlertRuleInsert {
  return {
    id: rule.ruleId,
    indicator: rule.indicator,
    operator: rule.operator,
    threshold: rule.threshold,
    severity: rule.severity,
    enabled: rule.enabled,
    description: rule.description ?? null,
  };
}

/**
 * Maps an alert candidate onto the proposed `alert` insert shape.
 *
 * The snapshot columns are the values the engine actually compared, so the
 * persisted alert reproduces the decision even after the baseline window moves
 * on.
 */
export function alertInsertFrom(candidate: AlertCandidate): AlertInsert {
  return {
    observation_id: candidate.observationId,
    rule_id: candidate.ruleId,
    feature_id: candidate.featureId,
    indicator: candidate.indicator,
    severity: candidate.severity,
    current_value: candidate.currentValue,
    baseline_value: candidate.baselineValue,
    deviation_score: candidate.deviationScore,
    observed_at: candidate.observedAt,
    message: candidate.message,
  };
}

/**
 * Persists BE-5 alerts against the proposed V1 contract.
 *
 * `emit` maps one candidate onto `alert` and inserts it with duplicate
 * resolution set to ignore. The database decides whether the alert is new, so
 * concurrent or repeated evaluation of the same observation/rule pair cannot
 * create a second row.
 */
export class SupabaseAlertSink implements AlertSink {
  private readonly store: AlertStore;

  constructor(store: AlertStore) {
    this.store = store;
  }

  async emit(candidate: AlertCandidate): Promise<AlertWriteResult> {
    const { data, error } = await this.store.insertAlertsIgnoringDuplicates([
      alertInsertFrom(candidate),
    ]);

    if (error) {
      throw new AlertPersistenceError(`alert insert failed: ${error.message}`);
    }

    // PostgREST returns only the inserted rows, so an empty result is the
    // database reporting "this alert already existed".
    return { created: (data?.length ?? 0) > 0 };
  }

  /**
   * Syncs the configured rules into `alert_rule`.
   *
   * `alert.rule_id` is a foreign key, so the catalogue must exist before any
   * alert can be written. The upsert is keyed on the configured rule id, which
   * makes this safe to run on every evaluation.
   */
  async syncRules(rules: readonly AlertRule[]): Promise<number> {
    if (rules.length === 0) return 0;

    const { error } = await this.store.upsertAlertRules(rules.map(alertRuleInsertFrom));
    if (error) {
      throw new AlertPersistenceError(`alert_rule upsert failed: ${error.message}`);
    }

    return rules.length;
  }
}
