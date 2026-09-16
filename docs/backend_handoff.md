# Blue Sentinel — Backend Handoff

**Project:** Blue Sentinel / Maritime Intelligence Platform
**Pilot:** Vembanad Lake Phase 1
**Repository:** `chrisniger/backend` (local checkout `blue-sentinel-backend`)
**Scope:** the whole backend workspace — every workstream maintained in this repository
**Last updated:** 2026-09-16

This is the entry point for resuming backend work. It records overall state and
points to the per-workstream detail. Read it first, then follow the links.

---

## 0. How this document relates to the others

| Document | Role |
|---|---|
| **`docs/backend_handoff.md`** (this file) | Backend-wide status: what exists, what is verified, what is blocked, what to do next |
| `docs/handoff.md` | **BE-4 detail record** — confirmed decisions, phase table, BE-4 acceptance checklist |
| `docs/BE-4_DATA_CONTRACT.md` | Authoritative confirmed Migration 1 `scene`/`observation` contract |
| `docs/BE-4_LIVE_INTEGRATION_RUNBOOK.md` | BE-4 live integration procedure (prepared, unexecuted) |
| `docs/BE-5_BASELINE_AND_ALERT_V1.md` | BE-5 V1 specification — the design boundary (owner-supplied) |
| `docs/BE-5_BASELINE_AND_ALERT_V1_1.md` | **BE-5 V1.1 addendum** — seasonal monthly primary method; rolling fallback; aggregation rule PAUSED |
| `docs/BE-5_ALERT_PERSISTENCE_V1.md` | BE-5 alert persistence contract (PROPOSED) |
| `docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md` | BE-5 dev/test migration + validation procedure (prepared, unexecuted) |
| `docs/PROJECT-WIDE CODE DOCUMENTATION STANDARD.md` | Code documentation standard |

`docs/handoff.md` remains the BE-4 record and is not duplicated here. Where the
two overlap, this file states the current *status*; `docs/handoff.md` holds the
BE-4 *decisions*.

## 1. Current verified baseline

Re-run on 2026-09-15 in this repository. `npm run check` = lint + typecheck +
edge typecheck + tests, and exits `0`.

| Check | Result |
|---|---|
| `npm run lint` | **PASS** — 0 findings |
| `npm run typecheck` (Node) | **PASS** |
| `npm run typecheck:edge` (Edge/Deno) | **PASS** |
| `npm test` | **271 passed, 13 skipped** across 14 files |
| `npm run check` | **PASS**, exit 0 |
| `deno task check` | **NOT RUN** — Deno/Supabase CLI is not installed in this environment |

### Test breakdown

| Workstream | File | Tests |
|---|---|---|
| BE-4 | `copernicus-processing.test.ts` | 17 |
| BE-4 | `copernicus-persistence.test.ts` | 12 |
| BE-4 | `copernicus-ingestion-integration.test.ts` | 28 |
| BE-5 | `be5-baseline.test.ts` | 20 |
| BE-5 | `be5-deviation.test.ts` | 9 |
| BE-5 | `be5-alert-rules.test.ts` | 13 |
| BE-5 | `be5-evaluation.test.ts` | 31 |
| BE-5 | `be5-alert-persistence.test.ts` | 10 |
| BE-5 | `be5-alert-run.test.ts` | 30 |
| BE-5 | `be5-env-config.test.ts` | 32 |
| BE-5 | `be5-seasonal-baseline.test.ts` | 32 |
| BE-5 | `be5-baseline-method.test.ts` | 23 |
| BE-5 | `be5-baseline-selection.test.ts` | 14 |
| BE-5 | `be5-live-integration.test.ts` | **13 skipped** (opt-in, requires a dev/test project) |

Totals: **57 BE-4 + 214 BE-5 = 271 passing**, plus 13 prepared live scenarios.

### Git state

| Item | State |
|---|---|
| Branch | `main` |
| `origin` | `https://github.com/chrisniger/backend.git` (fetch + push) |
| HEAD | `c4903e7` — the only commit |
| Working tree | **modified / untracked — nothing committed since the clone tip** |
| Deployments | **none**. No migration applied. No Supabase project modified. No data seeded. |

All BE-5 work and the documentation updates from this session are uncommitted
and awaiting approval.

