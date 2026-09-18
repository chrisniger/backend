# Blue Sentinel — Backend

Backend repository for the Blue Sentinel / Maritime Intelligence Platform, Vembanad Lake Phase 1.
It owns the Supabase Edge Functions, the **BE-4 automatic satellite ingestion pipeline** and the
**BE-5 baseline and alert logic**. Start with [`docs/backend_handoff.md`](docs/backend_handoff.md) for
overall backend status.

The frontend dashboard lives in a separate repository. Nothing in this repository serves browser code,
and nothing here may be imported by browser code.

---

## 1. Repository layout

```text
.
├── deno.json                     Deno/Edge task definitions (check, lint, test)
├── package.json                  Backend-only tooling and check commands
├── tsconfig.json                 Node-side project: BE-4 + BE-5 modules and their tests
├── tsconfig.edge.json            Edge/Deno project: function entrypoints
├── vitest.config.ts              Node test environment (no DOM)
├── eslint.config.js              Backend-only ESLint (no React/JSX)
├── types/
│   ├── deno.d.ts                 Minimal Deno runtime shim
│   └── edge-modules.d.ts         Bridge for the Deno-only `npm:` specifiers
├── docs/                         Essential engineering documentation only
│   ├── backend_handoff.md        Backend-wide status, blockers and next actions (start here)
│   ├── handoff.md                BE-4 detail record: decisions, phases, acceptance checklist
│   ├── BE-4_DATA_CONTRACT.md     Confirmed BE-2 Migration 1 scene/observation contract
│   ├── BE-4_LIVE_INTEGRATION_RUNBOOK.md  BE-4 procedure and bounded dev/test acceptance evidence
│   ├── BE-5_BASELINE_AND_ALERT_V1.md     BE-5 V1 specification (design boundary)
│   ├── BE-5_ALERT_PERSISTENCE_V1.md      BE-5 alert persistence contract (proposed)
│   ├── BE-5_LIVE_INTEGRATION_RUNBOOK.md  BE-5 dev/test procedure and acceptance evidence
│   ├── BE-6_DASHBOARD_API_V1.md          BE-6 server-side dashboard response contract
│   ├── BE-6_INPUT_HANDOFF.md             BE-4/BE-5 data-contract handoff to BE-6
│   ├── BE-6_Audit.md                     BE-6 pre-integration audit checklist
│   └── PROJECT-WIDE CODE DOCUMENTATION STANDARD.md  Code documentation standard
├── src/test/                     Backend test suite
│   ├── copernicus-processing.test.ts          BE-4 processing + client + orchestration
│   ├── copernicus-persistence.test.ts         BE-4 confirmed-schema persistence + idempotency
│   ├── copernicus-ingestion-integration.test.ts  BE-4 end-to-end mocked ingestion
│   ├── be5-fixtures.ts / be5-alert-store-fixture.ts   BE-5 test fixtures
│   ├── be5-baseline.test.ts / be5-deviation.test.ts   BE-5 baseline + deviation arithmetic
│   ├── be5-alert-rules.test.ts / be5-evaluation.test.ts  BE-5 rules, bands, unavailable states
│   ├── be5-alert-persistence.test.ts / be5-alert-run.test.ts  BE-5 persistence + run
│   ├── be5-env-config.test.ts                 BE-5 environment configuration
│   └── be5-live-integration.test.ts           BE-5 live scenarios (opt-in, skips without a dev project)
└── supabase/
    ├── config.toml               Supabase project config (production ref deliberately NOT pinned)
    ├── migrations/
    │   └── 20260915120000_be5_alert_persistence.sql   PROPOSED BE-5 migration (not applied)
    └── functions/
        ├── ais-stream/index.ts   AISStream live vessel proxy
        ├── copernicus-data/      BE-4 satellite ingestion
        │   ├── index.ts          HTTP entry point (independently callable)
        │   ├── client.ts         Copernicus auth + Statistics API transport
        │   ├── processing.ts     Response validation, evalscript, NDTI/NDCI/NDWI
        │   ├── domain.ts         Schema-independent domain types
        │   ├── ingestion.ts      Ingestion orchestration
        │   ├── persistence.ts    Persistence boundary + confirmed-schema mapping
        │   └── supabase-store.ts PostgREST store (Edge-runtime only)
        └── baseline-alerts/      BE-5 baseline & alert logic
            ├── index.ts          HTTP entry point
            ├── domain.ts         Indicators, direction, unavailable reasons, alert candidates
            ├── config.ts         V1.1 defaults, baseline method, thresholds, band rules
            ├── baseline-method.ts    V1.1 method policy + fallback selection rule
            ├── seasonal-baseline.ts  V1.1 same-calendar-month scope + confirmed aggregation rule
            ├── baseline-selection.ts V1.1 primary -> fallback routing
            ├── baseline.ts       Retained rolling fallback: mean + sample std dev, windowing
            ├── deviation.ts      Directional deviation_score = direction x z
            ├── rules.ts          Configurable rules, inclusive bands, single-alert collapse
            ├── alerts.ts         AlertSink port + in-memory reference implementation
            ├── evaluation.ts     Per-indicator orchestration and unavailable-state bookkeeping
            ├── alert-run.ts      Loads observations, syncs rules, evaluates, persists
            ├── alert-persistence.ts  Persistence port, row mapping, SupabaseAlertSink
            ├── env-config.ts     V1 configuration from optional environment variables
            └── supabase-alert-store.ts  PostgREST store for alerts (Edge-runtime only)
        └── dashboard-api/        BE-6 read-only dashboard API
```

