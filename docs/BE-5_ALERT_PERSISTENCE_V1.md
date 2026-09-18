# BE-5 Alert Persistence Contract (V1) — PROPOSED

**Project:** Blue Sentinel / Maritime Intelligence Platform
**Pilot:** Vembanad Lake Phase 1
**Workstream:** BE-5 — Baseline & Alert Logic
**Status:** **PROPOSED.** Not applied to any Supabase project. Not deployed.
**Authority:** `docs/BE-5_BASELINE_AND_ALERT_V1.md` §8, §9, §12, §13
**Migration:** `supabase/migrations/20260915120000_be5_alert_persistence.sql`
**Review path:** **shared database migration review / dev-test validation.** The BE-5 baseline and alert design is owned and defined by this workstream; the BE-2 Migration 1 tables it references are consumed read-only.
**Last updated:** 2026-09-15

---

## 1. Purpose

BE-5's calculation and rule layer is complete and schema-independent, but until
this contract there was no persistent alert storage, so BE-5.6 was blocked and
FE-3 had nothing to read.

This document defines the minimal normalized V1 storage that satisfies BE-5 and
unblocks FE-3, and records the decisions behind it.

## 2. Live-schema position this design starts from

The live Supabase project was audited directly:

- `public.baseline_cache` exists, is the only baseline-related table, and is **empty**;
- no normalized baseline table exists;
- no alert table exists;
- no alert-rule table exists;
- no alert-related enum exists;
- no baseline/alert database function or trigger exists;
- no persistent duplicate-alert constraint exists.

## 3. Decisions

| # | Decision | Rationale |
|---|---|---|
| 1 | **Two new tables only:** `alert_rule` and `alert`. | Minimal normalized storage for the V1 rule catalogue and the alerts that fired. No view, function, trigger or enum is required for V1. |
| 2 | **Duplicate protection is the `alert_observation_rule_key` unique constraint on `(observation_id, rule_id)`.** | This is the existing V1 identity (§9) enforced by the database. It mirrors BE-4: an insert that ignores duplicates against a unique constraint, never an application-side "check then insert", so concurrent or repeated evaluation cannot create a second alert. |
| 3 | **No normalized baseline table.** Baselines are calculated on demand from historical `observation` rows. | The evaluation path calculates from history when invoked. V1.1 provides separate month-close/backfill decision logic; runtime scheduling and stored watermark orchestration are deferred to DO-3. A baseline table here would introduce a second source of truth and is not required by the accepted BE-5 persistence contract. |
| 4 | **`baseline_cache` is not used, not migrated, not dropped.** | Legacy prototype evidence only. It is outside BE-5 and overlaps the forthcoming BE-2 baseline design. BE-5 has no code path that reads or writes it. |
| 5 | **`alert_rule.id` is the configured rule identifier** (e.g. `turbidity-v1-high`), not a generated surrogate key. | `alert.rule_id` then references exactly the rule that fired with no translation table, and the rule sync is a plain idempotent upsert on `id`. |
| 6 | **`alert_rule.indicator` stores the BE-5 indicator identity**, not `observed_property.key`. | Rules and evaluation speak in turbidity / chlorophyll / water_extent. The confirmed BE-4 mapping is `ndti` / `ndci` / `ndwi`; duplicating that reference data in each rule would add no value. |
| 7 | **The alert row snapshots the decision** (`current_value`, `baseline_value`, `deviation_score`). | An alert is point-in-time evidence. Recomputing later from a moving 90-day baseline would not reproduce the original decision. |
| 8 | **No ingestion-run or evaluation-run table.** | Migration 1 has no run/status structure, and BE-4 already tracks that as a BE-2 Migration 2 dependency. BE-5 must not invent one. |
| 9 | **Row-level security is enabled with no policy attached, by design.** | Secure-by-default and intentional, not a placeholder. The architecture is **BE-5 → Supabase → BE-6 Dashboard API → FE-3**, so alerts are read by the BE-6 API using the server-side service role, which bypasses RLS. FE-3 must not read the alert tables from the browser, so no authenticated/anonymous read policy is added — adding one would create exactly the browser-side database dependency the design avoids. |
| 10 | **No `updated_at` on `alert_rule`.** | Nothing in V1 maintains one. The catalogue is re-synced from configuration on every evaluation, so a timestamp that moved on each run would be meaningless, and keeping it honest would require a trigger this design deliberately avoids. |

