-- ===========================================================================
-- BE-10 credit budget management — PROPOSED MIGRATION, NOT DEPLOYED
-- ===========================================================================
--
-- Workstream : BE-10 — Copernicus Credit Budget Management
-- Status     : PROPOSED for review. This file has NOT been applied to any
--              Supabase project (production or development).
-- Authority  : docs/BE-10_DESIGN.md (Phase 1 design), PRD
--              docs/Copernicus_Credit_Budget_Management_PRD_BE-10.docx
--
-- Adds the minimum storage BE-10 needs to sit inside the existing BE-4
-- ingestion path without redesigning anything else:
--
--   public.budget_policy          runtime-editable ceiling (AC2)
--   public.copernicus_usage       append-only per-attempt usage history (AC1)
--   public.budget_reservation     atomic pre-call capacity reservations
--   public.copernicus_credit_gap  explicit credit_exhausted gaps (AC3)
--   public.budget_notification    notification delivery / dedup state (AC5)
--
-- plus two SECURITY DEFINER functions that make the allowance check atomic
-- across overlapping Edge Function instances:
--
--   public.reserve_budget(...)     lock the policy row, then grant or deny
--   public.reconcile_budget(...)   move a reservation to consumed/released
--
-- Deliberately NOT part of this migration:
--
--   * BE-2 Migration 1 objects (region/source/feature_of_interest/
--     observed_property/scene/observation) — referenced read-only, never
--     recreated. No observation is written to represent a budget gap, because
--     observation.value is NOT NULL and a zero/NULL would be fabricated data.
--   * a general-purpose ingestion-run schema         — remains BE-2 Migration 2.
--   * BE-4/BE-5 scientific logic                      — unchanged.
--   * an external notification channel                — none is approved; the
--     notifier stays behind a port.
--
-- Measurement unit: the CDSE Statistical API does not return a per-call cost,
-- so the only honest local signal is request count. `measurement_unit` is
-- constrained to the currently supported unit; adding PU or currency later is a
-- reviewable schema change, not a silent reinterpretation. Request count is a
-- provisional guard, never an authoritative credit cost.
--
-- Apply only after shared database migration review / dev-test validation, and
-- only against a development or test project. Never against production.
-- ===========================================================================

begin;

-- ---------------------------------------------------------------------------
-- budget_policy — the configurable ceiling
-- ---------------------------------------------------------------------------
--
-- The PRD requires the ceiling to change without an application redeploy. A
-- Supabase Edge Function secret only changes by redeploying, so the value lives
-- here as data instead. "The active policy" is the newest `active` row whose
-- `effective_from` has passed.

create table if not exists public.budget_policy (
    id               uuid primary key default gen_random_uuid(),
    name             text not null unique,
    measurement_unit text not null default 'request_count',
    period           text not null default 'utc_day',
    limit_value      numeric not null,
    active           boolean not null default true,
    effective_from   timestamptz not null default now(),
    notes            text,
    created_at       timestamptz not null default now(),
    updated_at       timestamptz not null default now(),
    constraint budget_policy_unit_check
        check (measurement_unit in ('request_count')),
    constraint budget_policy_period_check
        check (period in ('utc_day')),
    constraint budget_policy_limit_check
        check (limit_value > 0)
);

comment on table public.budget_policy is
    'BE-10 configurable budget ceiling. Active policy is the newest active row with effective_from <= now(); editing it is a data change, not a code deploy.';
comment on column public.budget_policy.measurement_unit is
    'Provisional measurement unit. Currently only request_count is supported because the CDSE Statistical API returns no per-call cost.';
comment on column public.budget_policy.limit_value is
    'Ceiling for one accounting period. For utc_day this is the maximum units that may be reserved in a single UTC day.';

-- Keeps updated_at accurate without adding a maintained column nothing touches.
create or replace function public.be10_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at := now();
    return new;
end;
$$;

drop trigger if exists budget_policy_touch_updated_at on public.budget_policy;
create trigger budget_policy_touch_updated_at
    before update on public.budget_policy
    for each row execute function public.be10_touch_updated_at();

