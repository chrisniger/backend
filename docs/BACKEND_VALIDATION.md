# Backend Validation

## Acceptance basis

This record applies to `feature/review`, created directly from
`feature/fs-5-end-to-end` at source commit
`ee36b5586c5895d12c3450eabda83d5be01b5c6e`.

Evidence is limited to code and tests tracked on that branch. The later web
Validation Console, browser validation UI, access-token tooling, deployment
files, and temporary audit or handoff material are not backend acceptance
evidence.

## Covered behavior

The branch tests:

- BE-4 calculations, Copernicus handling, orchestration, schema mapping, honest
  no-data behavior, error redaction, and database-key idempotency;
- BE-5 rolling and seasonal calculations, baseline selection, directional
  deviation, alert bands, unavailable states, configuration, persistence,
  orchestration, and duplicate-alert protection;
- BE-6 request validation, DTO assembly, availability, source filtering,
  history, alerts, non-finite rejection, and persistence failures;
- the FS-5 backend sequence through BE-4, BE-5, and BE-6;
- DO-3 scheduled-run classification and scope bounds, internal-job
authorization at the request-handler boundary, redacted boundary-exception
notifications, BE-4 created/duplicate/unresolved accounting, overlapping-run
idempotency, and the dead-man/missed-schedule health classifier and query.

Ordinary integration tests replace external boundaries only. BE-4 uses mocked
Copernicus transport and a store fake reproducing database uniqueness. BE-5 and
BE-6 exercise real domain/service modules through narrow store fakes. DO-3 tests
exercise the real shared boundary wiring (the Edge entrypoints delegate to it)
against injected handlers, since the Deno entrypoints cannot be imported under
Node.

## Full branch check

The official local command is:

```bash
npm run check
```

It runs ESLint, the backend/test TypeScript check, the Edge/Deno TypeScript
check, and the complete Vitest suite.

Result on 2026-09-20 after documentation changes:

- ESLint: passed.
- Backend/test typecheck: passed.
- Edge typecheck: passed.
- Vitest: 290 passed and 24 skipped across 18 test files (14 passed files and
  4 skipped files). The skipped tests were the guarded live suites.

Result on 2026-09-29 after the DO-3 remediation (branch
`feature/do-3-scheduled-ingestion`):

- ESLint: passed.
- Backend/test typecheck: passed.
- Edge typecheck: passed.
- Vitest: 395 passed and 24 skipped across 24 test files (20 passed files and
  4 skipped files). The skipped tests were the guarded live suites
  (BE-5 live integration, BE-6 live integration, Copernicus live preflight, and
  FS-5 end-to-end).

This is a local, uncredentialed run. It is not a live remote validation, and
DO-3 is not deployed.

## Live-test interpretation

Credentialed suites run only when explicit environment flags are set. This
prevents accidental remote writes and keeps normal review deterministic.
Tracked live suites cover BE-4, BE-5, BE-6, and FS-5 and require explicit
opt-in. BE-4 and BE-5 additionally require an explicit expected dev/test
project-ref value and compare it exactly with the canonical project ref parsed
from `SUPABASE_URL` before constructing privileged clients. An enabled guard
with missing/malformed/mismatched configuration fails before any remote client
is created. FS-5 also checks its approved ref and cleans its disposable
observation and cascading alert.

The tracked FS-5 test asserts that:

- a bounded Copernicus window persists finite NDTI, NDCI, and NDWI;
- rerunning the window attempts observations but inserts no duplicates;
- a no-data window reports `no_data` without increasing observation count;
- BE-5 evaluates the explicit fixture, creates one expected chlorophyll alert,
  and creates none on reevaluation;
- BE-6 returns all indicators, finite history, the fixture in NDCI history,
  and its alert without assuming the fixture is globally latest;
- pipeline status remains unknown because run status is not persisted.

These statements describe the tracked acceptance test. An uncredentialed
`npm run check` reports it as skipped and is not presented as a fresh remote run.

## Targeted DO-3 remediation validation (2026-10-03)

After the earlier 2026-09-29 check, the scoped remediation added regression
coverage for cron-row timestamp/status classification with arbitrary
`return_message` values; BE-4/BE-5 Phase 1 request validation; exact dev/test
project guards; boundary credential redaction; CORS-free internal calls; and
FS-5 fixture history despite later observations. Final results:

- ESLint: passed.
- Backend/test TypeScript: passed.
- Edge/Deno TypeScript: passed.
- Vitest: 432 passed, 24 skipped, 0 failed across 27 test files. The skipped
  cases are the explicitly guarded BE-4, BE-5, BE-6, and FS-5 remote tests; no
  approved live credentials were available.

## Not yet accepted

- DO-3 is not deployed. The DO-3 SQL was manually applied in development/test
  with `supabase db query -f`; whether its version is registered in
  `supabase_migrations.schema_migrations` has not been verified. Production has
  not been modified, production Vault secrets are not configured, and
  `scheduled-ingestion` is not deployed. If dev/test migration history is
  missing after the schema state is verified, consider the history-only
  `supabase migration repair --status applied 20260929120000 --project-ref
  "$DEV_PROJECT_REF"` against that exact dev/test project only; this was not run.
- External failure notification and external dead-man delivery. DO-3 ships a
  log-only notifier behind a port and a dead-man interface plus a documented
  read-only query; both external deliveries await an approved channel.
- The authenticated frontend leg of FS-5.
- Durable ingestion-run/no-usable-data history and authoritative BE-6 status.
  Intentionally deferred, so BE-6 pipeline status remains `unknown`.
- Production deployment of functions or migration. No production migration,
  seed, credential, or deployment action was performed.
