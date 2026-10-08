/**
 * Supabase read-only credit-status reader for BE-6.
 *
 * Reports the active budget period, the committed allowance, and which Phase 1
 * indicators have a recorded credit_exhausted gap, so the dashboard can show
 * honest freshness instead of inferring a reason from observation age.
 *
 * Read-only and server-side (service role). It never writes and never fabricates
 * a reading. A missing budget migration surfaces as a reader error, which the
 * dashboard service degrades to "no credit status" rather than failing the read.
 */

import { createClient } from "npm:@supabase/supabase-js@2";
import { isPhase1PropertyKey, type CreditStatus, type CreditStatusReader } from "./domain.ts";

/** UTC `YYYY-MM-DD` period of an ISO instant. */
function accountingPeriodOf(now: string): string {
  return now.slice(0, 10);
}

export function createSupabaseCreditStatusReader(
  url: string,
  serviceRoleKey: string,
): CreditStatusReader {
  const client = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return {
    async currentStatus(now: string): Promise<CreditStatus | null> {
      const { data: policy, error: policyError } = await client
        .from("budget_policy")
        .select("id,limit_value")
        .eq("active", true)
        .lte("effective_from", now)
        .order("effective_from", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (policyError) throw new Error(`budget policy lookup failed: ${policyError.message}`);
      if (!policy?.id) return null;

      const policyId = String(policy.id);
      const limitValue = Number(policy.limit_value);
      const accountingPeriod = accountingPeriodOf(now);

      const [reservations, gaps] = await Promise.all([
        client
          .from("budget_reservation")
          .select("reserved_units")
          .eq("policy_id", policyId)
          .eq("accounting_period", accountingPeriod)
          .in("state", ["reserved", "consumed"]),
        client
          .from("copernicus_credit_gap")
          .select("indicator")
          .eq("policy_id", policyId)
          .eq("accounting_period", accountingPeriod),
      ]);
      if (reservations.error) throw new Error(`budget reservation read failed: ${reservations.error.message}`);
      if (gaps.error) throw new Error(`credit gap read failed: ${gaps.error.message}`);

      let committedUnits = 0;
      for (const row of Array.isArray(reservations.data) ? reservations.data : []) {
        const value = Number((row as Record<string, unknown>).reserved_units);
        if (Number.isFinite(value)) committedUnits += value;
      }

      const exhaustedIndicators = (Array.isArray(gaps.data) ? gaps.data : [])
        .map((row) => String((row as Record<string, unknown>).indicator))
        .filter(isPhase1PropertyKey);

      return {
        policyId,
        accountingPeriod,
        limitValue,
        committedUnits,
        usagePercent: limitValue > 0 ? (committedUnits / limitValue) * 100 : 0,
        exhaustedIndicators,
      };
    },
  };
}