---

## 2. Requirements

- **Node.js 20+** (developed on Node 24) with npm, for the test/lint/typecheck tooling.
- **Deno or the Supabase CLI**, only needed to run or deploy the Edge Functions locally.
- Copernicus and Supabase credentials, supplied only through the function secret store.

---

## 3. Commands

```bash
npm install

npm run check          # lint + typecheck + edge typecheck + tests
npm test               # backend test suite
npm run test:watch     # watch mode
npm run lint           # ESLint (backend-only config)
npm run typecheck      # Node project: BE-4 modules + tests
npm run typecheck:edge # Edge/Deno project: function entrypoints
```

With Deno installed, the Edge runtime can also be checked with the real toolchain:

```bash
deno task check   # deno check on the two function entrypoints
deno task lint
```

This repository has **no dependency on the frontend workspace**. It does not consume Vite, React,
Tailwind, or any browser build tooling, and it installs independently.

---

## 4. Two TypeScript projects (why `typecheck` and `typecheck:edge` are separate)

| Project | Covers | Runtime |
|---|---|---|
| `tsconfig.json` | BE-4 processing/client/orchestration/persistence modules and the test suite | Node (Vitest) |
| `tsconfig.edge.json` | `supabase/functions/**` entrypoints, including `index.ts`, `supabase-store.ts`, and `ais-stream` | Supabase Edge (Deno) |

The Edge graph is deliberately isolated:

- it is the **only** graph that includes `Deno.serve`, the Deno `npm:` import specifiers, and the
  `types/deno.d.ts` shim;
- it sets `types: []`, so `@types/node` cannot leak Node assumptions into Edge code;
- the Node graph never includes the Edge entrypoints, so browser/Node configuration cannot silently
  typecheck server code.

`supabase-store.ts` imports `npm:@supabase/supabase-js@2`, a Deno-only specifier. It is bridged to the
real library types by `types/edge-modules.d.ts`, which is why `@supabase/supabase-js` is a
**devDependency used only for typechecking** — the Edge runtime supplies the implementation at
deploy time.

---

## 5. Environment and secrets

Copy `.env.example` into the secure environment used by the Edge Functions. It contains placeholders
only.

Rules enforced by this repository:

- every variable here is **server-only** — there are no `VITE_`-prefixed variables in this repository;
- `COPERNICUS_CLIENT_SECRET` and `SUPABASE_SERVICE_ROLE_KEY` must never be logged, returned in a
  response, or committed;
- provider and persistence failures are classified into safe categories, and error messages are
  redacted (`Bearer …` and `*_secret=`/`token=` patterns) before they reach a result or a log;
- structured logs (`safeIngestionLog`) contain request scope, status, counts, and error categories
  only — never a message body, token, or raw provider response.

---

## 6. BE-4 pipeline

Flow:

```text
HTTP request (or the DO-3 scheduler later)
  → index.ts                 parse/validate the ingestion request
  → ingestion.ts             orchestrate the run through provider + persistence ports
  → client.ts                Copernicus OAuth + Statistics API request
  → processing.ts            validate the response, classify usability, extract NDTI/NDCI/NDWI
  → domain.ts                schema-independent DomainObservation values
  → persistence.ts           map to the confirmed scene/observation columns
  → supabase-store.ts        PostgREST upserts against the confirmed schema
```

Phase 1 indicators and the columns they persist to are documented in
[`docs/BE-4_DATA_CONTRACT.md`](docs/BE-4_DATA_CONTRACT.md).

### Behavior guarantees

- **No fabricated values.** Cloudy, masked, empty, malformed, or non-finite results are classified as
  `no_data` in the domain layer. No observation row is written — no zero, no `NULL`, no synthetic,
  no stale, no partial-average substitute.
- **Database-enforced idempotency.** Duplicate protection uses only the confirmed unique constraints:
  scenes upsert on `(region_id, source_id, scene_date)`, observations upsert on
  `(property_key, feature_id, source_id, phenomenon_time)` with duplicates ignored. There is no
  application-side "check then insert" and no competing key. A repeat run never rewrites `created_at`
  or the stored measurement.
