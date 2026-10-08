/**
 * BE-4 persistence boundary.
 *
 * Maps schema-independent domain observations onto the confirmed BE-2
 * Migration 1 tables (`scene` and `observation`) and relies on the database
 * uniqueness constraints for idempotency.
 *
 * The Supabase client is supplied through a narrow store port so this module
 * stays free of Edge-runtime imports and remains unit-testable without a live
 * database. `supabase-store.ts` provides the production implementation.
 */

import type {
  DomainObservation,
  IngestionCreditExhaustedResult,
  IngestionFailedResult,
  IngestionNoDataResult,
  IngestionRequest,
  IngestionSuccessResult,
  Phase1Indicator,
} from "./domain.ts";

/** Every terminal BE-4 result shape a persistence run can complete with. */
export type PersistableIngestionResult =
  | IngestionSuccessResult
  | IngestionNoDataResult
  | IngestionFailedResult
  | IngestionCreditExhaustedResult;

/**
 * Confirmed unique key on `public.scene`. Repeated ingestion of the same
 * satellite day resolves to the same scene row instead of inserting another.
 */
export const SCENE_CONFLICT_TARGET = "region_id,source_id,scene_date";

/**
 * Confirmed unique key on `public.observation`. This is the duplicate
 * protection BE-4 must use; there is no separate application-side key.
 */
export const OBSERVATION_CONFLICT_TARGET =
  "property_key,feature_id,source_id,phenomenon_time";

/** Insert shape for `public.scene`, taken from the confirmed Migration 1 DDL. */
export interface SceneInsert {
  region_id: string;
  source_id: string;
  scene_date: string;
  /**
   * Only populated when the provider exposes real scene cloud coverage.
   * Left null otherwise: the prototype `1 - waterFraction` value is not a
   * validated cloud percentage and must not be stored as one.
   */
  cloud_coverage?: number | null;
}

/** Insert shape for `public.observation`, taken from the confirmed Migration 1 DDL. */
export interface ObservationInsert {
  property_key: string;
  feature_id: string;
  source_id: string;
  scene_id: string;
  phenomenon_time: string;
  value: number;
  std_dev?: number | null;
  sample_count?: number | null;
  valid_fraction?: number | null;
}

export interface StoreError {
  message: string;
  code?: string;
  details?: string;
}

export interface StoreResult<T> {
  data: T | null;
  error: StoreError | null;
}

/**
 * Minimal database port used by the persistence adapter. Each method encodes
 * one confirmed schema operation, including its idempotency behavior, so the
 * adapter can be verified without a live Supabase project.
 */
export interface PersistenceStore {
  /** Upsert a scene by {@link SCENE_CONFLICT_TARGET} and return its id. */
  upsertScene(row: SceneInsert): Promise<StoreResult<{ id: string }>>;

  /** Resolve the whole-area feature of interest for a confirmed region id. */
  findWholeAreaFeatureId(regionId: string): Promise<StoreResult<{ id: string }>>;

  /**
   * Insert observations, ignoring rows that already exist under
   * {@link OBSERVATION_CONFLICT_TARGET}. Returns only the rows actually
   * inserted, so the caller can report created and duplicate counts.
   */
  insertObservationsIgnoringDuplicates(
    rows: readonly ObservationInsert[],
  ): Promise<StoreResult<Array<{ id: string }>>>;
}

export interface PersistenceRunHandle {
  readonly opaqueId: string;
}

export interface PersistenceWriteSummary {
  recordsCreated: number;
  duplicatesSkipped: number;
  /**
   * Indicators whose confirmed `observed_property.key` is not configured yet.
   * BE-2 has not published these values, so no observation is written and the
   * gap is reported instead of guessed.
   */
  unresolvedIndicators: Phase1Indicator[];
}

export interface IngestionPersistenceAdapter {
  beginRun(request: IngestionRequest): Promise<PersistenceRunHandle>;
  saveObservations(
    run: PersistenceRunHandle,
    observations: readonly DomainObservation[],
  ): Promise<PersistenceWriteSummary>;
  completeRun(
    run: PersistenceRunHandle,
    result: PersistableIngestionResult,
    summary?: PersistenceWriteSummary,
  ): Promise<void>;
}