-- ---------------------------------------------------------------------------
-- copernicus_usage — append-only per-attempt history
-- ---------------------------------------------------------------------------
--
-- One row per Statistical API attempt, written once the outcome is known, so
-- daily usage can be reconstructed after the fact. A timeout/transport failure
-- is recorded as its own row: an ambiguous attempt must never be silently
-- erased. No credential, token or Authorization header is ever stored here.

create table if not exists public.copernicus_usage (
    id                     uuid primary key default gen_random_uuid(),
    occurred_at            timestamptz not null default now(),
    accounting_period      date not null,
    policy_id              uuid references public.budget_policy(id) on delete restrict,
    reservation_id         uuid,
    request_id             text not null unique,
    region_key             text not null,
    source_key             text not null,
    polygon_ref            text,
    geometry_snapshot      jsonb,
    outcome                text not null,
    http_status            smallint,
    request_bytes          integer,
    response_bytes         integer,
    provider_reported_cost numeric,
    cost_unit              text,
    cost_provenance        text,
    reserved_units         numeric not null default 0,
    consumed_units         numeric not null default 0,
    failure_class          text,
    run_reference          text,
    constraint copernicus_usage_outcome_check
        check (outcome in ('success', 'non_2xx', 'not_attempted', 'timeout', 'transport_error', 'uncertain')),
    constraint copernicus_usage_nonneg
        check (reserved_units >= 0 and consumed_units >= 0),
    constraint copernicus_usage_sizes
        check (
            (request_bytes is null or request_bytes >= 0) and
            (response_bytes is null or response_bytes >= 0)
        ),
    constraint copernicus_usage_http_status
        check (http_status is null or (http_status between 100 and 599)),
    constraint copernicus_usage_cost
        check (provider_reported_cost is null or provider_reported_cost >= 0)
);

comment on table public.copernicus_usage is
    'BE-10 append-only Statistical API attempt history. request_id is unique; a timeout or transport failure still gets a row so no possibly-billable attempt is lost.';
comment on column public.copernicus_usage.geometry_snapshot is
    'Immutable request geometry (for example the queried bbox) so the request can be reconstructed without re-reading current reference data.';
comment on column public.copernicus_usage.provider_reported_cost is
    'Nullable because the CDSE Statistical API does not return a per-call cost. cost_unit/cost_provenance record where any value came from.';

create index if not exists copernicus_usage_period_idx
    on public.copernicus_usage (accounting_period, policy_id);
create index if not exists copernicus_usage_policy_request_idx
    on public.copernicus_usage (policy_id, request_id);

-- Append-only enforced in the database, not just by convention. Service role
-- can still drop the trigger, so this is defence in depth on top of the rules.
create or replace function public.be10_block_usage_mutation()
returns trigger
language plpgsql
as $$
begin
    raise exception 'copernicus_usage is append-only; % is not permitted', tg_op;
end;
$$;

drop trigger if exists copernicus_usage_append_only on public.copernicus_usage;
create trigger copernicus_usage_append_only
    before update or delete on public.copernicus_usage
    for each row execute function public.be10_block_usage_mutation();

-- ---------------------------------------------------------------------------
-- budget_reservation — the live capacity counter
-- ---------------------------------------------------------------------------
--
-- The counter is the sum of reserved_units over rows in state reserved or
-- consumed for a policy and accounting period. A released row is excluded.
-- This survives a crashed Edge Function: a reservation that is never
-- reconciled keeps consuming capacity, which is the conservative behaviour the
-- PRD asks for when a provider outcome is uncertain.

create table if not exists public.budget_reservation (
    id                uuid primary key default gen_random_uuid(),
    request_id        text not null unique,
    policy_id         uuid not null references public.budget_policy(id) on delete restrict,
    accounting_period date not null,
    reserved_units    numeric not null,
    state             text not null default 'reserved',
    created_at        timestamptz not null default now(),
    reconciled_at     timestamptz,
    expires_at        timestamptz,
    constraint budget_reservation_state_check
        check (state in ('reserved', 'consumed', 'released')),
    constraint budget_reservation_units_check
        check (reserved_units > 0)
);

