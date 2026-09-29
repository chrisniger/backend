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
prevents accidental remote writes and keeps normal review deterministic. Tracked
live suites cover BE-4, BE-5, BE-6, and FS-5 and enforce development/test use.
FS-5 additionally verifies the approved project reference and cleans its
disposable observation and cascading alert.

The tracked FS-5 test asserts that:

- a bounded Copernicus window persists finite NDTI, NDCI, and NDWI;
- rerunning the window attempts observations but inserts no duplicates;
- a no-data window reports `no_data` without increasing observation count;
- BE-5 creates one expected chlorophyll alert and none on reevaluation;
- BE-6 returns all indicators, finite history, the current reading, and alert;
- pipeline status remains unknown because run status is not persisted.

These statements describe the tracked acceptance test. An uncredentialed
`npm run check` reports it as skipped and is not presented as a fresh remote run.

## Not yet accepted

- Deployment of DO-3: the proposed cron migration is unapplied, no Vault secrets
  are configured, and `scheduled-ingestion` is not deployed. The code and its
  tests are present on this branch.
- External failure notification and external dead-man delivery. DO-3 ships a
  log-only notifier behind a port and a dead-man interface plus a documented
  read-only query; both external deliveries await an approved channel.
- The authenticated frontend leg of FS-5.
- Durable ingestion-run/no-usable-data history and authoritative BE-6 status.
  Intentionally deferred, so BE-6 pipeline status remains `unknown`.
- Production deployment of functions or the proposed BE-5 migration.