## 4. Schema summary

### `public.alert_rule`

| Column | Type | Notes |
|---|---|---|
| `id` | `text` PK | Configured rule identifier, e.g. `turbidity-v1-high` |
| `indicator` | `text` NOT NULL | checked: `turbidity`, `chlorophyll`, `water_extent` |
| `operator` | `text` NOT NULL | checked: `deviation_above`, `deviation_below`, `absolute_deviation_above` |
| `threshold` | `numeric` NOT NULL | deviation-score threshold |
| `severity` | `text` NOT NULL | checked: `low`, `moderate`, `high` |
| `enabled` | `boolean` NOT NULL default `true` | |
| `description` | `text` | |
| `created_at` | `timestamptz` NOT NULL default `now()` | No `updated_at`; see decision 10. |

### `public.alert`

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid` PK default `gen_random_uuid()` | |
| `observation_id` | `uuid` NOT NULL → `observation(id)` ON DELETE CASCADE | the observation that triggered the alert |
| `rule_id` | `text` NOT NULL → `alert_rule(id)` ON DELETE RESTRICT | the rule that fired |
| `feature_id` | `uuid` NOT NULL → `feature_of_interest(id)` | V1 baseline scope is per feature |
| `indicator` | `text` NOT NULL | checked, same domain as `alert_rule.indicator` |
| `severity` | `text` NOT NULL | checked: `low`, `moderate`, `high` |
| `current_value` | `numeric` NOT NULL | snapshot |
| `baseline_value` | `numeric` NOT NULL | snapshot |
| `deviation_score` | `numeric` NOT NULL | snapshot, directional |
| `observed_at` | `timestamptz` NOT NULL | mirrors `observation.phenomenon_time` |
| `message` | `text` NOT NULL | operator-facing description |
| `created_at` | `timestamptz` NOT NULL default `now()` | |

**Constraint that matters:** `alert_observation_rule_key` — `UNIQUE (observation_id, rule_id)`.

**Index:** `alert_feature_observed_idx (feature_id, observed_at desc)` for the
FE-3 read path.

No enum type is introduced: the three domains are enforced with `check`
constraints, which V1 can extend with a single `alter table` instead of an enum
migration.

## 5. Write path and adapter contract

`supabase/functions/baseline-alerts/alert-persistence.ts` defines the contract
the adapter must satisfy:

- `ALERT_CONFLICT_TARGET = "observation_id,rule_id"` — the proposed unique key;
- `ALERT_RULE_CONFLICT_TARGET = "id"`;
- `AlertStore` — the narrow database port (feature lookup, observation reads,
  observation history, rule upsert, alert insert);
- `SupabaseAlertSink implements AlertSink` — maps one `AlertCandidate` onto one
  `alert` row (via `alertInsertFrom`) and inserts it ignoring duplicates, so
  `created: true` means the database actually created the row;
- `SupabaseAlertSink.syncRules` — upserts the configured catalogue, which must
  run before any alert because `alert.rule_id` is a foreign key.

`supabase/functions/baseline-alerts/supabase-alert-store.ts` is the only module
that talks to PostgREST, mirroring the BE-4 `supabase-store.ts` split.

**Write sequence per evaluation:** sync rule catalogue → resolve feature →
read each enabled indicator's current observation and method-appropriate history
anchored to that observation's `phenomenon_time` → evaluate → insert alerts. A
repeated evaluation attempts the same inserts and the database returns none
created.

## 6. Read path — BE-6 Dashboard API, not the browser

```text
BE-5 (write alerts)
      ↓
Supabase  public.alert / public.alert_rule   (RLS on, no browser policy)
      ↓
