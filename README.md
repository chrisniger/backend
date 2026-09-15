# Blue Sentinel — Backend

Backend repository for the Blue Sentinel / Maritime Intelligence Platform, Vembanad Lake Phase 1.
It owns the Supabase Edge Functions and the **BE-4 automatic satellite ingestion pipeline**.

The frontend dashboard lives in a separate repository. Nothing in this repository serves browser code,
and nothing here may be imported by browser code.

---

## 1. Repository layout

```text
.
├── deno.json                     Deno/Edge task definitions (check, lint, test)
├── package.json                  Backend-only tooling and check commands
├── tsconfig.json                 Node-side project: BE-4 modules + tests
├── tsconfig.edge.json            Edge/Deno project: function entrypoints
├── vitest.config.ts              Node test environment (no DOM)
├── eslint.config.js              Backend-only ESLint (no React/JSX)
├── types/
│   ├── deno.d.ts                 Minimal Deno runtime shim
│   └── edge-modules.d.ts         Bridge for the Deno-only `npm:` specifiers
├── docs/                         Essential engineering documentation only
│   ├── BE-4_DATA_CONTRACT.md     Confirmed BE-2 Migration 1 scene/observation contract
│   ├── BE-4_LIVE_INTEGRATION_RUNBOOK.md  Live integration procedure (prepared, not executed)
│   ├── handoff.md                Living BE-4 handoff: status, blockers, next actions
│   └── PROJECT-WIDE CODE DOCUMENTATION STANDARD.md  Code documentation standard
├── src/test/                     Backend test suite
│   ├── copernicus-processing.test.ts          Processing + client + orchestration
│   ├── copernicus-persistence.test.ts         Confirmed-schema persistence + idempotency
│   └── copernicus-ingestion-integration.test.ts  End-to-end mocked ingestion
└── supabase/
    ├── config.toml               Supabase project config (production ref deliberately NOT pinned)
    └── functions/
        ├── ais-stream/index.ts   AISStream live vessel proxy
        └── copernicus-data/      BE-4 satellite ingestion
            ├── index.ts          HTTP entry point (independently callable)
            ├── client.ts         Copernicus auth + Statistics API transport
            ├── processing.ts     Response validation, evalscript, NDTI/NDCI/NDWI
            ├── domain.ts         Schema-independent domain types
            ├── ingestion.ts      Ingestion orchestration
            ├── persistence.ts    Persistence boundary + confirmed-schema mapping
            └── supabase-store.ts PostgREST store (Edge-runtime only)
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

Reason: the Migration 1 tables exist in the Supabase production project, but the reference/seed rows
required for a successful run are absent. Specifically, the runs below cannot complete until these
exist:

| Missing reference record | Blocks |
|---|---|
| `region` row `vembanad` | `scene.region_id` foreign key, feature lookup |
| `source` row `sentinel-2-l2a` | `scene.source_id`, `observation.source_id` foreign keys |
| `feature_of_interest` row for `vembanad` with `kind = 'whole_area'` | `observation.feature_id`; absent it raises `MissingFeatureOfInterestError` |
| `observed_property` rows + confirmed `key` values | every `observation.property_key` write |

This repository does **not** create or fabricate seed data, and it does not treat the missing rows as a
reason to stop BE-4 development. Until the rows and the confirmed property keys exist, live
verification stays pending and BE-4 behavior is proven through the mocked suite instead.

The authoritative migration files and regenerated server-side types have not been pushed to this
repository, and this repository deliberately carries **no migration files**.

The only migration in the original prototype checkout creates `baseline_cache`. Its provenance is the
prototype build history, not BE-2, so it has **not** been carried here and must not be treated as an
authoritative BE-2 migration. BE-2 owns the confirmed `scene`/`observation` schema (Migration 1) and its
migration files remain unpublished. Do not create replacement migrations and do not modify the
prototype migration.

---

## 9. Testing

```bash
npm test
```

The suite (57 tests) runs entirely against mocks and needs no credentials, network, or database:

| File | Tests | Covers |
|---|---|---|
| `copernicus-processing.test.ts` | 17 | calculations, validation, usability classification, client auth/transport, orchestration outcomes |
| `copernicus-persistence.test.ts` | 12 | confirmed-schema mapping, idempotency, persistence failures, unresolved keys, unusable imagery |
| `copernicus-ingestion-integration.test.ts` | 28 | multi-day ingestion, duplicate runs, every persistence failure stage, cloud/no-data outcomes, partial key resolution, Copernicus failure taxonomy, secret redaction |

The integration suite replaces exactly two boundaries — the Copernicus provider (mocked HTTP) and the
database (a fake implementing the `PersistenceStore` port that reproduces the confirmed unique-key
behavior). Everything between them is the real implementation.

When the reference rows and the confirmed `observed_property.key` values exist, live integration must
additionally verify: first-run inserts, repeat-run record counts, and RLS/service-role access. See
`docs/handoff.md`.

---

## 10. Architectural boundaries

- Backend runtime: Supabase Edge Functions + Supabase Postgres/PostGIS.
- Water Extent (NDWI) is **not** Water Level. Water Level is optional and does not block BE-4.
- `domain.ts` is a backend implementation contract, not a frontend response shape. A future shared
  contract must be transport-safe and separately versioned; the physical schema must not be exposed to
  the frontend to share a response shape.
- BE-5 scientific thresholds, baselines, and alert rules are out of scope and must remain configurable.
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
```

Rules:

- never `supabase link` this repository to the production project;
- never paste the production project ref back into `supabase/config.toml`;
- every remote command (`functions deploy`, `secrets set`, `functions logs`) must pass
  `--project-ref "$DEV_PROJECT_REF"`, which is what the runbook already does;
- local-only work (`supabase functions serve ... --env-file ...`) needs no project ref and is
  unaffected.

Production deployment is not part of BE-4 and is not authorized from this repository. Migration
application is owned by BE-2 and this repository carries no migration files. See
[`docs/BE-4_LIVE_INTEGRATION_RUNBOOK.md`](docs/BE-4_LIVE_INTEGRATION_RUNBOOK.md) for the dev/test
procedure.
