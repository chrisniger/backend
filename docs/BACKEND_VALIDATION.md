# Backend Validation

## Acceptance Basis

This validation record applies to `feature/be-10-credit-budget`, HEAD commit
`3eebfba`, and the combined backend state containing BE-4, BE-5, BE-6, the FS-5
backend flow, DO-3 scheduled ingestion, and BE-10 Copernicus credit budget
management. Live writes were performed only against `blue-sentinel-dev_TEST`
(`wgbdrverontxeqnaspcn`). No production target was used.

## Local Validation

Fresh `npm run check` result:

- ESLint: **passed**.
- Backend TypeScript (`tsc -p tsconfig.json --noEmit`): **passed**.
- Edge/Deno TypeScript (`tsc -p tsconfig.edge.json --noEmit`): **passed**.
- Vitest: **501 passed, 30 skipped, 0 failed** (531 total; 35 test files, of
  which 31 passed and 4 guarded-live files skipped).

The 30 skips are intentional remote-test opt-ins: BE-4 live preflight (5), BE-5
live (16), BE-6 live (2), BE-10 live (5), and the FS-5 live leg (2). The local
run itself does not claim live project validation.

## Live Dev/Test Validation

The target was verified as `blue-sentinel-dev_TEST`, project ref
`wgbdrverontxeqnaspcn`. URLs and credentials were checked without printing
values, and opt-ins were confined to the relevant test process.

| Suite | Result | Evidence |
|---|---|---|
| BE-4 live | **PASS** | Two core cases passed: real bounded Copernicus ingestion with duplicate retry, and strict-cloud no-data with an unchanged observation count. Three optional history/backfill cases were skipped; they were not enabled. |
| BE-5 live | **PASS** | 15 cases passed, including alert persistence/deduplication, baseline/fallback behavior, unavailable states, Phase 2 exclusion, and database constraints. One optional real-January seasonal case was skipped. Seeded scenario rows were cleaned after each case. |
| BE-6 live | **PASS** | Both read-only integration cases passed for current Vembanad observations, alerts, availability, and request validation. |
| FS-5 live | **PASS** | 4/4: the end-to-end BE-4 → persisted observations → BE-5 → BE-6 chain (duplicate retry, no-data, alert creation/deduplication, dashboard fixture history, and removal of its disposable observation and alert) plus the BE-10 budget leg. The budget leg holds a synthetic period at the ceiling, confirms the provider is skipped and no observation is written, sees the gap through BE-6 freshness, and confirms ingestion resumes on the next UTC period. Fixture timestamps are compared as exact instants rather than ISO string spellings. |
| BE-10 live | **PASS** | 5/5, reproduced twice: reserves up to the ceiling and denies the request that would exceed it; a success consumes its reservation and records a usage row; the 70% admin warning and the exhaustion stale-data notice are each claimed once per period; `credit_exhausted` gaps are recorded per affected indicator and surfaced through BE-6 freshness; ingestion resumes on a new UTC period. Synthetic 2030 accounting periods are used, so the live placeholder budget and real observations are unaffected. Reservations, gaps, and notification claims are cleaned after the run; usage rows are append-only by design and retained. |

The scheduled path is also verified from the dev/test database: the active
`blue-sentinel-do3-ingestion` cron job ran at 02:30 UTC on October 3 and 4,
2026. The latest recorded Cron run succeeded; its latest `pg_net` response was
HTTP 200 with scheduled, BE-4, and BE-5 statuses all `success`.

Internal-job authentication and overlapping-run safety are verified by local
regression coverage (`do3-auth-boundary.test.ts`: 25 tests;
`do3-concurrency.test.ts`: 4 tests). These validate shared boundary wiring and
concurrent idempotency; they are separate from the live suites.

## BE-10 Validation

BE-10 (Copernicus credit budget management) is validated locally and live
against the approved dev/test project.

- Fresh `npm run check`: ESLint passed; backend TypeScript passed; Edge/Deno
  TypeScript passed; Vitest **501 passed, 30 skipped, 0 failed** (35 test files:
  31 passed, 4 guarded-live files skipped).
- BE-10 coverage: budget domain helpers (19), store contract including
  concurrent reservation (17), guard with BE-4 integration and DO-3 handling
  (9), credit gaps (4), notifications (7), migration structure (10),
  end-to-end exhaustion/recovery (1), and the guarded live dev/test suite (5).
- The migration is additive. Its structural test asserts the five tables, the
  RLS-with-no-policy posture, the unique keys, exactly two `SECURITY DEFINER`
  functions, the append-only usage trigger, and the seeded conservative
  placeholder; it also asserts no existing table is altered or dropped.
- Migration `20261008120000_be10_credit_budget.sql` is applied to
  `blue-sentinel-dev_TEST` **only**. Production remains untouched: no production
  project ref is pinned in this repository, and the guarded live suites refuse
  any project other than the approved dev/test ref before constructing a
  privileged client.
- An exhausted budget skips the provider call, writes no observation, records one
  `credit_exhausted` gap per affected indicator, and resumes on a new UTC period.

**Accounting defects found by live validation and fixed.** Two defects were
exposed the first time the guard ran against the real tables and were corrected
before review:

1. `reconcile_budget` failed at runtime with "column reference `state` is
   ambiguous" — the `RETURNS TABLE` OUT column `state` collided with
   `budget_reservation.state` in the `WHERE` clause. The table is now aliased and
   the state predicate qualified, so consume and release settle correctly.
2. The reserved amount was recorded as zero for every settled attempt because the
   adapter read a `reserved_units` column that `reserve_budget` never returns (it
   returns the period counter `used_units`). The mapping now derives the reserved
   units from the requested amount in runtime-neutral `reservationOutcomeFromRpc`,
   so the Deno-only adapter's behaviour is covered by Node unit tests.

**5xx accounting.** A definitive non-2XX HTTP response, including a 5xx,
currently releases its reservation, because the provider documents that only a
2XX response reduces the balance. Retention applies to attempts with no usable
response (a timeout or transport error) or an unusable 2XX body. Whether to
retain ambiguous 5xx responses instead remains an open decision and is not
implemented.

**Notification delivery** is **BLOCKED**: no channel or recipient mechanism is
approved, so only the boundary, dedup state, and log-only sink are implemented.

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
- BE-10 notification delivery: **BLOCKED** on an approved external channel and
  recipients.
- BE-10 migration: **APPLIED** to `blue-sentinel-dev_TEST` only; **NOT APPLIED**
  to production. Production application and approval remain pending
  authorization.

Production readiness still requires an approved production target and
reference-data plan, official Copernicus credentials, production Vault secrets,
migration/function deployment approval, an approved external notification
channel and recipients, and monitoring/rollback planning.
