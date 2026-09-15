/**
 * BE-5 alert emission port.
 *
 * The physical alert table and its uniqueness constraint are a BE-2 dependency
 * and have not been published, so BE-5 defines the emission contract it needs
 * rather than inventing a table, column set or migration. Once the confirmed
 * schema exists, a Supabase-backed implementation replaces
 * {@link InMemoryAlertSink} behind this same interface and the calculation
 * modules stay unchanged.
 *
 * Duplicate protection is expected to be database-backed, matching the BE-4
 * approach: an upsert against the confirmed constraint, not an application-side
 * "check then insert".
 */

import type { AlertCandidate } from "./domain.ts";

export interface AlertWriteResult {
  /** True when this call created the alert; false when it already existed. */
  readonly created: boolean;
}

export interface AlertSink {
  /**
   * Records one alert candidate.
   *
   * Implementations must be idempotent on {@link AlertCandidate.dedupKey}:
   * emitting the same candidate twice leaves exactly one alert and reports
   * `created: false` the second time.
   */
  emit(candidate: AlertCandidate): Promise<AlertWriteResult>;
}

/**
 * In-memory alert sink.
 *
 * This is a deterministic reference implementation of the required idempotency
 * behavior, used by the module tests. It is not a persistence design and holds
 * no schema assumptions.
 */
export class InMemoryAlertSink implements AlertSink {
  private readonly keys = new Set<string>();
  private readonly stored: AlertCandidate[] = [];

  async emit(candidate: AlertCandidate): Promise<AlertWriteResult> {
    if (this.keys.has(candidate.dedupKey)) return { created: false };
    this.keys.add(candidate.dedupKey);
    this.stored.push(candidate);
    return { created: true };
  }

  /** Alerts recorded so far, in insertion order. */
  get alerts(): readonly AlertCandidate[] {
    return this.stored;
  }
}

export interface AlertEmissionSummary {
  readonly created: number;
  readonly alreadyPresent: number;
}

/** Emits candidates through a sink and summarises created versus existing alerts. */
export async function emitAlerts(
  sink: AlertSink,
  candidates: readonly AlertCandidate[],
): Promise<AlertEmissionSummary> {
  let created = 0;
  let alreadyPresent = 0;

  for (const candidate of candidates) {
    const result = await sink.emit(candidate);
    if (result.created) created += 1;
    else alreadyPresent += 1;
  }

  return { created, alreadyPresent };
}