/** Base class so the orchestrator can classify every persistence failure at once. */
export class PersistenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PersistenceError";
  }
}

/**
 * Raised when no persistence configuration is available. Keeps ingestion
 * fail-closed instead of silently falling back to a guessed table shape.
 */
export class PersistenceNotConfiguredError extends PersistenceError {
  constructor(message = "BE-4 persistence is not configured") {
    super(message);
    this.name = "PersistenceNotConfiguredError";
  }
}

/** Raised when a confirmed-schema read or write fails. */
export class PersistenceWriteError extends PersistenceError {
  constructor(message: string) {
    super(message);
    this.name = "PersistenceWriteError";
  }
}

/**
 * Raised when the seeded whole-area feature of interest cannot be resolved.
 * Observations must reference a real `feature_of_interest.id`, so the run
 * fails rather than writing an orphaned or invented feature id.
 */
export class MissingFeatureOfInterestError extends PersistenceError {
  constructor(regionId: string) {
    super(`No whole_area feature_of_interest found for region '${regionId}'`);
    this.name = "MissingFeatureOfInterestError";
  }
}

/**
 * Converts an observation interval timestamp into the `scene_date` value.
 * Timestamps are provider UTC instants, so the UTC calendar date is the
 * satellite day and keeps the scene unique key stable across runs.
 */
export function sceneDateFromTimestamp(timestamp: string): string {
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) {
    throw new PersistenceWriteError(
      `Observation interval timestamp is not a valid date: ${timestamp}`,
    );
  }
  return parsed.toISOString().slice(0, 10);
}

