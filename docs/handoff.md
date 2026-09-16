# Blue Sentinel — BE-4 Implementation Handoff

> **Scope:** this document is the **BE-4 detail record** — confirmed decisions, phases and the BE-4
> acceptance checklist. For backend-wide status across every workstream, start with
> [`docs/backend_handoff.md`](backend_handoff.md).

**Project:** Blue Sentinel / Maritime Intelligence Platform  
**Pilot:** Vembanad Lake Phase 1  
**Workstream:** BE-4 — Automatic Satellite Data Pipeline  
**Repository:** `chrisniger/backend` (this repository; local checkout `blue-sentinel-backend`)  
**Last updated:** 2026-09-16 (BE-5 V1.1 seasonal baseline method; aggregation rule confirmed and implemented)  
**Verified current state:** Backend checks re-run on 2026-09-15 in this standalone repository — `npm run lint` (0 findings), `npm run typecheck` (Node) PASS, `npm run typecheck:edge` (Edge/Deno) PASS, `npm test` **57/57 passed**. Git state: branch **`main`**, `origin` configured to `chrisniger/backend`, **1 commit**, clean working tree, `.env` untracked and ignored. No code, test, configuration, migration, or database record was changed by this checkpoint.  
**BE-5 status (2026-09-15):** The baseline & alert modules (`supabase/functions/baseline-alerts/`) are aligned to `docs/BE-5_BASELINE_AND_ALERT_V1.md`, which resolves the parameters previously held pending approval. The water extent adverse direction is resolved as `+1` (a V1 flood/storm-risk interpretation, configurable). The BE-5.6 persistence contract is defined in `docs/BE-5_ALERT_PERSISTENCE_V1.md` with a **proposed, undeployed** migration and a unit-tested Supabase adapter — no live database was touched. `docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md` carries the dev/test procedure and the 12 live scenarios, and `src/test/be5-live-integration.test.ts` implements them behind an opt-in guard, so it is **skipped** unless a dev/test project is supplied. **BE-5 V1.1 update (2026-09-16):** the baseline method is now the **seasonal monthly** baseline as the primary Vembanad method (`docs/BE-5_BASELINE_AND_ALERT_V1_1.md`), with the rolling 90-day method retained as the fallback for a feature/zone with no seasonal history yet. The aggregation rule is **confirmed and implemented**: all valid same-month observations across the previous 3 years, pooled — not one monthly aggregate per year. A fallback reading is reported as `rolling_fallback` / `baseline_quality=fallback`, keeps a provisional deviation score, and **raises no alert**. The only open BE-5 decision is the minimum seasonal sample count (configuration, currently the carried-over project minimum of 6). Full backend suite is now **271 passed / 13 skipped** (57 BE-4 + 214 BE-5) with lint 0 findings and both typechecks passing. See §13.  
**Current status:** BE-4 backend separation from the frontend repository is **executed and verified**, and the backend is now maintained in this standalone repository (`chrisniger/backend`); the old mixed prototype checkout is reference-only. Scene and observation persistence plus database-backed idempotency are implemented against the confirmed Migration 1 schema and covered by 57 mocked tests. Repository hygiene is clean: the frontend `.env` is untracked and ignored, and the backend `.gitignore` protects secret-bearing files. Ingestion-run persistence remains blocked (Migration 1 has no run/status structure) and the confirmed `observed_property.key` values remain unpublished. **Live integration is explicitly PENDING** because the production project is unseeded; development continues and is not blocked by it. The live path is procedurally ready: `docs/BE-4_LIVE_INTEGRATION_RUNBOOK.md` is prepared and unexecuted.

**Checkpoint decision:** BE-4 is held at **“implementation complete, live integration pending.”** No further BE-4 implementation work can be legitimately completed without the missing reference data, the confirmed `observed_property.key` values, and dev/test credentials — see §12.

## 1. Purpose

This document is the living handoff for BE-4. It records:

- confirmed project decisions;
- implementation progress;
- files migrated and changed;
- completed phases;
- pending phases;
- blockers and required inputs;
- test and verification results;
- the next safe implementation action.

Update this document after every BE-4 phase and verification cycle. Do not mark a phase complete until the implementation and its relevant checks have been completed.

## 2. Confirmed Project Decisions

These decisions are authoritative for BE-4:

1. The BE-2 owner has supplied the authoritative Migration 1 definitions for `scene` and `observation`, and has inspected and exported the live production column definitions, constraints, and RLS policies. The tables are **live and unseeded**. The migration files and regenerated Supabase types have still not been pushed to this repository.
2. Do not redesign the received schema. Do not create replacement migrations or competing versions of the confirmed tables.
3. Do not guess unresolved values. In particular, do not guess the `observed_property.key` values, and do not invent a run table, status column, enum, gap-reason field, or a competing idempotency key. Do not create guessed generated database types.
4. The architecture is Supabase Edge Functions + Supabase Postgres/PostGIS.
5. BE-4 Phase 1 indicators are:
   - Turbidity → NDTI
   - Chlorophyll → NDCI
   - Water Extent → NDWI