- **Fail closed.** Missing Supabase configuration selects `UnconfiguredPersistenceAdapter`, which
  refuses to write rather than guessing a table shape. A missing whole-area feature of interest fails
  the run *before* any write, so no orphaned scene is left behind.
- **Honest gaps.** `observed_property.key` values are not guessed. An indicator without a configured
  key is reported as `unresolvedIndicators`; its scene is still persisted and no observation is
  written.
- **Independent callability.** The function is invoked over HTTP and does not depend on the dashboard
  or on any page load.

---

## 7. Current status

Implemented and covered by tests:

- Copernicus client-credentials authentication and Sentinel-2 Statistics request construction;
- response validation, finite-number checks, and usability classification;
- NDTI, NDCI, and NDWI extraction and provenance metadata;
- independent ingestion orchestration behind provider and persistence ports;
- `scene` and `observation` persistence against the confirmed Migration 1 columns;
- database-backed idempotency through the confirmed unique constraints;
- safe error classification, redaction, and bounded structured logs.

Deliberately **not** implemented:

- ingestion-run persistence or status mapping (Migration 1 has no run/status structure);
- generated database types, replacement migrations, or an invented no-data/gap-reason field;
- any read or write of `baseline_cache`;
- BE-5 baselines, deviation scoring, thresholds, or alerts;
- DO-3 scheduling or deployment;
- frontend/dashboard code of any kind.

---

## 8. Live integration status: PENDING

Live integration testing has **not** been run and remains explicitly pending.

Reason: live integration has not been run. The Phase 1 reference data is now confirmed; the dev/test
target still needs credentials and a read-only preflight verification before a run:

| Confirmed reference data | Required verification |
|---|---|
| `region` row `vembanad` | `scene.region_id` foreign key, feature lookup |
| `source` row `sentinel-2-l2a` | `scene.source_id`, `observation.source_id` foreign keys |
| whole-area `feature_of_interest` for `vembanad` | `observation.feature_id` |
| active `observed_property` rows `ndti` / `ndci` / `ndwi` | every `observation.property_key` write |

This repository does **not** create or fabricate seed data. Live verification remains pending until a
development/test project and credentials are supplied; BE-4 behavior is proven through the mocked suite
in the meantime.

This repository deliberately carries **no BE-2 migration files**: the authoritative
`scene`/`observation` migration files and regenerated server-side types have not been published.

It carries exactly one migration of its own,
`supabase/migrations/20260915120000_be5_alert_persistence.sql`, which is **new BE-5 work, PROPOSED and
undeployed**. It is not a reconstruction of any BE-2 migration, and it must not be applied before
shared database migration review / dev-test validation — and never to production.

The only migration in the original prototype checkout creates `baseline_cache`. Its provenance is the
prototype build history, not BE-2, so it has **not** been carried here and must not be treated as an
authoritative BE-2 migration. BE-2 owns the confirmed `scene`/`observation` schema (Migration 1). Do not
create replacement BE-2 migrations and do not modify the prototype migration.

---

## 9. Testing

```bash
npm test
```

The ordinary suite (**290 passing**, 23 skipped) runs without credentials,
network, or a database. The skipped cases are opt-in dev/test live suites:

| File | Tests | Covers |
|---|---|---|
| `copernicus-processing.test.ts` | 17 | calculations, validation, usability classification, client auth/transport, orchestration outcomes |
| `copernicus-persistence.test.ts` | 12 | confirmed-schema mapping, idempotency, persistence failures, unresolved keys, unusable imagery |
| `copernicus-ingestion-integration.test.ts` | 28 | multi-day ingestion, duplicate runs, every persistence failure stage, cloud/no-data outcomes, partial key resolution, Copernicus failure taxonomy, secret redaction |
| `be5-baseline.test.ts` | 20 | mean + sample standard deviation, manual-check reference range, window/feature scope, self-exclusion, insufficient history |
| `be5-deviation.test.ts` | 9 | directional `deviation_score = direction x z`, zero variance, non-finite input, unresolved direction |
| `be5-alert-rules.test.ts` | 13 | inclusive band thresholds, operators, disabled rules, fallback alert suppression, single-alert-per-indicator collapse |
| `be5-evaluation.test.ts` | 31 | V1 configuration, per-indicator isolation, Moderate/High bands, water extent end-to-end, unavailable states, Phase 2 exclusion |
| `be5-alert-persistence.test.ts` | 10 | proposed alert/rule column mapping, duplicate protection, adapter failures, rule sync |
| `be5-alert-run.test.ts` | 37 | observation loading, target-observation time anchoring, source selection, explicit-time validation, rule sync, first alert, repeat-run dedup, bands, water extent, unavailable states, persistence failures, V1.1 method plumbing |
| `be5-env-config.test.ts` | 32 | V1 defaults, V1.1 method/quality/seasonal overrides, numeric/direction/rule/indicator overrides, malformed-value rejection |
| `be5-seasonal-baseline.test.ts` | 32 | confirmed same-month aggregation, seasonal scope and exclusions, configurable minimum samples, recalculation trigger |
| `be5-baseline-method.test.ts` | 23 | V1.1 policy resolution, self-fallback normalization, fallback selection, quality/alerting, reported method names, lookback resolution |
| `be5-baseline-selection.test.ts` | 14 | primary/fallback routing, quality labelling, fallback alert suppression, method provenance, end-to-end method selection |
| `be5-live-integration.test.ts` | 13 skipped | 12 documented live BE-5 scenarios implemented as 13 isolated test cases (water rise/fall are separate); opt-in only, skipped unless `BE5_LIVE_*` is set |
| `be6-dashboard-api.test.ts` | 12 | Dashboard DTO, availability, bounded query validation, source filtering, alerts, unavailable values, and failure handling |
| `be6-live-integration.test.ts` | 2 skipped | Read-only dev/test dashboard validation; opt-in only, skipped unless `BE6_LIVE_VALIDATE=1` |