function newRunReference(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  return `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface SupabasePersistenceAdapterOptions {
  store: PersistenceStore;
  /**
   * Confirmed `observed_property.key` values keyed by Phase 1 indicator.
   * Omit an entry while BE-2 has not supplied the value; the adapter will
   * report it as unresolved instead of writing a guessed foreign key.
   */
  observedPropertyKeys: Partial<Record<Phase1Indicator, string>>;
}

/**
 * Persists BE-4 results to the confirmed `scene` and `observation` tables.
 *
 * Both writes rely on the confirmed unique constraints rather than an
 * application-side "check then insert" sequence, so overlapping ingestion
 * runs cannot create duplicate scenes or observations.
 *
 * Ingestion-run tracking is intentionally not written: Migration 1 has no
 * run/status structure, and BE-4 must not invent one. The terminal result is
 * retained by `completeRun` (logged and returned to the caller) so it can be
 * connected once the approved ingestion_run design exists.
 */
export class SupabasePersistenceAdapter implements IngestionPersistenceAdapter {
  private readonly store: PersistenceStore;
  private readonly observedPropertyKeys: Partial<Record<Phase1Indicator, string>>;

  constructor(options: SupabasePersistenceAdapterOptions) {
    this.store = options.store;
    this.observedPropertyKeys = options.observedPropertyKeys;
  }

  async beginRun(request: IngestionRequest): Promise<PersistenceRunHandle> {
    const opaqueId = newRunReference();
    console.info("[BE-4] ingestion run started", {
      runReference: opaqueId,
      regionKey: request.regionKey,
      sourceKey: request.sourceKey,
      fromDate: request.fromDate,
      toDate: request.toDate,
    });
    return { opaqueId };
  }

  async saveObservations(
    _run: PersistenceRunHandle,
    observations: readonly DomainObservation[],
  ): Promise<PersistenceWriteSummary> {
    const summary: PersistenceWriteSummary = {
      recordsCreated: 0,
      duplicatesSkipped: 0,
      unresolvedIndicators: [],
    };

    if (observations.length === 0) return summary;

    const featureIds = new Map<string, string>();
    const sceneIds = new Map<string, string>();
    const pending: ObservationInsert[] = [];

    for (const observation of observations) {
      // Resolve the feature of interest before any write so a missing seed
      // row fails the run without leaving a half-persisted scene behind.
      let featureId = featureIds.get(observation.regionKey);
      if (!featureId) {
        featureId = await this.resolveWholeAreaFeatureId(observation.regionKey);
        featureIds.set(observation.regionKey, featureId);
      }

      const sceneDate = sceneDateFromTimestamp(observation.observedFrom);
      const sceneKey = `${observation.regionKey}\u0000${observation.sourceKey}\u0000${sceneDate}`;
      let sceneId = sceneIds.get(sceneKey);
      if (!sceneId) {
        sceneId = await this.upsertScene({
          region_id: observation.regionKey,
          source_id: observation.sourceKey,
          scene_date: sceneDate,
        });
        sceneIds.set(sceneKey, sceneId);
      }

      const propertyKey = this.observedPropertyKeys[observation.indicator];
      if (!propertyKey) {
        if (!summary.unresolvedIndicators.includes(observation.indicator)) {
          summary.unresolvedIndicators.push(observation.indicator);
        }
        continue;
      }

      pending.push({
        property_key: propertyKey,
        feature_id: featureId,
        source_id: observation.sourceKey,
        scene_id: sceneId,
        phenomenon_time: observation.observedFrom,
        value: observation.value,
        // Statistical metadata is stored only when the provider supplied it.
        std_dev: observation.quality.stdDev ?? null,
        sample_count: Math.round(observation.quality.usableSampleCount),
        // Migration 1 has no confirmed denominator for a valid-pixel fraction,
        // so this column is left null rather than derived from water fraction.
        valid_fraction: null,
      });
    }

    if (pending.length === 0) return summary;

    const { data, error } = await this.store.insertObservationsIgnoringDuplicates(pending);
    if (error) {
      throw new PersistenceWriteError(`observation insert failed: ${error.message}`);
    }

    const inserted = data?.length ?? 0;
    summary.recordsCreated = inserted;
    summary.duplicatesSkipped = Math.max(0, pending.length - inserted);
    return summary;
  }

  async completeRun(
    run: PersistenceRunHandle,
    result: PersistableIngestionResult,
    summary?: PersistenceWriteSummary,
  ): Promise<void> {
    console.info("[BE-4] ingestion run outcome retained for the pending run-status design", {
      runReference: run.opaqueId,
      status: result.status,
      recordsProcessed: result.recordsProcessed,
      recordsCreated: summary?.recordsCreated ?? 0,
      duplicatesSkipped: summary?.duplicatesSkipped ?? 0,
      unresolvedIndicators: summary?.unresolvedIndicators ?? [],
      ...(result.status === "no_data" ? { noDataReason: result.noDataReason } : {}),
      ...(result.status === "failed" ? { errorCategory: result.failure.category } : {}),
      ...(result.status === "credit_exhausted"
        ? { reason: result.reason, budgetSnapshot: result.budgetSnapshot }
        : {}),
    });
  }

  private async upsertScene(row: SceneInsert): Promise<string> {
    const { data, error } = await this.store.upsertScene(row);
    if (error) throw new PersistenceWriteError(`scene upsert failed: ${error.message}`);
    if (!data?.id) throw new PersistenceWriteError("scene upsert did not return an id");
    return data.id;
  }

  private async resolveWholeAreaFeatureId(regionId: string): Promise<string> {
    const { data, error } = await this.store.findWholeAreaFeatureId(regionId);
    if (error) {
      throw new PersistenceWriteError(
        `feature_of_interest lookup failed: ${error.message}`,
      );
    }
    if (!data?.id) throw new MissingFeatureOfInterestError(regionId);
    return data.id;
  }
}

/**
 * Fail-closed adapter used when Supabase server configuration is absent.
 * It never writes and never substitutes a guessed table shape.
 */
export class UnconfiguredPersistenceAdapter implements IngestionPersistenceAdapter {
  async beginRun(_request: IngestionRequest): Promise<PersistenceRunHandle> {
    throw new PersistenceNotConfiguredError();
  }

  async saveObservations(
    _run: PersistenceRunHandle,
    _observations: readonly DomainObservation[],
  ): Promise<PersistenceWriteSummary> {
    throw new PersistenceNotConfiguredError();
  }

  async completeRun(
    _run: PersistenceRunHandle,
    _result: PersistableIngestionResult,
    _summary?: PersistenceWriteSummary,
  ): Promise<void> {
    throw new PersistenceNotConfiguredError();
  }
}