6. Water Level and Water Extent are different. Water Level is optional and must not block BE-4. NDWI must not be treated as Water Level.
7. Use `deviation_score` / `deviationScore` for deviation-related concepts. Do not introduce `confidence_score` as a synonym.
8. BE-4 must not invent scientific thresholds, baseline methodology, or alert rules. Those belong to BE-5 and must remain configurable.
9. Reuse and refactor the existing Copernicus/Sentinel-2 implementation.
10. The frontend must not be responsible for automatic satellite ingestion. BE-4 must be independently callable.
11. Unusable imagery must produce an application/domain no-data outcome. No zero, stale, synthetic, or guessed satellite values may be persisted or displayed as real measurements.
12. Idempotency must use the confirmed database uniqueness constraints. No application-side duplicate-key strategy may be introduced.
13. Credentials must remain in environment/secret configuration. Use placeholders during development and do not log or expose secrets.
14. New or materially changed code must follow `docs/PROJECT-WIDE CODE DOCUMENTATION STANDARD.md`.
15. Scheduling is DO-3 scope. Alert logic is BE-5 scope. The final dashboard read contract is BE-6 scope.
16. **Frontend and backend are separate repositories, and the separation has now been executed.** This repository is the home of all backend-owned BE-4 code. The frontend repository keeps only browser code and must never import server-only modules, service-role clients, or Edge Function internals.
17. **Missing production seed data is not a reason to stop BE-4 development, and BE-4 must not insert or fabricate production seed data.** Live integration testing stays explicitly pending until the required reference records exist.
18. `baseline_cache` must not be read or modified by BE-4.
19. The frontend checkout's copies of the backend-owned files are retained only as history until cleanup is explicitly approved. Cleanup, deletion, and any frontend removal are **not** approved by this handoff.

## 3. Phase Status

| Phase | Description | Status | Evidence / next requirement |
|---|---|---|---|
| Phase 0 | Repository and requirement verification | **COMPLETE** | Repository, documentation, frontend, Supabase files, Edge Functions, tests, and configuration were inspected. Findings are recorded in `docs/Audit.md`, which is retained in the original prototype checkout and deliberately not carried into this repository. |
| Phase 1 | Confirm BE-4 data contract against authoritative schema | **COMPLETE FOR MIGRATION 1** | `docs/BE-4_DATA_CONTRACT.md` records the confirmed `scene`/`observation` DDL, seeded identifiers, column mapping, scene derivation, and idempotency keys. The live project was inspected and its columns/constraints/RLS exported. Two items remain unresolved (see §5). |
| Phase 1A | Schema-independent provider and processing preparation | **COMPLETE** | Isolated processing/client modules, validation, availability classification, safe provider errors, and mocked tests are in place. |
| Phase 1B | Backend repository separation | **COMPLETE** | Backend-owned functionality is separated into this repository with its own Git metadata, tooling, and documentation. The frontend repository contains no server-only imports. Originals are retained pending cleanup approval. |
| Phase 2 | Environment and configuration | **COMPLETE** | `.env.example` lists server-only placeholders, including the three `BE4_OBSERVED_PROPERTY_KEY_*` entries (blank until BE-2 confirms the values). No `VITE_`-prefixed variables exist in this repository. |
| Phase 3 | Refactor Copernicus provider and processing | **COMPLETE** | `processing.ts` and `client.ts` isolate calculations, response validation, request construction, timeout handling, and typed provider errors. The handler no longer uses `baseline_cache`. |
| Phase 4 | Independent ingestion orchestration | **COMPLETE THROUGH SCENE/OBSERVATION PERSISTENCE** | `ingestion.ts` independently runs provider retrieval, validation, domain transformation, no-data decisions, and persistence handoff. |
| Phase 5 | Cloud and data-quality handling | **COMPLETE AT DOMAIN LEVEL** | Finite-number checks, required-band validation, usable/no-usable classification, and cloud/no-data domain outcomes are implemented without database enum assignment. No observation is written for unusable imagery. |
| Phase 6 | Observation persistence | **PARTIALLY COMPLETE** | `SupabasePersistenceAdapter` persists `scene` and `observation` rows using the confirmed columns, seeded identifiers, and the resolved whole-area feature. Observation writes stop per-indicator where `observed_property.key` is unresolved. Live database integration is explicitly pending (§8). |
| Phase 7 | Idempotency and duplicate protection | **IMPLEMENTED — PENDING LIVE VERIFICATION** | Uses the confirmed unique constraints (`scene` upsert on `region_id,source_id,scene_date`; observation upsert on `property_key,feature_id,source_id,phenomenon_time` with ignore-duplicates). First-run, repeat-run, and overlapping-run behavior is covered by mocked tests. |
| Phase 8 | Ingestion-run tracking | **BLOCKED** | Migration 1 provides no run/status structure. The terminal result is preserved in the pipeline result and structured logs for later connection; no run table, enum, status column, or gap-reason field was created. |
| Phase 9 | Structured logging and error handling | **COMPLETE AT SCHEMA-INDEPENDENT LEVEL** | Typed provider/domain categories, safe error messages, bounded logs, and ingestion summaries omit secrets and raw responses. Persistence failures surface the database message without credentials. |
| Phase 10 | Manual development real-data test | **PENDING LIVE SEED DATA** | Requires the production reference rows (§8), development/test credentials, and a live Copernicus run. Development is not blocked by this. |
| Phase 11 | Repeat-run idempotency test | **MOCK-LEVEL COMPLETE; DATABASE VERIFICATION PENDING** | Mocked tests prove no duplicate scene or observation is created on a repeat or overlapping run; the direct Supabase record-count comparison requires the seeded development/test project. |
| Phase 12 | Cloud/no-data test | **MOCK-LEVEL COMPLETE; DATABASE VERIFICATION PENDING** | Unusable, clouded, empty, and malformed imagery produces `no_data`, writes no scene or observation, and never a fabricated value. Durable status/gap verification requires the confirmed run design. |
| Phase 13 | Failure recovery test | **MOCK-LEVEL COMPLETE** | Provider, configuration, timeout, invalid-response, feature-lookup, scene-write, observation-write, and run-completion failures are covered. Database-backed recovery remains to be exercised against the development/test project. |
| Phase 14 | Automated BE-4 tests | **COMPLETE FOR IMPLEMENTED SCOPE** | 57 tests pass in this repository: 17 processing/client/orchestration, 12 confirmed-schema persistence/idempotency, and 28 mocked end-to-end ingestion integration tests. |
| Phase 15 | Final BE-4 acceptance | **PENDING** | Complete only after live schema verification with seed data, persistence integration, and manual real-data verification. |

