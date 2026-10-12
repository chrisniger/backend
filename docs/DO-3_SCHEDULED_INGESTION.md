# DO-3 Scheduled Ingestion

## Purpose

DO-3 automates the bounded BE-4 Copernicus ingestion path and conditionally
chains BE-5 after usable observations have been persisted. BE-4 and BE-5 remain
the owners of their existing ingestion, baseline, and alert logic.

## Architecture

```text
Supabase Cron
  → scheduled-ingestion
  → BE-4 `copernicus-data`
  → BE-5 `baseline-alerts` when BE-4 has usable persisted data
  → Supabase scenes, observations, and alerts
  → BE-6 `dashboard-api` reads persisted data
```

## Scheduler

Supabase Cron (`pg_cron`) uses `pg_net` to POST to the fixed
`/functions/v1/scheduled-ingestion` endpoint daily at **02:30 UTC**
(`30 2 * * *`). The endpoint is server-to-server; no browser scheduler or
browser access is involved. The URL, gateway credential, and internal-job
secret are retrieved by the cron SQL from Supabase Vault.

The DO-3 migration version is `20260929120000`. Its SQL is applied to dev/test,
and its migration history is reconciled. The active dev/test job has recent
successful invocations. The BE-10 budget migration `20261008120000` is likewise
applied to the approved dev/test project only. Production has not been modified
or deployed.

## Scope

Each scheduled request is fixed to:

- `region = vembanad`
- `source = sentinel-2-l2a`
- `aggregation = P1D`
- 30-day default inclusive lookback
- 31-day inclusive hard maximum

BE-4 enforces its maximum date span and rejects unsupported Phase 1 region,
source, aggregation, and processing-version values.

## Authentication

The shared privileged boundary requires `BLUE_SENTINEL_INTERNAL_JOB_SECRET`.
Missing or incorrect request credentials are rejected before privileged
BE-4/BE-5 work. The secret is server-side only, and missing server-side
configuration fails closed. Credential-shaped failure text is redacted from
boundary logs/responses. Do not place secret values in SQL, logs, docs, or
browser code.

## BE-4 Behavior

- New observations are persisted as `success`.
- Duplicates-only retries remain `success` with zero new writes.
- Mixed new/duplicate writes remain `success` when all remaining observations
  are accounted for.
- Genuinely unresolved/unwritten observations can yield `partial`.
- Provider and persistence errors are failures, not no-data.
- Honest no-data writes no fabricated measurement and is not a failure.

Scenes are unique by `(region_id, source_id, scene_date)`. Observations are
unique by `(property_key, feature_id, source_id, phenomenon_time)`.

## Budget-Aware Ingestion (BE-10)

BE-4 now reserves Copernicus budget capacity before its chargeable Statistics
request. When the configured ceiling is exhausted, BE-4 returns a
`credit_exhausted` result instead of calling the provider.

- `credit_exhausted` is a distinct scheduled-run status, not a failure. It is
  **not** classified as a Copernicus outage and emits no failure notification.
- BE-5 does not run on a `credit_exhausted` run: there is no new observation to
  evaluate and no alert is fabricated.
- Already persisted observations are preserved; the affected indicators become
  stale, and the last successful update is recorded in the credit gap.
- A new UTC accounting period, or an approved ceiling change, lets the next
  scheduled run proceed without a redeploy.
- A missing or inactive budget policy fails closed with a `configuration` error
  rather than issuing uncapped requests.

The 70% administrator threshold and the user-facing stale-data notice are
evaluated from persisted accounting. Delivery is log-only: no external channel
is approved. See `docs/BACKEND_ARCHITECTURE.md` § BE-10.

## BE-5 Chaining

BE-5 runs only after BE-4 reports usable persisted data. A BE-4 no-data result
skips BE-5; no current observation or alert is invented. Failed BE-4 execution
also stops the chain. Existing alert uniqueness on
`(observation_id, rule_id)` protects reevaluation from duplicate alerts.

## Failure Handling

Copernicus authentication/API and persistence failures remain distinguishable
and stop the chain before BE-5. A BE-5 failure is surfaced as a partial
scheduled outcome while preserving the BE-4 result. Unexpected boundary
exceptions are redacted and logged/notified through the shared notifier path.

The current notifier is **log-only**. An approved external failure-notification
channel is still pending. A no-data run is an operational outcome, not a failure
notification.

## Dead-Man Monitoring

The dead-man module classifies scheduler history as:

- `healthy`: latest run is within the configured silence threshold and did not
  fail;
- `stale`: the run is too old or Cron reports failure;
- `never_run`: there is no valid run timestamp.

Its read-only query uses `cron.job_run_details` timestamps/status and does not
cast or parse `return_message`. Health logic/query are implemented and tested;
external dead-man alert delivery remains pending approval.

## Idempotency and Concurrency

Overlapping scheduler requests are allowed; there is no lock. Database-enforced
scene, observation, and alert uniqueness makes retries/overlap safe against
duplicate business records. Concurrent failing runs may each produce an
operational log notification. Durable run history is not present: an
`ingestion_run` schema remains deferred pending approval, and BE-6 therefore
reports pipeline status as `unknown` (`not_persisted`).

## Dev/Test Validation

Validated only against `blue-sentinel-dev_TEST`
(project ref `wgbdrverontxeqnaspcn`):

- BE-4 live: 2 core tests passed; 3 optional backfill/extension tests skipped.
- BE-5 live: 15 tests passed; 1 optional seasonal case skipped.
- BE-6 live: 2 tests passed.
- FS-5 live: 4/4, including the end-to-end chain, fixture cleanup, and the BE-10
  budget leg. Timestamp comparison validates exact instant equivalence across
  Postgres ISO representations.
- BE-10 live: 5/5, reproduced twice, against the real budget tables, SQL
  functions, and BE-6 freshness using synthetic 2030 accounting periods.
- A recent automatic Cron invocation returned HTTP 200; Cron, scheduled-run,
  BE-4, and BE-5 statuses were `success`.
- Fresh `npm run check`: ESLint and both TypeScript checks passed; Vitest had
  501 passed, 30 skipped, 0 failed (35 test files: 31 passed, 4 guarded-live
  files skipped).

No production target was used for this validation.

## Production Prerequisites

Production deployment remains **NOT READY**. Required prerequisites:

- Approved production Supabase target.
- Approved production reference-data/seeding plan.
- Official Copernicus credentials.
- Production Vault secrets.
- Migration and function deployment approval.
- Approved external notification channel.
- Monitoring and rollback plan.
