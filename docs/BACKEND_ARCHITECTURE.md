# Backend Architecture

## Scope

This document describes the backend implemented on this branch: Supabase Edge
Functions backed by Supabase Postgres/PostGIS, including BE-4 Copernicus
ingestion, BE-5 seasonal baseline and alerts, BE-6 dashboard reads, the backend
portion of the FS-5 end-to-end chain, and the DO-3 scheduled-ingestion
orchestration.

Still not implemented here: the authenticated frontend leg, deployment of the
scheduled job, and durable ingestion-run history. DO-3's code exists in this
branch but is **not deployed**. Development/test received the cron migration
SQL manually with `supabase db query -f`; its migration-history bookkeeping is
not yet verified. Production has not been modified, production secrets are not
configured, and no external failure-notification channel is approved. See
`docs/docs/DO-3_SCHEDULED_INGESTION.md`.

## System flow

```text
Supabase Cron (DO-3 SQL applied manually in dev/test; not applied in production)
  -> scheduled-ingestion Edge Function (DO-3, internal-job auth)
     -> copernicus-data Edge Function (BE-4, internal-job auth)
        -> Copernicus OAuth and Statistics API
        -> scene and observation rows in Supabase Postgres/PostGIS
     -> baseline-alerts Edge Function (BE-5, internal-job auth)
        -> alert_rule and alert rows
  -> dashboard-api Edge Function (BE-6, read-only, no internal-job secret)
  -> authenticated frontend leg (remaining FS-5 work)
```

Postgres is the system of record for seeded regions, sources, spatial features
of interest, observed properties, scenes, observations, alert rules, and alerts.
The existing spatial model is PostGIS-backed. Functions use existing identifiers
rather than creating or guessing spatial reference data.

Edge entry points form a separate Deno TypeScript graph. Calculation,
orchestration, and persistence-port modules remain runtime-neutral so the
implemented logic can be tested without a browser or live database.

## BE-4: Copernicus ingestion

`copernicus-data` validates a bounded request, obtains a Copernicus
client-credentials token, calls the Sentinel Hub Statistics API, validates the
response, classifies usable intervals, and persists Phase 1 values.

The Sentinel-2 evalscript computes:

- NDTI = `(B04 - B03) / (B04 + B03 + epsilon)`;
- NDCI = `(B05 - B04) / (B05 + B04 + epsilon)`;
- NDWI = `(B03 - B08) / (B03 + B08 + epsilon)`.

These represent turbidity, chlorophyll, and water-extent indicators. NDWI is
not water level. Required statistics must have positive sample counts and finite
means. Inputs and calculated results must be finite.

Persistence maps domain observations to the confirmed `scene` and `observation`
contracts. A whole-area feature must already exist. Observed-property keys are
configured explicitly; unresolved keys are reported and omitted rather than
invented.

### Honest no-data handling

Empty results, masked or cloud-only intervals, zero usable pixels, and invalid
statistics never become measurements. A no-data run writes no observation: it
does not substitute zero, `NULL`, stale data, synthetic data, or a partial
average. Provider and persistence failures remain distinct from no-data.

The approved schema has no durable ingestion-run/no-usable-data record. Terminal
status is returned and safely logged; durable history remains future work.

### Idempotency

Database conflict targets provide concurrency-safe idempotency:

- scenes: `(region_id, source_id, scene_date)`;
- observations: `(property_key, feature_id, source_id, phenomenon_time)`.

Scenes upsert on their key. Observation inserts ignore duplicates on their key,
preserving existing measurements and creation times. There is no application-side
check-then-insert race.

## BE-5: seasonal baseline and alerts

`baseline-alerts` loads current and historical observations, calculates a
baseline, derives a directional deviation score, evaluates configured rules,
and persists resulting alerts.

The V1.1 primary method pools valid observations from the same calendar month
over the previous three years. The shipped minimum is six observations. Mean
and sample standard deviation form the baseline, and the current observation is
excluded from its own history.

The retained 90-day rolling method is used only when a feature or region has no
seasonal history. It is reported as `rolling_fallback` with fallback quality.
Its deviation may be provisional, but it cannot raise an alert. Thin seasonal
history, zero variance, missing observations, invalid timestamps, and unresolved
properties remain explicit unavailable states rather than alerts.

Thresholds are configurable pilot engineering defaults, not calibrated
environmental limits. Rules upsert by rule ID. Alert uniqueness on
`(observation_id, rule_id)` prevents duplicates on reevaluation.

The included BE-5 migration is part of the reviewed implementation.
Development/test validation does not imply or authorize production deployment.
It creates `alert_rule` and `alert`, enables row-level security, and deliberately
adds no browser-facing policy.

## BE-6: dashboard API