## 4. Current Implementation

### Backend modules

```text
supabase/functions/copernicus-data/client.ts
supabase/functions/copernicus-data/processing.ts
supabase/functions/copernicus-data/domain.ts
supabase/functions/copernicus-data/ingestion.ts
supabase/functions/copernicus-data/persistence.ts
supabase/functions/copernicus-data/supabase-store.ts
supabase/functions/copernicus-data/index.ts
supabase/functions/ais-stream/index.ts
```

The implementation provides:

- Copernicus Data Space client-credentials authentication;
- Sentinel-2 Statistics API request construction;
- timeout/deadline handling and typed provider errors;
- provider response and finite-number validation;
- NDTI, NDCI, and NDWI extraction;
- application/domain-level usable, no-data, cloud, and failure outcomes;
- domain observations with provenance and statistical metadata;
- persistence of confirmed `scene` and `observation` rows;
- database-backed idempotency through the confirmed unique constraints;
- an independently callable HTTP entry point with no dashboard dependency.

`persistence.ts` stays free of Edge-runtime imports by depending on a narrow `PersistenceStore` port; `supabase-store.ts` is the only module that talks to Supabase/PostgREST and must never be imported by browser code.

### Persistence behavior

- `scene` is upserted on the confirmed `(region_id, source_id, scene_date)` key; the row id is reused on repeat ingestion.
- The whole-area `feature_of_interest.id` is resolved by the confirmed query at ingestion time and never hard-coded.
- `observation` rows are written for indicators whose `observed_property.key` is configured.
- `std_dev` is stored only when the provider returns a standard deviation; `sample_count` is the minimum valid sample count; `valid_fraction` and `cloud_coverage` are left `NULL` because Migration 1 provides no confirmed denominator or validated cloud value for this request.
- Duplicate observation writes are reported as `duplicatesSkipped` and do not overwrite `created_at` or the stored measurement.

### Explicitly not implemented

- ingestion-run persistence or status mapping;
- generated database types for the confirmed tables;
- replacement migrations;
- a no-data/gap-reason representation;
- reads or writes against `baseline_cache`;
- BE-5 baselines, scoring, deviations, or alerts;
- DO-3 scheduling;
- canonical bounding-box or indicator-weight decisions.

## 5. Confirmed Schema and Remaining Ambiguities

The BE-2 owner supplied the authoritative Migration 1 definitions for `scene` and `observation`, the confirmed seeded identifiers (`region_id = vembanad`, `source_id = sentinel-2-l2a`), the whole-area feature query, and the unique keys used for idempotency. These are recorded verbatim in `docs/BE-4_DATA_CONTRACT.md`.

The live production project was subsequently inspected: the Migration 1 tables, constraints, and RLS policies exist, but the tables are **empty**. No seed or fabricated production data has been inserted by BE-4.

Two items still require BE-2 confirmation:

1. **`observed_property.key` values** for turbidity/NDTI, chlorophyll/NDCI, and water extent/NDWI. BE-4 does not guess them. The keys are read from operator configuration (`BE4_OBSERVED_PROPERTY_KEY_NDTI` / `_NDCI` / `_NDWI`). Any indicator without a configured key is reported as `unresolvedIndicators`; its scene is still persisted and no observation is written.
2. **No-data / run-status representation.** Migration 1 has no run or status structure and `observation.value` is `NOT NULL`. Cloudy or unusable imagery is classified in the domain layer, writes no observation, and the outcome is preserved in the result and logs until the approved migration 2 design exists.

**Migration provenance.** The authoritative BE-2 migration files have **not** been incorporated into this backend repository. This repository carries **no `supabase/migrations/` history**: the only migration present in the original prototype checkout creates `baseline_cache`, which is outside BE-4 and overlaps the forthcoming BE-5/BE-2 baseline design, so it was deliberately **not** carried across and must not be restored (see §6). The confirmed `scene`/`observation` DDL is recorded in `docs/BE-4_DATA_CONTRACT.md` only. Do **not** recreate, reconstruct, or invent BE-2 migration files from that DDL — the authoritative migration files must come from the BE-2 owner.

Until those are resolved, do not create a run table, enum, status column, gap-reason field, guessed `observed_property.key`, or guessed generated types.

## 6. Backend Repository Separation (Executed)

The separation is now executed. This repository is independently installable, testable, and suitable for the Supabase Edge/Deno runtime, and it does not inherit frontend dependencies.

```text
chrisniger/backend              ← this repository (standalone backend, branch main)
(frontend / mixed prototype)    ← separate checkout, reference-only, not developed here
```

Migrated into this repository:

```text
supabase/functions/copernicus-data/*            BE-4 pipeline modules (7 files)
supabase/functions/ais-stream/index.ts          Existing AIS proxy function
supabase/config.toml                            Supabase project configuration
src/test/*                                      Backend test suite (3 files)
.env.example                                    Server-only environment placeholders
docs/BE-4_DATA_CONTRACT.md                      Confirmed BE-2 schema contract
docs/handoff.md                                 This document
package.json / tsconfig*.json / deno.json / eslint.config.js / vitest.config.ts / types/*
```

No migration files were carried across. The authoritative BE-2 migration files have **not** yet been incorporated into this repository, and this repository deliberately carries **no `supabase/migrations/` history**. The prototype checkout's only migration creates `baseline_cache`, which is outside BE-4 and overlaps the forthcoming BE-5/BE-2 baseline design; it is **not** carried here and must not be restored or recreated. The confirmed `scene`/`observation` DDL is recorded in `docs/BE-4_DATA_CONTRACT.md`; do not generate migration files from it.

Not migrated (frontend-owned, and must stay out of this repository): `src/App.tsx`, `src/pages/*`, `src/components/*`, `src/hooks/*`, `src/lib/*`, `src/main.tsx`, `src/integrations/*`, `index.html`, `vite.config.ts`, `tailwind.config.ts`, `postcss.config.js`, and every browser-facing `VITE_`-prefixed variable.

Boundary notes:

- `domain.ts` and the persistence-boundary contracts are backend implementation contracts. Any future shared contract must be transport-safe and separately versioned; the physical schema must not be exposed to the frontend merely to share a response shape.
- `supabase-store.ts` is Edge-runtime-only and is typechecked by `tsconfig.edge.json` (Deno/Edge graph), never by the Node graph.
- No secrets are copied between repositories. This repository contains placeholders only.

### Git repository status

This is the standalone backend repository, cloned from `chrisniger/backend` into the local checkout `blue-sentinel-backend`. Branch **`main`**; **`origin`** is configured for both fetch and push to that URL; **1 commit**; clean working tree; `.env` untracked and ignored. The frontend/mixed prototype checkout is retained as reference only and is no longer a development target.

## 7. Files Changed in This Checkpoint

```text
README.md                                                   (rewritten)
package.json                                                (backend-only tooling)
package-lock.json                                           (regenerated)
.env.example                                                (server-only placeholders)
tsconfig.json                                               (Node project, no DOM)
tsconfig.edge.json                                          (new — Edge/Deno project)
deno.json                                                   (new — Deno task definitions)
eslint.config.js                                            (backend-only, no React)
vitest.config.ts                                            (Node test environment)
types/deno.d.ts                                             (documented shim)
types/edge-modules.d.ts                                     (new — npm: specifier bridge)
src/test/copernicus-processing.test.ts                      (synced from frontend checkpoint)
src/test/copernicus-persistence.test.ts                     (new in backend)
src/test/copernicus-ingestion-integration.test.ts           (new)
docs/BE-4_DATA_CONTRACT.md                                  (new in backend)
supabase/functions/copernicus-data/client.ts                (fetch input type made runtime-portable)
supabase/functions/copernicus-data/domain.ts                (synced)
supabase/functions/copernicus-data/ingestion.ts             (synced)
supabase/functions/copernicus-data/persistence.ts           (synced)
supabase/functions/copernicus-data/index.ts                 (synced)
supabase/functions/copernicus-data/supabase-store.ts        (new in backend)
docs/handoff.md                                             (this document)
```