BE-6 Dashboard API                            (service role, server-side)
      ↓
FE-3 dashboard                                (no direct database access)
```

The query the BE-6 API needs — a feature's alerts, newest first — is what
`alert_feature_observed_idx (feature_id, observed_at desc)` supports:

```sql
select a.id, a.indicator, a.severity, a.deviation_score,
       a.current_value, a.baseline_value, a.observed_at, a.message
from public.alert a
where a.feature_id = $1
order by a.observed_at desc;
```

This runs with the server-side service role. It is **not** a browser contract and
must not be promoted to one: FE-3 consumes BE-6, never PostgREST directly.

## 7. Configuration and entrypoint

`supabase/functions/baseline-alerts/index.ts` is the HTTP boundary. Per request
it resolves the current observation (explicit `observationIds` or the latest at
or before `evaluatedAt`), then anchors the configured history window and
seasonal month to that observation's `phenomenon_time`. `evaluatedAt` remains
execution metadata/latest-observation cutoff and cannot shift an explicit
historical observation's baseline. The boundary applies the baseline / deviation
/ rule stages and persists at most one alert per observation and rule.

Environment variables (all optional; unset keeps the V1 default) are listed in
`.env.example` and `env-config.ts`. A malformed value fails the request with a
configuration error rather than silently falling back.

Observation reads use the confirmed `observed_property.key` mapping: NDTI /
Turbidity → `ndti`, NDCI / Chlorophyll → `ndci`, and NDWI / Water_Extent →
`ndwi`. The shipped BE-4/BE-5 configuration carries these values; an explicitly
incomplete injected mapping remains fail-closed and reports the indicator as unresolved.

Current/latest observation selection is source-aware and uses the BE-5 request's
`sourceKey`. Historical baseline reads omit a source filter by default because
the established BE-5 baseline scope is property/indicator + feature/zone. An
independently supplied historical source filter is available for a future
reviewed source-scope decision; enabling it is not part of the default V1.1
behavior.

## 8. Failure behaviour

| Failure | Result |
|---|---|
| Rule catalogue upsert fails | run `failed`, category `persistence`; no alert written |
| Feature of interest not resolvable | run `failed`, category `configuration` |
| Observation or history read fails | run `failed`, category `persistence`; nothing written |
| Alert insert fails | run `failed`, category `persistence` — never a clean run |
| History too short / zero variance / no current observation | ordinary unavailable state, reported per indicator, **no alert and no run failure** |
| Malformed BE-5 environment value | run `failed`, category `configuration` |

## 9. Provenance and deployment requirements

- This migration is **new BE-5 work**. It is not a reconstruction of any BE-2
  migration. The baseline and alert design is owned and defined by the BE-5
  workstream; the BE-2 Migration 1 tables it references are consumed read-only.
- It requires **shared database migration review / dev-test validation** and must
  be applied to a **development/test** project first — never to production.
  `supabase/config.toml` deliberately does not pin a project ref, so every
  remote command must pass `--project-ref "$DEV_PROJECT_REF"`.
- The procedure is `docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md`, which also lists the
  live integration scenarios that must pass.
- Verification queries are included at the bottom of the migration file.

## 10. Remaining BE-5 acceptance gaps

| Item | Gap |
|---|---|
| Migration applied to a dev/test project | Not applied anywhere yet — this is the next step, not a blocker on another workstream |
| Live integration validation | All 12 runbook scenarios (13 test cases because water rise/fall are separate) are prepared but unexecuted/skipped without credentials; unit tests are the only evidence so far |
| Production adapter exercised against a real database | `supabase-alert-store.ts` is typechecked and its contract is unit-tested, but its PostgREST calls have not run against a live instance |
| Reading observations for analysis | Reference-data mapping is confirmed (`ndti` / `ndci` / `ndwi`); live reads await dev/test credentials and validation |
| BE-5.6 status | **Contract-complete, adapter-complete and unit-tested; not yet exercised against a live database.** |
