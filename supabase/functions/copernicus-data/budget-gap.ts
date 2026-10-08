/**
 * BE-10 credit exhaustion gap reporting.
 *
 * When the budget is exhausted the run returns `credit_exhausted` and issues no
 * provider call. This module records that honestly: one gap row per affected
 * Phase 1 indicator, carrying the last successful update timestamp and the
 * budget snapshot that caused the gap.
 *
 * It never writes or overwrites an observation. `observation.value` is NOT NULL,
 * so a gap cannot be represented as a zero or a null reading without fabricating
 * data; the gap is its own record instead.
 *
 * Runtime-neutral: the budget store and the latest-observation lookup are both
 * injected ports.
 */

import type { CreditGapRecord } from "./budget-domain.ts";
import type { BudgetStore } from "./budget-store.ts";
import type { Phase1Indicator } from "./domain.ts";

/** Reads the last persisted observation instant for one indicator. */
export interface LatestObservationLookup {
  latestObservedAt(input: {
    regionKey: string;
    sourceKey: string;
    indicator: Phase1Indicator;
  }): Promise<string | null>;
}

export interface CreditExhaustionReport {
  policyId: string;
  /** UTC `YYYY-MM-DD` period the exhaustion belongs to. */
  accountingPeriod: string;
  regionKey: string;
  sourceKey: string;
  indicators: readonly Phase1Indicator[];
  budgetSnapshot: Record<string, unknown>;
  detectedAt: string;
}

/**
 * Persists one credit_exhausted gap per affected indicator.
 *
 * A failed or empty latest-observation lookup records `null` rather than an
 * invented timestamp; the exhaustion event itself is still recorded. Returns the
 * gap rows written so the caller can log them.
 */
export async function persistCreditExhaustionGaps(
  store: BudgetStore,
  latest: LatestObservationLookup,
  report: CreditExhaustionReport,
): Promise<CreditGapRecord[]> {
  const written: CreditGapRecord[] = [];

  for (const indicator of report.indicators) {
    let lastSuccessfulObservedAt: string | null = null;
    try {
      lastSuccessfulObservedAt = await latest.latestObservedAt({
        regionKey: report.regionKey,
        sourceKey: report.sourceKey,
        indicator,
      });
    } catch {
      lastSuccessfulObservedAt = null;
    }

    const gap: CreditGapRecord = {
      policyId: report.policyId,
      accountingPeriod: report.accountingPeriod,
      regionKey: report.regionKey,
      sourceKey: report.sourceKey,
      indicator,
      lastSuccessfulObservedAt,
      budgetSnapshot: report.budgetSnapshot,
      detectedAt: report.detectedAt,
    };

    await store.upsertCreditGap(gap);
    written.push(gap);
  }

  return written;
}