No migration, generated database type file, `baseline_cache` definition, frontend component, or repository move/delete operation was changed. No production database record was created or seeded.

### Stabilization checkpoint (2026-09-15)

```text
.gitignore                                    (hardened: secret-bearing file patterns)
docs/handoff.md                               (this document — final BE-4 checkpoint)
docs/BE-4_LIVE_INTEGRATION_RUNBOOK.md         (new — prepared, NOT executed)
```

Frontend repository (hygiene only, no backend-owned file deleted):

```text
.gitignore                                    (.env / .env.* ignored, !.env.example kept)
.env                                          (removed from Git tracking via `git rm --cached`; local file preserved)
```

No functionality was added in this checkpoint. Because live integration is blocked on reference data, the work was limited to repository hygiene, verification, and operational readiness.

### Repository-state checkpoint (2026-09-15)

```text
docs/handoff.md                               (this document — repository-state drift corrected)
```

The backend was accepted as the authoritative standalone workspace after a fresh clone into
`blue-sentinel-backend` was verified: branch `main`, `origin` → `chrisniger/backend`, dependencies
installed, `.env` untracked, and the full BE-4 suite reproduced (**57/57**). Only repository-state
statements (§5, §6, §9, §11) were corrected; no historical technical decision was rewritten, and no
code, test, Supabase resource, deployment, or seed data was touched.

## 8. Live Integration Status: PENDING

Live integration has **not** been run and is explicitly pending. This is a scheduling dependency, not a design blocker, and it does not halt backend development.

Cause: the Migration 1 tables exist in production but are unseeded. The following reference rows must exist before a run can complete:

| Missing reference record | Blocks |
|---|---|
| `region` row with `id = 'vembanad'` | `scene.region_id` FK, feature lookup |
| `source` row with `id = 'sentinel-2-l2a'` | `scene.source_id`, `observation.source_id` FKs |
| `feature_of_interest` row for `vembanad`, `kind = 'whole_area'` | `observation.feature_id`; absent it raises `MissingFeatureOfInterestError` before any write |
| `observed_property` rows and their confirmed `key` values | every `observation.property_key` write |

BE-4 does not create or fabricate these rows.

The **prepared, unexecuted** execution procedure is `docs/BE-4_LIVE_INTEGRATION_RUNBOOK.md`. It verifies the reference records and exact keys, configures dev/test credentials server-side, deploys/serves the function, ingests one real Sentinel-2 result, inspects the resulting `scene` and `observation` rows, reruns identically, checks that row counts do not increase, tests cloudy/no-data behavior, proves no fabricated observation exists, captures logs, and produces the acceptance evidence table. It does not seed data and must not run against production.

## 9. Verification History