comment on table public.budget_reservation is
    'BE-10 atomic capacity reservations. The period counter is sum(reserved_units) where state in (reserved, consumed); released reservations do not count.';

create index if not exists budget_reservation_counter_idx
    on public.budget_reservation (policy_id, accounting_period, state);

-- ---------------------------------------------------------------------------
-- copernicus_credit_gap — explicit credit_exhausted gaps
-- ---------------------------------------------------------------------------
--
-- One row per affected indicator per accounting period when the budget is
-- exhausted. It records the gap and the last successful update timestamp; it
-- never fabricates an observation.

create table if not exists public.copernicus_credit_gap (
    id                          uuid primary key default gen_random_uuid(),
    policy_id                   uuid not null references public.budget_policy(id) on delete restrict,
    accounting_period           date not null,
    region_key                  text not null,
    source_key                  text not null,
    indicator                   text not null,
    gap_reason                  text not null default 'credit_exhausted',
    last_successful_observed_at timestamptz,
    budget_snapshot             jsonb,
    detected_at                 timestamptz not null default now(),
    constraint copernicus_credit_gap_reason_check
        check (gap_reason = 'credit_exhausted'),
    constraint copernicus_credit_gap_indicator_check
        check (indicator in ('ndti', 'ndci', 'ndwi')),
    constraint copernicus_credit_gap_key
        unique (policy_id, accounting_period, region_key, source_key, indicator)
);

comment on table public.copernicus_credit_gap is
    'BE-10 credit_exhausted gaps, one per affected indicator and accounting period. Distinguishes an exhausted-budget gap from cloud/no-data and provider failure.';

-- ---------------------------------------------------------------------------
-- budget_notification — delivery and dedup state
-- ---------------------------------------------------------------------------
--
-- Both notification kinds live here so duplicate suppression is a database
-- guarantee: dedup_key is unique, and an insert that ignores duplicates reports
-- whether this process created the row (and therefore owns delivery). Payload is
-- already-redacted safe context; no recipient address is invented by the schema.

create table if not exists public.budget_notification (
    id                uuid primary key default gen_random_uuid(),
    dedup_key         text not null unique,
    policy_id         uuid not null references public.budget_policy(id) on delete restrict,
    accounting_period date not null,
    notification_kind text not null,
    threshold         numeric not null,
    payload           jsonb not null,
    status            text not null default 'pending',
    attempts          integer not null default 0,
    created_at        timestamptz not null default now(),
    delivered_at      timestamptz,
    last_error        text,
    constraint budget_notification_kind_check
        check (notification_kind in ('admin_threshold', 'user_stale_data')),
    constraint budget_notification_status_check
        check (status in ('pending', 'delivered', 'failed')),
    constraint budget_notification_threshold_check
        check (threshold >= 0 and threshold <= 100),
    constraint budget_notification_attempts_check
        check (attempts >= 0)
);

comment on table public.budget_notification is
    'BE-10 notification delivery/dedup state. dedup_key uniquely identifies one threshold within one accounting period, so repeated runs cannot create an alert storm.';

create index if not exists budget_notification_period_idx
    on public.budget_notification (policy_id, accounting_period);

-- ---------------------------------------------------------------------------
-- reserve_budget — atomic pre-call reservation
-- ---------------------------------------------------------------------------
--
-- The concurrency guarantee: every reserve for one policy takes a row lock on
-- that policy before it reads the counter and inserts. Overlapping manual BE-4
-- and scheduled DO-3 executions therefore serialize here and cannot jointly
-- exceed the ceiling. The caller must call this before issuing a chargeable
-- request and reconcile_budget afterwards.
--
-- Returns one row so it can be consumed through PostgREST `rpc`:
--   granted          - true when capacity was reserved
--   denial_reason    - 'exhausted' | 'not_configured' when granted is false
--   used_units       - committed counter after this call
--   remaining_units  - max(limit - used, 0)
--   resets_at        - next UTC midnight (period boundary)