## 2. Repository map

```text
supabase/
├── config.toml                  Project config; production ref deliberately NOT pinned
├── migrations/
│   └── 20260915120000_be5_alert_persistence.sql   PROPOSED — not applied anywhere
└── functions/
    ├── ais-stream/index.ts      AISStream live vessel proxy (pre-existing, untouched)
    ├── copernicus-data/         BE-4 satellite ingestion
    │   ├── index.ts             HTTP entry point
    │   ├── client.ts            Copernicus auth + Statistics API transport
    │   ├── processing.ts        Response validation, evalscript, NDTI/NDCI/NDWI
    │   ├── domain.ts            Schema-independent domain types
    │   ├── ingestion.ts         Ingestion orchestration
    │   ├── persistence.ts       Persistence boundary + confirmed-schema mapping
    │   └── supabase-store.ts    PostgREST store (Edge-runtime only)
    └── baseline-alerts/         BE-5 baseline & alert logic
        ├── domain.ts            Indicators, direction, unavailable reasons, candidates
        ├── config.ts            V1.1 defaults, baseline method, thresholds, band rules
        ├── baseline-method.ts   V1.1 method policy + fallback selection rule
        ├── seasonal-baseline.ts V1.1 same-calendar-month scope + confirmed aggregation rule
        ├── baseline-selection.ts V1.1 primary -> fallback routing
        ├── baseline.ts          Retained rolling fallback: mean + sample std dev, windowing
        ├── deviation.ts         Directional `deviation_score = direction × z`
        ├── rules.ts             Configurable rules, inclusive bands, single-alert collapse
        ├── alerts.ts            `AlertSink` port + in-memory reference implementation
        ├── evaluation.ts        Per-indicator orchestration and unavailable-state bookkeeping
        ├── alert-persistence.ts Alert persistence port, row mapping, `SupabaseAlertSink`
        ├── alert-run.ts         Loads observations, syncs rules, evaluates, persists
        ├── env-config.ts        V1 configuration from optional environment variables
        ├── supabase-alert-store.ts  PostgREST store for alerts (Edge-runtime only)
        └── index.ts             HTTP entry point

src/test/                       Backend test suite (see §1)
docs/                           Engineering documentation (see §0)
types/                          Deno runtime shim + `npm:` specifier bridge
```

## 3. Workstream status

### BE-4 — Automatic satellite data pipeline

**Status: implementation complete, live integration pending.**

| Area | State |
|---|---|
| Provider client, NDTI/NDCI/NDWI processing, ingestion orchestration | Complete |
| Confirmed-schema `scene` / `observation` persistence | Complete |
| Database-backed idempotency on the confirmed unique keys | Complete (verified at mock level) |
| Unusable/cloudy imagery → no-data, never a fabricated value | Complete |
| Secret-safe error categories and logging | Complete |
| Ingestion-run/status persistence | **BLOCKED** — needs BE-2 Migration 2 |
| Live integration | **PENDING** — unseeded reference data + credentials |

Blockers: production reference rows (`region`, `source`, `feature_of_interest`,
`observed_property`), the confirmed `observed_property.key` values, and
dev/test credentials. See `docs/handoff.md` §12.

### BE-5 — Baseline and alert logic

**Status: implementation complete at V1.1 (seasonal aggregation rule confirmed and shipped); BE-5.6 contract complete; live validation pending.**

| Task | State |
|---|---|
| BE-5.1 Specification | Complete — `docs/BE-5_BASELINE_AND_ALERT_V1.md` |
| BE-5.2 Confirm live database state | Complete — only the empty legacy `baseline_cache` exists; no alert objects |
| BE-5.3 Baseline calculator | Complete (now the retained rolling **fallback**) |
| BE-5.4 Deviation-score calculator | Complete |
| BE-5.5 Configurable rule evaluator | Complete |
| BE-5.6 Persistent alert storage | **Contract + adapter complete and unit-tested; migration PROPOSED/UNDEPLOYED; live validation pending** |
| BE-5.7 Missing/partial-data handling | Complete |
| BE-5.8 Disabled Phase 2 placeholders | Complete |
| BE-5.9 Automated tests | Complete — 214 unit tests + 13 prepared live scenarios |
| BE-5.10 Acceptance verification | **Unit level complete; live pending** |
| BE-5.11 V1.1 seasonal method (primary) | Complete — 3-year same-month scope and the confirmed aggregation rule (**all valid same-month observations**) implemented and tested |
| BE-5.12 V1.1 fallback-method plumbing | Complete — fallback only for a feature/zone with no seasonal history; reported as `rolling_fallback` / `baseline_quality=fallback`, with alerting disabled |
| BE-5.13 V1.1 baseline-method configuration | Complete — validated and overridable (method, fallback quality, seasonal span, seasonal minimum samples) |
| BE-5.14 V1.1 seasonal recalculation decision | Complete — month close or backfill only; scheduling remains DO-3 |