| Check | Result | Notes |
|---|---|---|
| `npm test` | **PASSED** | 3 test files; **57 tests passed** (17 processing/client/orchestration, 12 persistence/idempotency, 28 integration). |
| `npm run lint` | **PASSED** | Backend-only ESLint configuration, no findings. |
| `npm run typecheck` | **PASSED** | Node project over the BE-4 modules and tests; no errors. |
| `npm run typecheck:edge` | **PASSED** | Edge/Deno project over `supabase/functions/**`, including `index.ts`, `supabase-store.ts`, and `ais-stream`; no errors. |
| `deno task check` | **NOT RUN** | Deno/Supabase CLI is not installed in this environment; run it in an Edge-capable environment. |
| Live Copernicus integration | **NOT RUN** | No live integration was requested. |
| Supabase database integration | **PENDING LIVE SEED DATA** | Production tables confirmed to exist but empty; no live schema or record-count verification performed. |
| Repeat-run idempotency against Supabase | **PENDING LIVE SEED DATA** | Proven with mocked confirmed unique keys; the direct record-count comparison requires the seeded development/test project. |
| Frontend server-only import check | **PASSED** | No frontend module imports a server-only BE-4 module; only test files reference them. |
| Frontend `.env` Git hygiene | **FIXED** | `.env` added to the frontend `.gitignore` and removed from Git tracking with `git rm --cached` (local file preserved; removal staged, not committed). `.env.example` remains tracked. Committed history still contains the old `.env`, so the Supabase publishable/anon values it held should be rotated as a precaution. |
| Backend `.gitignore` secret coverage | **VERIFIED / HARDENED** | `.env`, `.env.*` (with `!.env.example`), `*.local`, `*.pem`, `*.key`, `secrets.json`, and `service-account*.json` are all ignored, confirmed with `git check-ignore`. No local secret files are present and no hardcoded secrets were found in source. |
| Backend Git remote | **CONNECTED** | `origin` → `https://github.com/chrisniger/backend.git` (fetch and push); branch **`main`**; 1 commit; clean working tree. |
| State re-verification (2026-09-15) | **PASSED** | Full backend suite re-run after the stabilization checkpoint: lint 0 findings, Node + Edge typechecks pass, 57/57 tests; frontend regression suite 30/30. Confirms no drift between the documented state and the working tree. |
| Fresh standalone clone verification (2026-09-15) | **PASSED** | Clean clone of `chrisniger/backend` into `blue-sentinel-backend`: `npm ci` (165 packages), lint 0 findings, Node + Edge typechecks pass, **57/57** tests — identical to the documented BE-4 baseline. `deno task check` remains **NOT RUN** (no Deno/Supabase CLI in this environment). |
| BE-5 V1 alignment (2026-09-15) | **PASSED** | `baseline-alerts/` aligned to `docs/BE-5_BASELINE_AND_ALERT_V1.md`: lint 0 findings, Node + Edge typechecks pass, **126/126** tests (57 BE-4 + 69 BE-5). Module-level only — no database integration was performed. |
| BE-5 V1 alert persistence contract (2026-09-15) | **PASSED (unit level only)** | Water extent direction resolved as `+1`; proposed migration `supabase/migrations/20260915120000_be5_alert_persistence.sql` and contract `docs/BE-5_ALERT_PERSISTENCE_V1.md` added with the AlertSink adapter, observation source and Edge entrypoint. Lint 0 findings, Node + Edge typechecks pass, **183/183** tests. **No migration was applied and no live database was touched.** |
| BE-5 dev/test preparation (2026-09-15) | **PREPARED, UNEXECUTED** | `docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md` (migration steps, verification queries, 12 scenarios, evidence table, rollback) and `src/test/be5-live-integration.test.ts` (opt-in, **13 tests skipped** without a dev/test project). Suite still **183/183** with `CHECK_EXIT=0`. |
| BE-5 V1.1 seasonal baseline method (2026-09-16) | **PASSED at unit level** | Seasonal monthly baseline is primary, rolling retained as the fallback with `baseline_quality=fallback` and alerting disabled, and the confirmed aggregation rule (all valid same-month observations across 3 years) implemented and tested. The minimum seasonal sample count stays configurable pending the team's answer; no threshold was invented and no database was touched. Lint 0 findings, Node + Edge typechecks pass, **271 passed / 13 skipped** (57 BE-4 + 214 BE-5). |

## 10. Acceptance Checklist

### Completed

- [x] Existing Copernicus implementation reused/refactored.
- [x] Confirmed Migration 1 schema inspected and documented.
- [x] Live column/constraint/RLS export reviewed; missing seed data recorded as a dependency, not a stop condition.
- [x] Backend functionality separated from the frontend repository into this repository.
- [x] Backend repository installs, lints, typechecks, and tests independently of the frontend.
- [x] Edge entrypoints typechecked in a separate Edge/Deno project from the Node project.
- [x] No frontend code imports server-only Supabase/service-role modules.
- [x] Secrets remain server-side; this repository contains placeholders only and has no `VITE_` variables.
- [x] Confirmed seeded region/source identifiers used.
- [x] Whole-area feature resolved by the confirmed query.
- [x] Scene persistence implemented against confirmed columns.
- [x] Observation persistence implemented against confirmed columns.
- [x] Database-backed idempotency uses the confirmed unique constraints only.
- [x] Numeric/NaN/Infinity validation in place.
- [x] Unusable/cloudy imagery produces no observation and no fabricated value.
- [x] Unresolved `observed_property.key` values reported rather than guessed.
- [x] Persistence failures reported as failures, never silent success.
- [x] Secret-safe error categories and logging.
- [x] Tests cover first insert, repeat and overlapping ingestion, persistence failures, missing feature of interest, unresolved property keys, unusable imagery, and the Copernicus failure taxonomy.
- [x] Data contract, README, and handoff documentation updated.

### Pending live seed data / BE-2

- [ ] Production reference rows seeded by the DB owner (`region`, `source`, `feature_of_interest`, `observed_property`).
- [ ] Confirmed `observed_property.key` values supplied and configured.
- [ ] Live Copernicus development run.
- [ ] Development/test Supabase persistence integration.
- [ ] Direct repeat-run idempotency verification in Supabase.
- [ ] Migration 2 no-data / ingestion-run representation implemented.
- [ ] Manual real-data test passed.
- [ ] Final BE-4 acceptance test passed.

### Not approved at this checkpoint

- [ ] Cleanup/deletion of the duplicated backend-owned files remaining in the frontend checkout.
- [ ] Any production seed data insertion by BE-4.

## 11. Immediate Next Actions