The BE-4 integration suite replaces exactly two boundaries — the Copernicus provider (mocked HTTP) and the
database (a fake implementing the `PersistenceStore` port that reproduces the confirmed unique-key
behavior). Everything between them is the real implementation. The BE-5 suites work the same way: the
calculation, rule and run modules are real, with only the alert store and observation source faked.

The live suite never runs by accident — it skips itself when the `BE5_LIVE_*` variables are absent. See
[`docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md`](docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md).

BE-4, BE-5, and BE-6 live dev/test validation has passed. See the workstream
runbooks and `docs/backend_handoff.md` for the evidence and remaining
ingestion-run/status design gap.

---

## 10. Architectural boundaries

- Backend runtime: Supabase Edge Functions + Supabase Postgres/PostGIS.
- Water Extent (NDWI) is **not** Water Level. Water Level is optional and does not block BE-4.
- `domain.ts` is a backend implementation contract, not a frontend response shape. A future shared
  contract must be transport-safe and separately versioned; the physical schema must not be exposed to
  the frontend to share a response shape.
- BE-5 baselines, deviation scoring and alert rules are implemented in this repository. Every scientific
  parameter stays configuration rather than code, and the V1/V1.1 values are pilot engineering defaults,
  not calibrated environmental limits.
- V1.1 baseline methods: the **seasonal monthly** baseline is the primary Vembanad method, built from
  **all valid observations of the same calendar month** over the previous 3 years. The 90-day rolling
  window is retained as the fallback for a zone/region with no seasonal history yet; a fallback reading
  is reported as `baseline_method=rolling_fallback` / `baseline_quality=fallback`, keeps its provisional
  deviation score, and raises **no alert**. The current seasonal minimum is six pooled valid observations;
  January real-data acceptance passed, while other calendar months remain operational backfill work.
- Alerts are read through the BE-6 Dashboard API, never from the browser: the `alert` tables have RLS
  enabled with no policy on purpose.
- Scheduling is DO-3 scope.

---

## 11. Deployment safety: production is never the default

This repository deliberately **does not pin the production project ref** in `supabase/config.toml`.
When a project ref is present, the Supabase CLI treats it as the implicit default target, so an
ordinary command such as `supabase functions deploy <name>` or `supabase db push` would act on the
production Blue Sentinel project without anyone choosing to. Leaving the ref unpinned makes the CLI
fail closed instead.

Deploying is therefore an **intentional action**. Always name the dev/test project explicitly:

```bash
export DEV_PROJECT_REF="<dev/test-project-ref>"

supabase functions deploy copernicus-data --project-ref "$DEV_PROJECT_REF"
supabase functions deploy baseline-alerts --project-ref "$DEV_PROJECT_REF"
```

Rules:

- never `supabase link` this repository to the production project;
- never paste the production project ref back into `supabase/config.toml`;
- every remote command (`functions deploy`, `secrets set`, `functions logs`) must pass
  `--project-ref "$DEV_PROJECT_REF"`, which is what the runbook already does;
- local-only work (`supabase functions serve ... --env-file ...`) needs no project ref and is
  unaffected.

Production deployment is not authorized from this repository. BE-2 owns application of the BE-2
migrations; the single proposed BE-5 migration must go through shared database migration review /
dev-test validation and must never be applied to production. See
[`docs/BE-4_LIVE_INTEGRATION_RUNBOOK.md`](docs/BE-4_LIVE_INTEGRATION_RUNBOOK.md) and
[`docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md`](docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md) for the dev/test
procedures.
