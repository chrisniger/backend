# BE-5 Live Integration Runbook — development / test environment

**Project:** Blue Sentinel / Maritime Intelligence Platform
**Workstream:** BE-5 — Baseline & Alert Logic
**Migration:** `supabase/migrations/20260915120000_be5_alert_persistence.sql` (PROPOSED)
**Contract:** `docs/BE-5_ALERT_PERSISTENCE_V1.md`
**Prepared:** 2026-09-15 · **Updated:** 2026-09-18 (January real-data seasonal acceptance) · **Status:** live validation complete for the listed dev/test scenarios; other calendar months remain pending

This runbook records the procedure and evidence for applying the proposed BE-5
migration to a development/test Supabase project and running live BE-5 validation.

**V1.1 baseline method.** `seasonal_monthly` is the primary Vembanad method;
the rolling 90-day method remains the separately validated fallback. January
real-data acceptance used six pooled January observations for each active
indicator across 2023–2025, evaluated real January 2026 readings, created one
Moderate chlorophyll alert, and proved rerun duplicate protection. The current
seasonal minimum is `BE5_SEASONAL_MINIMUM_SAMPLES=6`. Other calendar months
remain unbackfilled and unaccepted.

**Source policy.** `sourceKey` is mandatory for current/latest observation
selection and explicit observation validation. Historical baseline reads remain
source-agnostic by default because the accepted baseline scope is
property/indicator + feature/zone. The implementation has an independently
configurable historical source filter for a future reviewed decision; the live
suite must record whether that filter was omitted (default) or deliberately
enabled.

## Prepared execution sequence — do not execute without authorization

When a development/test project and credentials are explicitly authorized, use
this sequence and record evidence after each gate:

1. Select a non-production Supabase project and record its project ref. Refuse
   to continue if the ref is production or if the remote target is ambiguous.
2. Confirm the existing BE-2 Migration 1 `region`, `source`,
   `feature_of_interest`, `observed_property`, `scene`, and `observation`
   objects and required reference rows. Do not create BE-2 reference data from
   this repository.
3. Capture the pre-state, including the legacy `baseline_cache` row count and
   the absence of BE-5 alert objects.
4. Apply `20260915120000_be5_alert_persistence.sql` only to that dev/test
   project, then verify tables, foreign keys, the unique
   `(observation_id, rule_id)` constraint, RLS, and the intentional absence of
   browser policies.
5. Verify the confirmed NDTI/NDCI/NDWI keys (`ndti`, `ndci`, `ndwi`) exist in
   the target database and configure them in the live-suite environment.
6. Seed only the minimum isolated dev/test observations needed for each case:
   six-plus rolling history rows for persistence scenarios, three years of
   same-month history for the seasonal scenario, and explicit current/target
   rows with deterministic IDs. Keep all seeded rows in a disposable,
   documented scope.
7. Run the repaired live integration suite with the dev/test service-role key
   and verify first-run inserts, repeat-run deduplication, missing/insufficient
   history, zero variance, Phase 2 exclusion, and persistence failure handling.
8. Run the seasonal scenario described in §6 and verify pooled same-month
   history, evaluation-year exclusion, the configured minimum, alert generation,
   and target-time anchoring.
9. Deploy the Edge Function only to the same dev/test project, run the smoke
   request, repeat it, and compare the adapter result with direct PostgREST
   results.
10. Directly probe the database uniqueness contract with a repeated
    `(observation_id, rule_id)` insert, verify SQLSTATE `23505`, capture all
    evidence, and remove only the test rows. Confirm `baseline_cache` is
    unchanged.

This sequence remains prepared only. It is not evidence that the migration,
adapter, seasonal path, or live database behavior has been validated.

---

## 0. Safety rules — read first

| Rule | Reason |
|---|---|
| **Never run this against production.** | The migration creates tables and the runbook inserts rows. |
| **Always pass `--project-ref "$DEV_PROJECT_REF"`.** | `supabase/config.toml` deliberately does not pin a project ref, so the CLI fails closed instead of defaulting to production. |
| **Never `supabase link` this repository to production.** | A linked production ref makes an ordinary command act on production. |
| **Do not modify `baseline_cache`.** | Legacy prototype evidence. BE-5 neither reads nor writes it. |
| **Do not seed production data.** | All inserts below are dev/test-only. |
| **Do not deploy to production.** | `supabase functions deploy` without a dev ref is a production action. |

## 1. Preconditions

