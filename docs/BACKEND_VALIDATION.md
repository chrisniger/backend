# Backend Validation

## Acceptance Basis

This validation record applies to `feature/do-3-scheduled-ingestion`, commit
`d00de08`, and the backend state containing BE-4, BE-5, BE-6, the FS-5 backend
flow, and DO-3. Live writes were performed only against
`blue-sentinel-dev_TEST` (`wgbdrverontxeqnaspcn`). No production target was used.

## Local Validation

Fresh `npm run check` result:

- ESLint: **passed**.
- Backend TypeScript (`tsc -p tsconfig.json --noEmit`): **passed**.
- Edge/Deno TypeScript (`tsc -p tsconfig.edge.json --noEmit`): **passed**.
- Vitest: **432 passed, 24 skipped, 0 failed** (456 total; 24 test files
  passed and 3 guarded-live files skipped).

The skips in this command are intentional remote-test opt-ins. The local run
itself does not claim live project validation.

## Live Dev/Test Validation

Target was verified as `blue-sentinel-dev_TEST`, project ref
`wgbdrverontxeqnaspcn`. URLs and credentials were checked without printing
values. Opt-ins were confined to the relevant test process.

| Suite | Result | Evidence |
|---|---|---|
| BE-4 live | **PASS** | Two core cases passed: real bounded Copernicus ingestion with duplicate retry, and strict-cloud no-data with unchanged observation count. Three optional history/backfill cases were skipped; they were not enabled. |
| BE-5 live | **PASS** | 15 cases passed, including alert persistence/deduplication, baseline/fallback behavior, unavailable states, Phase 2 exclusion, and database constraints. One optional real-January seasonal case was skipped. Seeded scenario rows were cleaned after each case. |
| BE-6 live | **PASS** | Both read-only integration cases passed for current Vembanad observations, alerts, availability, and request validation. |
| FS-5 live | **PASS** | All 3 tests passed after changing the fixture timestamp assertion to compare exact instants rather than ISO string spellings. The end-to-end case verified BE-4 duplicate retry/no-data, BE-5 alert creation/deduplication, BE-6 fixture history, and removed its disposable observation and alert. |

The scheduled path is also verified from the dev/test database: the active
`blue-sentinel-do3-ingestion` cron job ran at 02:30 UTC on October 3 and 4,
2026. The latest recorded Cron run succeeded; its latest `pg_net` response was
HTTP 200 with scheduled, BE-4, and BE-5 statuses all `success`.

Internal-job authentication and overlapping-run safety are verified by local
regression coverage (`do3-auth-boundary.test.ts`: 25 tests;
`do3-concurrency.test.ts`: 4 tests). These tests validate shared boundary
wiring and concurrent idempotency; they are separate from the four live suites.

## BE-10 Validation

BE-10 (Copernicus credit budget management) is validated locally. No live
database work was performed for BE-10 because its migration is not applied to any
project.

- Fresh `npm run check`: ESLint passed; backend TypeScript passed; Edge/Deno
  TypeScript passed; Vitest **498 passed, 24 skipped, 0 failed** (34 test files:
  31 passed, 3 guarded-live files skipped).
- New BE-10 coverage: budget domain helpers (16), store contract including
  concurrent reservation (17), guard with BE-4 integration and DO-3 handling (9),
  credit gaps (4), notifications (7), migration structure (10), and end-to-end
  exhaustion/recovery (1).
- The migration is additive. Its structural test asserts the five tables, the
  RLS-with-no-policy posture, the unique keys, exactly two `SECURITY DEFINER`
  functions, the append-only usage trigger, and the seeded conservative
  placeholder; it also asserts no existing table is altered or dropped.
- An exhausted budget skips the provider call, writes no observation, records one
  `credit_exhausted` gap per affected indicator, and resumes on a new UTC period.
- Live dev/test validation of BE-10 is **NOT TESTED**: it requires the BE-10
  migration applied to `blue-sentinel-dev_TEST` and an approved budget policy,
  which this branch does not apply. The live FS-5 budget leg is not run either;
  the local end-to-end exhaustion/recovery test stands in for it.
- External notification delivery is **BLOCKED**: no channel or recipient
  mechanism is approved, so only the boundary, dedup state and log-only sink are
  implemented.

## DO-3 State

- The dev/test cron migration history is reconciled for version `20260929120000`;
  migration SQL was not rerun to repair history.
- The dev/test scheduler is active at `30 2 * * *` (02:30 UTC daily), with
  successful recent Cron invocations and a successful latest scheduled response.
- Dead-man query behavior is fixed and locally tested against arbitrary
  `return_message` text; the query uses Cron timestamps/status. External dead-man
  alert delivery is not wired.
- The notifier is log-only; an approved external failure-notification channel
  remains pending.
- Durable `ingestion_run` history remains deferred, so BE-6 pipeline status is
  honestly `unknown` (`not_persisted`).
- Production has not been deployed or modified.

## Readiness

- Team review: **READY**.
- Merge to develop: **READY**.
- Production deployment: **NOT READY**.
- BE-10 notification delivery: **BLOCKED** on an approved external channel.
- BE-10 migration: **NOT APPLIED** to any project; dev/test application and live
  budget validation are pending authorization.

Production readiness still requires an approved production target and
reference-data plan, official Copernicus credentials, production Vault secrets,
migration/function deployment approval, an approved external notification
channel, and monitoring/rollback planning.