1. **Run the prepared live integration runbook** (`docs/BE-4_LIVE_INTEGRATION_RUNBOOK.md`) once its §1 preconditions are met. Do not seed data; do not run against production.
2. Request the authoritative BE-2 migration files from the BE-2 owner and incorporate them into this repository when supplied. Do not recreate them from the confirmed DDL, and do not restore the prototype `baseline_cache` migration (§6).
3. Ask BE-2 to confirm the three `observed_property.key` values and the migration 2 no-data/run-status design; wire the confirmed values into the `BE4_OBSERVED_PROPERTY_KEY_*` configuration and connect the preserved run result.
4. Run `deno task check` in an Edge-capable environment to validate the entrypoints with the real Deno toolchain.
5. Rotate the Supabase publishable/anon values that were previously committed in the frontend `.env` history, as a precaution.
6. Once the backend read/ingestion contract is stable, update frontend consumption separately (BE-6 scope); do not share the physical schema with the browser.

## 12. BE-4 Checkpoint Decision

**BE-4 is held at “implementation complete, live integration pending.”**

There is **no remaining BE-4 implementation work that can be legitimately completed while the reference data is absent.** Everything that does not depend on live data is already implemented and verified: the provider client, NDTI/NDCI/NDWI processing, independent ingestion orchestration, confirmed-schema scene/observation persistence, and database-backed idempotency. The only open items are live-dependent or out of scope:

| Remaining item | Status | Blocker |
|---|---|---|
| Run one real Sentinel-2 ingestion and verify scene/observation rows | PENDING | Requires seeded dev/test reference rows + credentials |
| Confirm repeat-run counts do not increase in a real database | PENDING | Same as above |
| Verify cloudy/no-data behavior against a real database | PENDING | Same as above |
| Write observations for all three indicators | PARTIAL | Requires the confirmed `observed_property.key` values |
| Ingestion-run/status persistence (Phase 8) | BLOCKED | Requires Migration 2 design from BE-2 |
| Migration 2, BE-5, DO-3, `baseline_cache` | OUT OF SCOPE | Explicitly excluded from BE-4 |

Until the reference rows, keys, and credentials exist, the correct action is to hold — not to add speculative functionality. The runbook makes the resume path executable in a single sitting.

## 13. BE-5 — Baseline & Alert Logic (V1)

**Authority:** `docs/BE-5_BASELINE_AND_ALERT_V1.md`, updated for the baseline method by `docs/BE-5_BASELINE_AND_ALERT_V1_1.md` (V1.1 addendum, seasonal bias/seasonal baseline design). The V1 specification supersedes the earlier BE-5 draft and resolves the threshold parameters that were previously held pending approval.

**V1.1 baseline method (2026-09-16).** The **seasonal monthly** baseline is now the primary Vembanad method: each indicator is judged against the same calendar month in previous years, so a monsoon-driven reading is not compared with a 90-day window that blends pre-monsoon and monsoon conditions. The V1 rolling 90-day method is **retained, not deleted**, as the **fallback** for a feature/zone with no seasonal history yet (a zone added later, or a future region); a fallback reading is reported as `baseline_method=rolling_fallback` with `baseline_quality=fallback`, keeps a provisional deviation score, and **raises no alert**. New modules: `baseline-method.ts` (policy + fallback selection + quality/alerting), `seasonal-baseline.ts` (seasonal scope + confirmed aggregation rule + recalculation trigger), `baseline-selection.ts` (primary → fallback routing).

**Confirmed rule — implemented.** A calendar month contributes **all** its valid same-month observations across the previous 3 same-calendar-month periods (September 2026 → all valid September 2023 + 2024 + 2025 scenes pooled), *not* one monthly aggregate per year, and the evaluation year's own month is excluded from its own baseline. The rule lives in `sameMonthObservationsEstimator`; the `SeasonalEstimator` port stays open for a reviewed change. Thin, malformed or unresolved seasonal history does **not** fall back to rolling — only the complete absence of seasonal history does.

**One open decision.** The minimum valid same-month observations for a seasonal baseline is not confirmed. It is explicit configuration (`BE5_SEASONAL_MINIMUM_SAMPLES`), defaulted to the carried-over project minimum of 6 rather than a newly invented threshold; below it the method reports `insufficient_seasonal_history`. With the default and 3 contributing years, at least 2 valid same-month scenes per year are required.

**Modules** (`supabase/functions/baseline-alerts/`, pure and schema-independent):

| Module | Responsibility |
|---|---|
| `domain.ts` | Indicator scope, feature scope, direction, unavailable reasons, alert candidates |
| `config.ts` | Approval marker, V1 engineering defaults, thresholds, Moderate/High band rules |
| `baseline-method.ts` | V1.1 method policy, self-fallback normalization, fallback selection rule |
| `seasonal-baseline.ts` | V1.1 seasonal calendar-month/year scope, the confirmed same-month aggregation rule, year grouping and the recalculation trigger |
| `baseline-selection.ts` | V1.1 primary → fallback routing and `baseline_quality` assignment |
| `baseline.ts` | Retained rolling fallback: mean + sample standard deviation, windowing, reference range |
| `deviation.ts` | Directional score `deviation_score = direction × z` |
| `rules.ts` | Configurable rules, inclusive thresholds, single-alert-per-indicator collapse |
| `alerts.ts` | `AlertSink` port plus an in-memory reference implementation |
| `evaluation.ts` | Per-indicator orchestration and explicit unavailable-state bookkeeping |