| Requirement | Why |
|---|---|
| A development/test Supabase project you are authorised to change | The migration's target |
| A `region` row (`vembanad`) | `scene.region_id` / feature lookup |
| A `source` row (`sentinel-2-l2a`) | `observation.source_id` |
| A whole-area `feature_of_interest` row for that region | `observation.feature_id`, `alert.feature_id` |
| Confirmed `observed_property` rows for the three Phase 1 indicators | `observation.property_key` foreign key |
| Supabase CLI, authenticated against your account | Applying the migration |
| Node + `npm ci` in this repository | Running the live suite |

BE-5 **does not create the reference rows**. If the confirmed reference data is
not present in the dev project yet, stop and have the DB owner provision it;
the approved keys are `ndti`, `ndci`, and `ndwi`.

## 2. Capture the pre-state

```bash
export DEV_PROJECT_REF="<dev-test-project-ref>"

# The legacy prototype table must exist, be empty, and stay untouched.
psql "$DEV_DB_URL" -c "select count(*) from public.baseline_cache;"

# BE-5 objects must not exist yet.
psql "$DEV_DB_URL" -c "\dt public.alert*"
```

Record both results. `baseline_cache` must be unchanged at the end of the run.

## 3. Apply the migration

Option A — Supabase CLI (preferred; goes through migration history):

```bash
export DEV_PROJECT_REF="<dev-test-project-ref>"
npx supabase db push --project-ref "$DEV_PROJECT_REF" --include-all
```

Option B — paste `supabase/migrations/20260915120000_be5_alert_persistence.sql`
into the **dev/test** project's SQL editor. Use this only when the CLI is
unavailable, and record that the migration was applied out-of-band.

## 4. Verify the objects

Run the verification block at the bottom of the migration file, and confirm:

| Check | Expected |
|---|---|
| `\dt public.alert*` | `alert`, `alert_rule` |
| `pg_constraint` on `public.alert` | `alert_observation_rule_key` present, `contype = 'u'` |
| `pg_constraint` on `public.alert` | three foreign keys: `observation`, `alert_rule`, `feature_of_interest` |
| `pg_class.relrowsecurity` | `true` for both tables |
| `pg_policies` | **no rows** for either table (by design; see contract §3 decision 9) |
| `set role anon; select count(*) from public.alert;` | fails with permission denied |
| `select count(*) from public.baseline_cache;` | identical to §2 |

## 5. Note the reference identifiers

BE-5 reads observations through the **confirmed** `observed_property.key` values:

```sql
select key, name, unit, formula_ref, direction, primary_source_id, active
from public.observed_property
where key in ('ndti', 'ndci', 'ndwi');

select id from public.feature_of_interest
where region_id = 'vembanad' and kind = 'whole_area';
```

Record the whole-area feature id and verify the three approved key rows.

## 6. Run the live integration suite

```bash
export BE5_LIVE_SUPABASE_URL="https://<dev-test-ref>.supabase.co"
export BE5_LIVE_SERVICE_ROLE_KEY="<dev/test service-role key>"
export BE5_LIVE_FEATURE_ID="<whole-area feature_of_interest id>"
export BE5_LIVE_PROPERTY_KEY_NDTI="ndti"
export BE5_LIVE_PROPERTY_KEY_NDCI="ndci"
export BE5_LIVE_PROPERTY_KEY_NDWI="ndwi"

npx vitest run src/test/be5-live-integration.test.ts
```

The suite **skips itself** when those variables are absent, so it never runs by
accident and the ordinary `npm test` result is unaffected. It implements 14
scenarios as **15 test cases** because water rise and water fall are separate
cases. Each case uses deterministic scenario-specific observation UUIDs
and a disjoint time window, removes residue for those exact UUIDs before seeding,
and deletes the case's alerts/observations in `afterEach`. This keeps insufficient
history, missing-observation and duplicate checks independent and makes reruns
safe without deleting unrelated dev/test rows. The service-role key is
server-side only — never put it in browser code, a commit, or a log.

### Seasonal validation extension

Scenarios 13–14 validate the V1.1 policy with isolated, future-dated dev/test
fixtures. Scenario 13 pools six valid July observations across the prior three
years, proves the evaluation-year July rows are excluded, selects
`seasonal_monthly` at standard quality, and persists a normal alert. Scenario
14 supplies rolling-window history but no prior-year July history, proving that
`rolling_fallback` is selected only for genuine seasonal absence and emits no
environmental alert. Both scenarios remove their observations and cascading
alerts in `afterEach`.

### Next: real Copernicus-backed historical-backfill readiness (not executed)

Before any real-data backfill, use the personal Copernicus OAuth credentials
only to verify readiness in `blue-sentinel-dev_TEST`:

1. Confirm the Edge Function secret store holds `COPERNICUS_CLIENT_ID` and
   `COPERNICUS_CLIENT_SECRET`; never print either value.
2. Confirm the approved source/property mapping is `sentinel-2-l2a` with
   `ndti`, `ndci`, and `ndwi`, and capture dev/test row counts.
3. Select one same-calendar-month, low-cloud historical interval in each of the
   three prior years. Record the intended dates and expected write count.
4. Obtain explicit authorization for a **small, bounded** ingest preflight
   before invoking BE-4. Do not start a broad or multi-year backfill from this
   runbook.
5. After that preflight is accepted, review the three-year coverage, usable
   sample count, source consistency, and seasonal acceptance evidence before
   proposing any larger historical backfill.

## 7. Edge Function smoke test (adapter parity)

The live suite drives the database through its own PostgREST store, so steps 6
validates the **schema and constraints**. This step validates the **production
adapter** (`supabase-alert-store.ts`) against the same project:

```bash
npx supabase functions deploy baseline-alerts --project-ref "$DEV_PROJECT_REF"

curl -sS -X POST "https://<dev-test-ref>.supabase.co/functions/v1/baseline-alerts" \
  -H "Authorization: Bearer $BE5_LIVE_SERVICE_ROLE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"evaluatedAt":"<ISO instant matching the seeded data>"}'
```

Repeat the identical call and confirm the second response reports
`alertsCreated: 0` with `alertsAlreadyPresent` unchanged in the database.

## 8. Required live scenarios

| # | Scenario | Expected |
|---|---|---|
| 1 | Baseline from ≥6 historical observations plus 1 current observation | Baseline available, `sampleCount` excludes the current observation |
| 2 | Moderate alert persistence | One `alert` row, `severity = 'moderate'`, rule id `*-v1-moderate` |
| 3 | High alert persistence | One `alert` row, `severity = 'high'`, rule id `*-v1-high` |
| 4 | High severity outranking Moderate | Exactly **one** alert for that observation; the Moderate rule is reported as `outranked_by_higher_severity` |
| 5 | Repeated evaluation | Second run creates 0 alerts; database row count unchanged |
| 6 | `water_extent` end to end | Rise above baseline → High alert; equal fall → no alert |
| 7 | Insufficient history (5 valid observations) | `insufficient_history`, no alert written |
| 8 | Zero variance | `zero_variance`, no alert written |
| 9 | Missing current observation | `missing_observation`, no alert, no fabricated value |
| 10 | Disabled Phase 2 indicators | No coliform / dissolved oxygen / salinity alert; no observation read for them |
| 11 | Alert persistence failure | Run reports `failed` / `persistence`, never a clean pass |
| 12 | Database-level duplicate rejection | A directly repeated `(observation_id, rule_id)` insert fails with SQLSTATE `23505` |

## 9. Acceptance evidence

| Field | Value |
|---|---|
| Dev/test project ref | |
| Migration applied (option A / B) | |
| Verification queries executed and result | |
| Live suite: scenarios passed / failed | |
| Edge Function smoke result (first / repeat call) | |
| `baseline_cache` row count before / after | |
| RLS + anon read check performed | |
| Seasonal scenario: observation IDs, sample count, period, score, alert | |
| Source policy: current source key and historical filter state | |
| Date / operator | |

January 2026 evidence: six pooled observations per active indicator from January
2023–2025; all three years represented; `seasonal_monthly` selected at standard
quality. Chlorophyll produced one Moderate alert; rerun created zero alerts and
reported the existing alert. Statistics API rows retain `valid_fraction = NULL`
because no total-pixel denominator was supplied.

## 10. Rollback and triage

The migration is additive, so rollback is a drop:

```sql
drop table if exists public.alert;
drop table if exists public.alert_rule;
```

`public.baseline_cache`, `public.observation` and the other BE-2 Migration 1
objects are never touched by the rollback.

| Symptom | Likely cause |
|---|---|
| `alert_rule_upsert failed: permission denied` | Applying with a role that lacks DDL/DML on the new tables |
| `relation "alert" does not exist` | Migration not applied to the project the credentials point at |
| Run `partial` with `unresolvedIndicators` | `BE5_LIVE_PROPERTY_KEY_*` not supplied, or the `observed_property` row is missing |
| Every indicator `insufficient_history` | Seeded timestamps outside the 90-day window, or fewer than 6 valid observations |
| Duplicate alert created | `alert_observation_rule_key` absent — the migration did not fully apply |