create or replace function public.reserve_budget(
    p_request_id     text,
    p_reserved_units numeric,
    p_now            timestamptz default now(),
    p_policy_id      uuid default null
)
returns table (
    granted           boolean,
    denial_reason     text,
    reservation_id    uuid,
    policy_id         uuid,
    accounting_period date,
    limit_value       numeric,
    used_units        numeric,
    remaining_units   numeric,
    resets_at         timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
    v_policy   public.budget_policy%rowtype;
    v_period   date;
    v_resets   timestamptz;
    v_used     numeric;
    v_existing public.budget_reservation%rowtype;
    v_res      public.budget_reservation%rowtype;
begin
    if p_request_id is null or length(trim(p_request_id)) = 0 then
        raise exception 'p_request_id is required';
    end if;
    if p_reserved_units is null or p_reserved_units <= 0 then
        raise exception 'p_reserved_units must be greater than zero';
    end if;

    -- Critical section: lock the policy row so concurrent reservations queue.
    if p_policy_id is not null then
        select * into v_policy
        from public.budget_policy
        where id = p_policy_id
        for update;
    else
        select * into v_policy
        from public.budget_policy
        where active and effective_from <= p_now
        order by effective_from desc
        limit 1
        for update;
    end if;

    if not found then
        return query select
            false, 'not_configured', null::uuid, null::uuid, null::date,
            null::numeric, null::numeric, null::numeric, null::timestamptz;
        return;
    end if;

    v_period := (p_now at time zone 'UTC')::date;
    v_resets := (v_period::timestamp at time zone 'UTC') + interval '1 day';

    -- Idempotent replay: the same request id must not reserve twice.
    select * into v_existing
    from public.budget_reservation
    where request_id = p_request_id;

    if found then
        select coalesce(sum(r.reserved_units), 0) into v_used
        from public.budget_reservation r
        where r.policy_id = v_policy.id
          and r.accounting_period = v_period
          and r.state in ('reserved', 'consumed');

        return query select
            true, null::text, v_existing.id, v_policy.id, v_period,
            v_policy.limit_value, v_used,
            greatest(v_policy.limit_value - v_used, 0), v_resets;
        return;
    end if;

    select coalesce(sum(r.reserved_units), 0) into v_used
    from public.budget_reservation r
    where r.policy_id = v_policy.id
      and r.accounting_period = v_period
      and r.state in ('reserved', 'consumed');

    if v_used + p_reserved_units > v_policy.limit_value then
        return query select
            false, 'exhausted', null::uuid, v_policy.id, v_period,
            v_policy.limit_value, v_used,
            greatest(v_policy.limit_value - v_used, 0), v_resets;
        return;
    end if;

    insert into public.budget_reservation
        (request_id, policy_id, accounting_period, reserved_units, state)
    values
        (p_request_id, v_policy.id, v_period, p_reserved_units, 'reserved')
    returning * into v_res;

    return query select
        true, null::text, v_res.id, v_policy.id, v_period,
        v_policy.limit_value, v_used + p_reserved_units,
        greatest(v_policy.limit_value - (v_used + p_reserved_units), 0), v_resets;
end;
$$;

-- ---------------------------------------------------------------------------
-- reconcile_budget — settle a reservation after the attempt
-- ---------------------------------------------------------------------------
--
-- 'consumed' keeps the capacity committed (a 2XX success); 'released' returns
-- it (a definitive non-2XX rejection). A timeout/transport failure is NOT
-- reconciled here: the caller leaves the reservation as reserved so an
-- ambiguous outcome keeps consuming capacity. The transition is only allowed
-- from 'reserved', so a double call cannot release the same capacity twice.

create or replace function public.reconcile_budget(
    p_request_id text,
    p_state      text,
    p_now        timestamptz default now()
)
returns table (reservation_id uuid, state text)
language plpgsql
security definer
set search_path = public
as $$
declare
    v_res public.budget_reservation%rowtype;
begin
    if p_state not in ('consumed', 'released') then
        raise exception 'p_state must be consumed or released';
    end if;

    -- Alias the table: the OUT column `state` (RETURNS TABLE) collides with
    -- `budget_reservation.state` in the WHERE clause, so it must be qualified.
    update public.budget_reservation r
    set state = p_state, reconciled_at = p_now
    where r.request_id = p_request_id and r.state = 'reserved'
    returning * into v_res;

    if not found then
        select * into v_res
        from public.budget_reservation
        where request_id = p_request_id;

        if not found then
            raise exception 'no reservation for request id %', p_request_id;
        end if;
        -- Already reconciled: return the settled state without changing it.
    end if;

    return query select v_res.id, v_res.state;
end;
$$;

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------
--
-- RLS is enabled on every BE-10 table with NO policy attached, matching the
-- BE-5 pattern and the architecture (BE-4 -> Supabase -> BE-6 -> frontend).
-- The service role used by the Edge Functions bypasses RLS; anon/authenticated
-- roles can read nothing. Any broadened read access must be a deliberate,
-- reviewed change.

alter table public.budget_policy enable row level security;
alter table public.copernicus_usage enable row level security;
alter table public.budget_reservation enable row level security;
alter table public.copernicus_credit_gap enable row level security;
alter table public.budget_notification enable row level security;

-- ---------------------------------------------------------------------------
-- Conservative dev/test placeholder
-- ---------------------------------------------------------------------------
--
-- Not a production budget. The real pilot value is a data change to this row
-- (or a new active row), never a code deploy. on conflict keeps re-running the
-- migration from resetting a value an operator has already edited.

insert into public.budget_policy
    (name, measurement_unit, period, limit_value, active, effective_from, notes)
values
    (
        'dev-test-placeholder',
        'request_count',
        'utc_day',
        10,
        true,
        now(),
        'Conservative dev/test placeholder request ceiling. Request count is a provisional guard, not the confirmed CDSE credit cost. Replace with the approved pilot ceiling before live use.'
    )
on conflict (name) do nothing;

commit;

-- ===========================================================================
-- Verification queries for the review / development environment
-- ===========================================================================
--
-- 1. Tables and constraints exist:
--
--    select tablename from pg_tables
--    where schemaname = 'public'
--      and tablename in ('budget_policy','copernicus_usage','budget_reservation',
--                        'copernicus_credit_gap','budget_notification');
--
-- 2. RLS is enabled and no policy is attached, by design:
--
--    select relname, relrowsecurity from pg_class
--    where relname in ('budget_policy','copernicus_usage','budget_reservation',
--                      'copernicus_credit_gap','budget_notification');
--    -- all must report relrowsecurity = true
--
--    select tablename, policyname from pg_policies where tablename like 'budget%'
--      or tablename = 'copernicus_usage';
--    -- must return no rows
--
-- 3. The placeholder policy is the active one:
--
--    select name, measurement_unit, period, limit_value, active
--    from public.budget_policy where active order by effective_from desc;
--
-- 4. Reservations are bounded by the ceiling (run under service role):
--
--    select * from public.reserve_budget('probe-1', 5);   -- granted true
--    select * from public.reserve_budget('probe-2', 5);   -- granted true
--    select * from public.reserve_budget('probe-3', 1);   -- granted false, exhausted
--    select * from public.reconcile_budget('probe-1', 'consumed');
--    select * from public.reconcile_budget('probe-2', 'released');
--    -- counter is now 5; probe-3 would be granted on a fresh period.
--
-- 5. Usage history is append-only:
--
--    insert into public.copernicus_usage
--      (accounting_period, request_id, region_key, source_key, outcome)
--      values (current_date, 'probe-usage', 'vembanad', 'sentinel-2-l2a', 'success');
--    update public.copernicus_usage set outcome = 'non_2xx' where request_id = 'probe-usage';
--    -- must fail: copernicus_usage is append-only
--
-- 6. Clean up probe rows:
--
--    delete from public.budget_reservation where request_id like 'probe-%';
--    -- copernicus_usage cannot be deleted while the append-only trigger exists.
-- ===========================================================================
