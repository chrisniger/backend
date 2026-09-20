# Backend Architecture

## Scope

This document describes the backend implemented on `feature/review`: Supabase
Edge Functions backed by Supabase Postgres/PostGIS, including BE-4 Copernicus
ingestion, BE-5 seasonal baseline and alerts, BE-6 dashboard reads, and the
backend portion of the FS-5 end-to-end chain.

The authenticated frontend leg, scheduling, production deployment, and durable
ingestion-run history are not implemented here.

## System flow

```text
Copernicus OAuth and Statistics API
  -> copernicus-data Edge Function (BE-4)
  -> scene and observation rows in Supabase Postgres/PostGIS
  -> baseline-alerts Edge Function (BE-5)
  -> alert_rule and alert rows
  -> dashboard-api Edge Function (BE-6)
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

- Copernicus credentials and the Supabase service-role key are server-only and
  must not be returned, logged, committed, or exposed to browser code.
- Service-role clients disable session persistence and token refresh.
- BE-4 redacts bearer tokens and common secret/token patterns from errors and
  structured logs.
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

## Remaining work

- DO-3 scheduled ingestion and failure notification.
- The authenticated frontend leg of FS-5.
- Durable ingestion-run and no-usable-data history, once an approved schema is
  available, and an authoritative BE-6 pipeline status based on that history.
