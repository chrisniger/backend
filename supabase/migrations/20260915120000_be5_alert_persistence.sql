-- ===========================================================================
-- BE-5 V1 alert persistence — PROPOSED MIGRATION, NOT DEPLOYED
-- ===========================================================================
--
-- Workstream : BE-5 — Baseline & Alert Logic
-- Status     : PROPOSED for review. This file has NOT been applied to any
--              Supabase project (production or development).
-- Authority  : docs/BE-5_BASELINE_AND_ALERT_V1.md §8, §9, §12, §13
-- Contract   : docs/BE-5_ALERT_PERSISTENCE_V1.md
--
-- Creates the minimal normalized V1 storage needed by BE-5:
--
--   public.alert_rule   configured alert rules (the rule catalogue)
--   public.alert        one row per alert that fired
--
-- Duplicate-alert protection is database-enforced on (observation_id,
-- rule_id), preserving the V1 identity exactly. This mirrors the BE-4
-- approach: an insert that ignores duplicates against a confirmed unique
-- constraint, never an application-side "check then insert".
--
-- Read path: alerts are NOT read directly from a browser. The intended
-- architecture is BE-5 -> Supabase -> BE-6 Dashboard API -> FE-3, so this
-- migration deliberately adds no browser-facing RLS policy (see the RLS
-- section below).
--
-- Deliberately NOT part of this migration:
--
--   * public.baseline_cache      — legacy prototype storage. Not modified,
--                                  not migrated, not read, not dropped.
--   * a normalized baseline table — V1 calculates baselines on demand from
--                                  historical `observation` rows. See the
--                                  contract document for that decision.
--   * public.observation / scene / region / source / feature_of_interest /
--     observed_property            — BE-2 Migration 1 objects, referenced
--                                  read-only by foreign key.
--   * any ingestion-run/status structure — that remains BE-2 Migration 2.
--
-- Ownership: this is a *new* BE-5 migration, not a reconstruction of any BE-2
-- migration. The baseline and alert design is owned and defined by the BE-5
-- workstream; the authoritative BE-2 Migration 1 tables are referenced
-- read-only and must not be recreated from documentation.
--
-- Apply only after shared database migration review / dev-test validation, and
-- only against a development or test project. Never against production.
-- ===========================================================================

begin;

-- ---------------------------------------------------------------------------
-- alert_rule — the configured rule catalogue
-- ---------------------------------------------------------------------------
--
-- `id` is the rule's stable identifier as configured in code
-- (for example `turbidity-v1-high`), not a generated surrogate key. Keeping
-- the configured identifier as the primary key means `alert.rule_id` points at
-- exactly the rule that fired with no translation table, and re-running the
-- rule sync is a plain idempotent upsert on `id`.
--
-- `indicator` stores the BE-5 indicator identity (turbidity / chlorophyll /
-- water_extent). The mapping from that identity to the confirmed
-- `observed_property.key` values (ndti / ndci / ndwi) stays in BE-4
-- configuration. Storing it here would duplicate reference data without
-- improving the rule catalogue.

create table if not exists public.alert_rule (
    id          text primary key,
    indicator   text not null,
    operator    text not null,
    threshold   numeric not null,
    severity    text not null,
    enabled     boolean not null default true,
    description text,
    created_at  timestamptz not null default now(),
    --
    -- No `updated_at` column: nothing in V1 maintains one. The rule catalogue
    -- is re-synced from configuration on every evaluation, so a timestamp that
    -- moved on each run would be meaningless, and keeping it fresh would need
    -- a trigger this migration deliberately avoids.
    constraint alert_rule_indicator_check
        check (indicator in ('turbidity', 'chlorophyll', 'water_extent')),
    constraint alert_rule_operator_check
        check (operator in ('deviation_above', 'deviation_below', 'absolute_deviation_above')),
    constraint alert_rule_severity_check
        check (severity in ('low', 'moderate', 'high'))
);

comment on table public.alert_rule is
    'BE-5 V1 alert rules. `id` is the configured rule identifier, so alert.rule_id references the rule that fired directly.';
comment on column public.alert_rule.indicator is
    'BE-5 Phase 1 indicator identity. The observed_property.key mapping is owned by BE-4 configuration and is intentionally not duplicated here.';