**V1.1 baseline method (new):** the **seasonal monthly** baseline is the primary
Vembanad method — each indicator is judged against the same calendar month in
previous years, because a 90-day window blends pre-monsoon and monsoon
conditions. The V1 **rolling 90-day** method is retained as the **fallback**,
used only where there is no seasonal history yet (a zone added later, or a
future region). A fallback reading is reported as `baseline_method =
rolling_fallback` with `baseline_quality = fallback`, keeps a **provisional
deviation score**, and **raises no alert**. The rolling implementation, deviation
path, rule engine, duplicate protection and persistence contract are all
unchanged; only the method-selection layer is new.

**Confirmed aggregation rule (implemented):** a calendar month contributes
**all** its valid same-month observations from the previous three years — for an
evaluated September 2026, all valid September 2023 + 2024 + 2025 scenes pooled
into one baseline. It is *not* one monthly aggregate per year, and the
evaluation year's own month is excluded from its own baseline. The rule lives in
`sameMonthObservationsEstimator`; the `SeasonalEstimator` port remains open for a
reviewed rule change.

**Only open BE-5 decision:** the **minimum valid same-month observations** for a
seasonal baseline. The 3-year span says how far back to look, not how much valid
data must exist. It is explicit configuration (`BE5_SEASONAL_MINIMUM_SAMPLES`),
defaulted to the carried-over project minimum of 6 rather than a newly invented
threshold; below it the method reports `insufficient_seasonal_history` and does
**not** fall back. With the carried-over default and 3 contributing years, at
least 2 valid same-month scenes per year are required.

**V1/V1.1 values now carried as configuration** (all overridable, nothing
hard-coded in the algorithms): primary method `seasonal_monthly`, fallback
`rolling_window` at `baseline_quality = fallback`, seasonal span `3` years,
seasonal minimum samples `6`, 90-day rolling window, minimum 6 valid rolling
observations, sample standard deviation, reference range `mean ± 2·std_dev`,
Moderate threshold `2.0`, High threshold `3.0`, and per-indicator adverse
direction.

**Resolved decision:** the water extent (NDWI) adverse direction is `+1` — a
**V1 engineering interpretation for the Vembanad flood/storm-risk use case, not
a universal environmental claim**. It stays configurable per indicator.

**Proposed database objects** (`alert_rule`, `alert`): `alert` carries the
`alert_observation_rule_key` unique constraint on `(observation_id, rule_id)`,
which makes "exactly one alert per observation/rule" a database guarantee.
No baseline table — baselines are computed on demand. RLS is enabled with **no**
policy by design: the read path is **BE-5 → Supabase → BE-6 Dashboard API →
FE-3**, so FE-3 never reads the alert tables from the browser.

### AISStream proxy

Pre-existing in this repository and untouched by BE-4/BE-5 work. No outstanding
tasks recorded.

## 4. Verified vs prepared vs blocked

| Category | Items |
|---|---|
| **Verified by automated tests** | BE-4 ingestion, persistence, idempotency, no-data handling; BE-5 rolling and seasonal scope, the confirmed same-month aggregation rule, configurable seasonal minimum samples, baseline-method policy and fallback selection, `baseline_quality` labelling and fallback alert suppression, recalculation triggers, deviation, rule bands, duplicate collapse, unavailable states, Phase 2 exclusion, alert mapping and adapter, environment configuration |
| **Prepared, unexecuted** | `docs/BE-4_LIVE_INTEGRATION_RUNBOOK.md`; `docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md`; `src/test/be5-live-integration.test.ts` (13 scenarios, skipped) |
| **Blocked on external input** | Any live integration: reference rows, `observed_property.key` values, dev/test credentials |
| **Blocked on a design decision** | BE-4 ingestion-run/status persistence (BE-2 Migration 2) |
| **Blocked on review** | Applying `20260915120000_be5_alert_persistence.sql` to a dev/test project |