**V1/V1.1 values now carried as configuration** (V1 §13/§18, V1.1 addendum): primary method `seasonal_monthly`, fallback `rolling_window` at `baseline_quality=fallback`, seasonal span `3` years, seasonal minimum samples `6` (open, overridable), 90-day rolling window, minimum 6 valid rolling observations, sample standard deviation, reference range `mean ± 2·std_dev`, Moderate threshold `2.0`, High threshold `3.0`. Every one remains overridable through `buildV1Config()` and the `BE5_*` environment variables; no scientific constant is embedded in the calculation or rule algorithms. Baselines are scoped per `property_key + feature_id`, and the current observation is excluded from its own baseline.

**Acceptance status**

| Criterion | Status |
|---|---|
| AC1 — normal range matches a manual check | **MET at module level.** Mean, sample standard deviation and the `mean ± 2·sd` reference range are asserted against hand-calculated fixture values. |
| AC2 — out-of-range reading creates exactly one alert, no duplicate on re-run | **MET** for all three Phase 1 indicators. Duplicate protection is now implemented against the proposed `alert_observation_rule_key` unique constraint via an ignore-duplicates insert (see §13.1); the live database has not yet been exercised. |
| AC3 — no coliform / dissolved oxygen / salinity logic active | **MET.** Disabled Phase 2 placeholders; supplying such an observation cannot produce a Phase 1 alert. |

### 13.1 Water extent direction — resolved

V1 §6 left the water indicator's adverse direction to configuration. It is now resolved as **`+1`**: for the Vembanad Phase 1 flood/storm-risk use case, a rise in NDWI-derived water extent above the historical baseline is treated as the adverse direction.

This is a **V1 engineering interpretation for flood/storm-risk alerting, not a universal environmental claim** — NDWI water extent responds to tide, inflow and seasonal inundation, so a rise is not inherently adverse in every context. It remains configurable per indicator (`BE5_INDICATOR_DIRECTION`, e.g. `water_extent=-1`) and can be switched off (`BE5_INDICATORS_DISABLED`). All three Phase 1 indicators now run end to end through deviation and alert evaluation, with tests covering a rise (adverse) and an equal fall (benign).

### 13.2 BE-5.6 — alert persistence contract (PROPOSED)

The live audit confirmed only the empty legacy `baseline_cache` exists, with no normalized baseline table, alert table, alert-rule table, alert enum, database function/trigger or duplicate-alert constraint.

- **Contract:** `docs/BE-5_ALERT_PERSISTENCE_V1.md`.
- **Migration:** `supabase/migrations/20260915120000_be5_alert_persistence.sql` — **PROPOSED and UNDEPLOYED.** It creates `alert_rule` and `alert`, including the `alert_observation_rule_key` unique constraint on `observation_id + rule_id` that preserves the existing V1 identity.
- **No baseline table.** Baselines stay calculated on demand from historical `observation` rows; a normalized baseline table is not required for BE-5 V1 and would introduce a cache-invalidation problem.
- **`baseline_cache` untouched** — not used, not migrated, not dropped.
- **RLS enabled with no policy attached, by design.** The architecture is **BE-5 → Supabase → BE-6 Dashboard API → FE-3**. Alerts are read by the BE-6 API with the server-side service role; FE-3 must not read the alert tables from the browser, so no authenticated/anonymous read policy is added — adding one would create the browser-side database dependency this design avoids. RLS stays enabled so the default grants are inert.

New modules: `alert-persistence.ts` (port, row mapping, `SupabaseAlertSink` adapter), `supabase-alert-store.ts` (the only PostgREST-touching module), `alert-run.ts` (loads the current observation and 90-day history, syncs the rule catalogue, evaluates, persists), `env-config.ts` (V1 configuration from optional environment variables) and `index.ts` (HTTP boundary).

**Deliberately not done**

- **The migration is not applied.** It requires **shared database migration review / dev-test validation** and a development/test project; nothing was pushed, deployed or seeded, and the live project was not modified.
- **No `baseline_cache` dependency.** It stays legacy prototype evidence; no BE-5 module reads or writes it.
- **No BE-6 API or FE-3 frontend work.** The read query is documented only; no browser-facing contract was implemented.
- **No invented values.** No key, threshold or direction is guessed: an unresolved `observed_property.key` is reported as unresolved, and a malformed BE-5 environment value fails the request instead of falling back silently.

**Blocking inputs:** **shared database migration review / dev-test validation** and application of the proposed migration to a development/test project, and the confirmed `observed_property.key` values before observations can actually be read for analysis. The BE-5 baseline and alert design is owned and defined by this workstream; the BE-2 Migration 1 tables are consumed read-only. BE-5.6 is **contract-complete and unit-tested, but not yet exercised against a live database.**