comment on column public.alert_rule.threshold is
    'Deviation-score threshold. V1 engineering defaults are 2.0 (moderate) and 3.0 (high); these are pilot thresholds, not calibrated environmental limits.';

-- ---------------------------------------------------------------------------
-- alert — one row per alert that fired
-- ---------------------------------------------------------------------------
--
-- The measurement snapshot columns are deliberate: an alert is point-in-time
-- evidence of what the engine compared and what it concluded. Recomputing them
-- later from a moving 90-day baseline would not reproduce the original
-- decision.
--
-- `observed_at` mirrors `observation.phenomenon_time` for query convenience;
-- `observation_id` remains the authoritative link.

create table if not exists public.alert (
    id              uuid primary key default gen_random_uuid(),
    observation_id  uuid not null references public.observation(id) on delete cascade,
    rule_id         text not null references public.alert_rule(id) on delete restrict,
    feature_id      uuid not null references public.feature_of_interest(id),
    indicator       text not null,
    severity        text not null,
    current_value   numeric not null,
    baseline_value  numeric not null,
    deviation_score numeric not null,
    observed_at     timestamptz not null,
    message         text not null,
    created_at      timestamptz not null default now(),
    constraint alert_indicator_check
        check (indicator in ('turbidity', 'chlorophyll', 'water_extent')),
    constraint alert_severity_check
        check (severity in ('low', 'moderate', 'high')),
    --
    -- The BE-5 V1 duplicate-alert identity. This is the constraint that makes
    -- "exactly one alert for the same observation/rule" a database guarantee
    -- rather than an application convention.
    constraint alert_observation_rule_key unique (observation_id, rule_id)
);

comment on table public.alert is
    'BE-5 V1 alerts. Duplicate protection is enforced by alert_observation_rule_key on (observation_id, rule_id).';
comment on constraint alert_observation_rule_key on public.alert is
    'BE-5 V1 identity: evaluating the same observation against the same rule again must not create a second alert.';

-- Supports the BE-6 Dashboard API read of a feature's alerts, newest first.
create index if not exists alert_feature_observed_idx
    on public.alert (feature_id, observed_at desc);

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------
--
-- RLS is enabled on both tables with NO policy attached, and that is the
-- intended secure state rather than a placeholder.
--
-- The architecture is BE-5 -> Supabase -> BE-6 Dashboard API -> FE-3. Alerts
-- are read by the BE-6 API using the server-side service role, which bypasses
-- RLS. FE-3 must never query the alert tables from the browser, so no
-- authenticated/anonymous read policy is introduced here: adding one would
-- create exactly the browser-side database dependency this design avoids.
--
-- With RLS on and no policy, anon and authenticated roles can read nothing from
-- either table even though Supabase's default grants exist. Any future
-- broadened read access must be a deliberate, reviewed change.

alter table public.alert_rule enable row level security;
alter table public.alert enable row level security;

commit;

-- ===========================================================================
-- Verification queries for the review / development environment
-- ===========================================================================
--
-- 1. Tables and the duplicate-protection constraint exist:
--
--    select conname, contype
--    from pg_constraint
--    where conrelid = 'public.alert'::regclass
--    order by conname;
--
-- 2. RLS is enabled and no policy is attached, by design:
--
--    select relname, relrowsecurity
--    from pg_class
--    where relname in ('alert', 'alert_rule');
--    -- both must report relrowsecurity = true
--
--    select tablename, policyname from pg_policies
--    where tablename in ('alert', 'alert_rule');
--    -- must return no rows
--
-- 2b. An anonymous role cannot read the tables:
--
--    set role anon;
--    select count(*) from public.alert;   -- must fail: permission denied
--    reset role;
--
-- 3. A second identical alert is rejected by the database itself:
--
--    insert into public.alert
--      (observation_id, rule_id, feature_id, indicator, severity,
--       current_value, baseline_value, deviation_score, observed_at, message)
--    values
--      (:observation_id, 'turbidity-v1-high', :feature_id, 'turbidity', 'high',
--       25, 14, 3.89, now(), 'duplicate-protection probe');
--    -- Re-run the identical statement: it must fail with a unique violation
--    -- on alert_observation_rule_key (SQLSTATE 23505).
--
-- 4. The legacy prototype table is untouched:
--
--    select count(*) from public.baseline_cache;
-- ===========================================================================