`dashboard-api` is read-only. It validates bounded query parameters and builds a
V1 DTO from region, source, feature, observed-property, observation, and alert
data. It reports per-indicator and aggregate availability, finite latest/history
samples, and recent alerts.

Pipeline status is deliberately `unknown` with reason source `not_persisted`.
Without durable run history, the API does not infer health from observation age.

## FS-5 backend chain

The backend chain connects BE-4 orchestration and persistence, BE-5 evaluation
and alert persistence, and BE-6 response assembly. Its opt-in end-to-end test is
restricted to the approved development/test project. It verifies Copernicus
ingestion, repeat-run and repeat-alert idempotency, honest no-data behavior, the
dashboard DTO, and cleanup of its deterministic disposable data.

This is the backend portion of FS-5. The authenticated frontend-to-BE-6 leg
remains to be implemented and accepted separately.

## Security boundaries

- `copernicus-data`, `baseline-alerts` and `scheduled-ingestion` require the
  `BLUE_SENTINEL_INTERNAL_JOB_SECRET` internal-job secret, checked against a
  constant-time comparison by one shared boundary module before any credential
  is read or any stage is invoked. An unset server secret fails closed (`500`);
  a missing or wrong secret is `401`. `dashboard-api` is read-only and
  deliberately does not require it.
- Copernicus credentials and the Supabase service-role key are server-only and
  must not be returned, logged, committed, or exposed to browser code.
- Service-role clients disable session persistence and token refresh.
- BE-4 and BE-5 boundary responses/logs use the shared redactor for bearer
  tokens, Authorization headers, service-role keys, Copernicus secrets,
  internal-job secrets, and apikey values.
- Missing persistence configuration fails closed; no storage shape is guessed.
- Alert tables have RLS enabled with no browser policy. BE-6 reads server-side.
- Edge boundaries validate HTTP methods, shapes, dates, ranges, and limits.
- The repository has no production project reference. Live tests enforce
  development/test targets.

## Development/test and production separation

The default suite uses fakes at external provider/database ports and requires no
credentials. Live BE-4, BE-5, BE-6, and FS-5 tests are opt-in and guarded by
environment flags and project checks. FS-5 test data is deterministic and
removed after the run.

Production is neither the default nor an authorized target from this branch.
Remote commands must name an approved development/test project explicitly. The
proposed BE-5 migration requires review and development/test validation before
any deployment decision.

## DO-3: scheduled ingestion

`scheduled-ingestion` runs the approved bounded Phase 1 scope
(`vembanad` / `sentinel-2-l2a`, `P1D`, 30-day window, cloud ceiling 30) by
invoking the existing BE-4 and BE-5 boundaries over HTTP with the internal-job
secret. The DO-3 migration SQL was manually applied in dev/test; migration
history bookkeeping still needs verification and no production change was made.
The privileged BE-4/BE-5 boundaries reject unsupported region/source scope;
BE-4 also rejects aggregation other than `P1D` and processing versions outside
the explicit current-version allowlist. BE-5 runs only after BE-4 persisted
usable data; a genuine no-data result stops the chain without notifying, and a
failure emits one redacted notification.

Status handling is deliberate: BE-4 reports `success` for new records, for a
repeat that only skipped duplicates, and for a mixture of both — skipped
duplicates are the database's idempotency guarantee, not a partial write. Only
observations that could not be written at all (an unresolved
`observed_property.key`) make a run `partial`. `runIngestion` returns the
created / duplicates-skipped / attempted / unresolved counts so the scheduled
run's status stays a meaningful signal.

The internal-job secret (`BLUE_SENTINEL_INTERNAL_JOB_SECRET`) is checked by a
shared boundary used by all three privileged entrypoints, before any credential
is read. `dashboard-api` deliberately does not require it. BE-4, BE-5 and
`scheduled-ingestion` are server-to-server only and send no browser CORS
headers; OPTIONS remains a no-work preflight for the Edge runtime.

## Remaining work

- Deployment of DO-3: production migration review/application, production Vault
  secrets, and deployment of `scheduled-ingestion`. Dev/test SQL was applied
  manually; reconcile its migration-history row only after verifying the exact
  dev/test project and current schema state (see DO-3 runbook).
- An approved external failure-notification channel. DO-3 ships a log-only
  notifier behind a port, and the dead-man/missed-schedule check is an
  interface plus a documented read-only query over `cron.job_run_details` (run
  timestamps/status only). It does not cast or interpret `return_message` and
  does not depend on pg_net response correlation.
- The authenticated frontend leg of FS-5.
- Durable ingestion-run and no-usable-data history, once an approved schema is
  available, and an authoritative BE-6 pipeline status based on that history.
  This remains intentionally deferred, so BE-6 pipeline status stays `unknown`.