## 5. Required external inputs

| Input | Needed by | Blocks |
|---|---|---|
| Confirmed `observed_property.key` values (NDTI/NDCI/NDWI) | BE-4 config + BE-5 reads | Reading any real observation; both live runbooks |
| Dev/test project reference + service-role credentials | Both live runbooks | All live validation |
| Seeded `region`, `source`, `feature_of_interest`, `observed_property` rows | Both live runbooks | All live validation |
| **Confirmed minimum valid same-month observations for a seasonal baseline** | BE-5 seasonal method | Nothing — it is configurable and defaults to the carried-over project minimum of 6 |
| Shared database migration review | BE-5 migration | Applying the proposed migration |
| BE-2 Migration 2 no-data/run-status design | BE-4 Phase 8 | Ingestion-run persistence |

## 6. Next actions

1. **Confirm the minimum seasonal sample count** (`BE5_SEASONAL_MINIMUM_SAMPLES`,
   currently the carried-over project minimum of 6): should the existing minimum
   of 6 valid observations still apply to seasonal history, or should seasonal
   history use a different minimum? The estimator already consumes the
   configured value, so only the number changes.
2. **Obtain the confirmed `observed_property.key` values.** Nothing live can be
   read or written for an indicator without them, and they must not be guessed.
3. **Take the proposed BE-5 migration through shared database migration review /
   dev-test validation**, then apply it to a **development/test** project
   (`docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md` §3–§4).
4. **Run the BE-5 live suite** (12 scenarios) and the Edge Function smoke step,
   and fill in the runbook's acceptance evidence table (§6–§9).
5. **Run the BE-4 live integration runbook** once its preconditions are met.
6. **Run `deno task check`** in an Edge-capable environment.
7. **Commit** the BE-5 implementation and documentation — **awaiting approval**.

## 7. Environment configuration

`.env` is untracked and gitignored; it was created from `.env.example` with
blank values and holds no secrets. All variables are supplied through the Edge
Function secret store.

