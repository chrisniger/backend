/**
 * BE-10 migration structural checks.
 *
 * The migration cannot be applied without a live database, but its shape is the
 * contract the stores and guard depend on. These assertions keep the additive
 * tables, the RLS posture, the atomic reservation function and the append-only
 * usage guard from silently disappearing. Whitespace is normalised so the checks
 * describe the SQL, not its formatting.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const MIGRATION_URL = new URL(
  "../../supabase/migrations/20261008120000_be10_credit_budget.sql",
  import.meta.url,
);
const sql = readFileSync(MIGRATION_URL, "utf8").replace(/\s+/g, " ").toLowerCase();

const TABLES = [
  "budget_policy",
  "copernicus_usage",
  "budget_reservation",
  "copernicus_credit_gap",
  "budget_notification",
];

describe("BE-10 migration structure", () => {
  it("creates every BE-10 table additively", () => {
    for (const table of TABLES) {
      expect(sql).toContain(`create table if not exists public.${table}`);
    }
  });

  it("never drops or rewrites an existing table", () => {
    expect(sql).not.toContain("drop table");
    for (const be2Table of ["scene", "observation", "region", "source", "feature_of_interest"]) {
      expect(sql).not.toContain(`alter table public.${be2Table}`);
    }
  });

  it("enables RLS with no policy on every table", () => {
    for (const table of TABLES) {
      expect(sql).toContain(`alter table public.${table} enable row level security`);
    }
    // A create policy would contradict the service-role-only design.
    expect(sql).not.toContain("create policy");
  });

  it("defines unique keys for dedup, replay and gap identity", () => {
    expect(sql).toContain("request_id text not null unique");
    expect(sql).toContain("dedup_key text not null unique");
    expect(sql).toContain(
      "unique (policy_id, accounting_period, region_key, source_key, indicator)",
    );
  });

  it("enforces the currently supported measurement unit and period", () => {
    expect(sql).toContain("check (measurement_unit in ('request_count'))");
    expect(sql).toContain("check (period in ('utc_day'))");
  });

  it("makes the reservation atomic with a policy row lock", () => {
    expect(sql).toContain("create or replace function public.reserve_budget");
    expect(sql).toContain("for update");
    expect(sql).toContain("state in ('reserved', 'consumed')");
  });

  it("reconciles only from the reserved state", () => {
    expect(sql).toContain("create or replace function public.reconcile_budget");
    // The OUT column `state` collides with `budget_reservation.state`, so the
    // table is aliased and the state predicate is qualified.
    expect(sql).toContain("where r.request_id = p_request_id and r.state = 'reserved'");
  });

  it("has exactly two SECURITY DEFINER functions", () => {
    // The definition form, so the count is not inflated by the comment that
    // describes the two functions.
    const matches = sql.match(/security definer set search_path/g) ?? [];
    expect(matches).toHaveLength(2);
  });

  it("keeps usage history append-only", () => {
    expect(sql).toContain("copernicus_usage is append-only");
    expect(sql).toContain("before update or delete on public.copernicus_usage");
  });

  it("seeds one conservative dev/test placeholder policy", () => {
    expect(sql).toContain("'dev-test-placeholder'");
    expect(sql).toContain("on conflict (name) do nothing");
    expect(sql).toContain("10");
  });
});