| Group | Variables |
|---|---|
| Provider | `COPERNICUS_CLIENT_ID`, `COPERNICUS_CLIENT_SECRET` |
| Database | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` |
| Other | `AISSTREAM_API_KEY` |
| BE-4 | `BE4_OBSERVED_PROPERTY_KEY_NDTI`, `_NDCI`, `_NDWI`, `BE4_PROCESSING_VERSION` |
| BE-5 (all optional; unset keeps the V1/V1.1 default) | `BE5_BASELINE_METHOD`, `BE5_FALLBACK_BASELINE_METHOD`, `BE5_FALLBACK_BASELINE_QUALITY`, `BE5_SEASONAL_MONTH_SPAN_YEARS`, `BE5_SEASONAL_MINIMUM_SAMPLES`, `BE5_BASELINE_WINDOW_DAYS`, `BE5_MINIMUM_SAMPLES`, `BE5_NORMAL_RANGE_MULTIPLIER`, `BE5_MODERATE_THRESHOLD`, `BE5_HIGH_THRESHOLD`, `BE5_INDICATOR_DIRECTION`, `BE5_INDICATORS_DISABLED`, `BE5_RULES_DISABLED` |
| BE-5 live suite only (never shipped) | `BE5_LIVE_SUPABASE_URL`, `BE5_LIVE_SERVICE_ROLE_KEY`, `BE5_LIVE_FEATURE_ID`, `BE5_LIVE_PROPERTY_KEY_NDTI`, `BE5_LIVE_PROPERTY_KEY_NDCI`, `BE5_LIVE_PROPERTY_KEY_NDWI`, `BE5_LIVE_REGION`, `BE5_LIVE_SOURCE` |

A malformed BE-5 value fails the request with a configuration error rather than
silently falling back, so an operator typo cannot quietly run the pilot on
numbers nobody chose.

## 8. Change log

### 2026-09-16 — BE-5 V1.1 seasonal baseline method (confirmed rule)

- Updated the baseline method design to V1.1: the **seasonal monthly** baseline
  is the primary Vembanad method, with the retained rolling 90-day window as the
  **fallback** for a feature/zone with no seasonal history yet.
- Added `baseline-method.ts`, `seasonal-baseline.ts` and `baseline-selection.ts`.
  The rolling implementation was **not deleted**; it still computes the fallback
  baseline and still carries method provenance onto every result.
- **Implemented the confirmed seasonal aggregation rule**: all valid same-month
  observations across the previous 3 same-calendar-month periods, pooled into one
  baseline — not one monthly aggregate per year. The evaluation year's own month
  is excluded from its own baseline. `SeasonalEstimator` remains an open port for
  a reviewed rule change, but production no longer depends on injection.
- **Replaced "reduced confidence" with `baseline_method` / `baseline_quality`**
  throughout the V1.1 contract: a fallback reading is reported as
  `rolling_fallback` / `fallback`, and `rolling_window` is only ever reported when
  it is the configured primary method.
- **Disabled alerting on a fallback baseline**: the reading still gets a
  provisional deviation score, but `evaluateRules` reports every enabled rule as
  `fallback_alerts_disabled` and nothing is persisted.
- Added the seasonal recalculation decision (`month_closed` / `backfill` / `none`),
  with scheduling left to DO-3.
- Added configuration: `BE5_BASELINE_METHOD`, `BE5_FALLBACK_BASELINE_METHOD`,
  `BE5_FALLBACK_BASELINE_QUALITY`, `BE5_SEASONAL_MONTH_SPAN_YEARS`,
  `BE5_SEASONAL_MINIMUM_SAMPLES`, with self-fallback and malformed-value
  rejection.
- Kept the **minimum seasonal sample count** as the single open BE-5 decision:
  configuration only, defaulted to the carried-over project minimum of 6, no
  scientific threshold invented.
- Added the three new suites and updated the method plumbing, configuration and
  fixtures. Rolling scenarios now select the rolling method explicitly.
- Added `docs/BE-5_BASELINE_AND_ALERT_V1_1.md` and documented the open item.

Verification: `npm run check` — 271 passed, 13 skipped, lint 0 findings, both
Node and Edge typechecks pass.

### 2026-09-15 — BE-5 implementation and persistence contract

- Aligned `baseline-alerts/` to the V1 specification: 90-day window, minimum 6
  samples, mean + sample standard deviation, `mean ± 2·sd` reference range,
  `deviation_score = direction × z`, Moderate/High thresholds `2.0`/`3.0`,
  baseline scope `property_key + feature_id`, current observation excluded from
  its own baseline.
- Resolved the water extent direction as `+1` with the flood/storm-risk
  interpretation documented.
- Added the BE-5.6 persistence contract, the proposed migration, the
  Supabase alert adapter, the observation-loading run, the Edge entrypoint and
  environment configuration.
- Added 126 BE-5 unit tests and 13 prepared live scenarios.
- Added `docs/backend_handoff.md`, `docs/BE-5_ALERT_PERSISTENCE_V1.md`,
  `docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md`.

Verification: `npm run check` exit 0 — 183 passed, 13 skipped.

### 2026-09-15 — Repository-state checkpoint

- Fresh standalone clone of `chrisniger/backend` verified as the authoritative
  backend workspace; documentation drift corrected in `docs/handoff.md`.

Verification: 57/57 BE-4 tests, lint 0 findings, both typechecks pass.

## 9. Constraints that remain in force

- Do not modify, restore or migrate the legacy `baseline_cache`.
- Do not recreate BE-2 migration files from documentation; they come from the
  BE-2 owner.
- Do not change the confirmed seasonal aggregation rule (all valid same-month
  observations across the previous 3 years) without a reviewed decision; do not
  collapse a year into one monthly aggregate.
- Do not enable alerts for a fallback baseline, and do not invent a minimum
  seasonal sample count: it is configuration (`BE5_SEASONAL_MINIMUM_SAMPLES`).
- Do not delete the rolling 90-day implementation; it is the configured fallback.
- Do not apply the proposed BE-5 migration to production.
- Do not make FE-3 depend on reading the `alert` table from the browser.
- Do not deploy, seed production data, or commit without approval.
- Never pin the production project ref in `supabase/config.toml`.
