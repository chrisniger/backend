# DO-3 — Scheduled Ingestion and Failure Notification

## 1. Purpose

DO-3 turns the already validated manual BE-4 ingestion flow into an automatically scheduled backend process.

Core target flow:

```text
Scheduler
  -> secured internal BE-4 invocation
  -> Copernicus Sentinel-2
  -> scene / observation persistence
  -> BE-5 baseline and alert evaluation
  -> BE-6 reads updated data
```

DO-3 must automate the existing backend chain without changing the scientific behavior already validated in BE-4, BE-5, BE-6 or FS-5.

## 1a. Implementation Status

Implemented on branch `feature/do-3-scheduled-ingestion` (not deployed). The
DO-3 migration was manually applied in development/test using
`supabase db query -f`; migration-history reconciliation remains unverified and
production has not been modified.

- `_shared/security.ts` internal-job authentication, applied at the request
  boundary of `copernicus-data`, `baseline-alerts` and `scheduled-ingestion`
  through `_shared/internal-job-boundary.ts`;
- `scheduled-ingestion/` orchestration: approved bounded scope, BE-5 chained
  only after usable BE-4 persistence, redacted failure notification, and a
  failed outcome plus one notification for unexpected boundary exceptions;
- the versioned cron migration
  (`supabase/migrations/20260929120000_do3_scheduled_ingestion.sql`), manually
  applied as SQL in development/test; `supabase_migrations.schema_migrations`
  bookkeeping is not yet confirmed, and production remains untouched;
- BE-4 created/duplicate/unresolved write accounting so an all-duplicates run
  is reported as `success` rather than `partial`.

Still pending (do not describe as done):

- deployment: production has not had the cron migration applied, no production
  Vault secrets are configured, and no function is deployed; development/test
  received the migration SQL manually, so its `schema_migrations` bookkeeping
  still needs safe reconciliation;
- an approved external notification channel — the shipped notifier is log-only;
- external dead-man/missed-schedule delivery — only the interface and a
  documented read-only query exist (§3.11);
- durable `ingestion_run` state — intentionally deferred (§3.6), so BE-6
  pipeline status remains `unknown`;
- live dev/test validation of the scheduled run.

## 2. Mandatory Previous-Task Confirmation

DO-3 implementation must stop if the following baseline cannot be confirmed.

### BE-4

Confirm:
- `copernicus-data` exists and works from the clean backend branch.
- NDTI, NDCI and NDWI are the approved Phase 1 indicators.
- NDWI represents water extent, not water level.
- Real Copernicus ingestion has already been validated in dev/test.
- No usable data does not create fabricated measurements.
- Scene uniqueness remains `(region_id, source_id, scene_date)`.
- Observation uniqueness remains `(property_key, feature_id, source_id, phenomenon_time)`.
- Internal-job authentication is a DO-3 deliverable (§3.2). At the pre-DO-3 checkpoint it did not exist; it is now implemented and required by `copernicus-data`, `baseline-alerts` and `scheduled-ingestion`. When re-reading this as a preflight checklist, confirm the requirement is present rather than absent.

### BE-5

Confirm:
- Seasonal monthly baseline logic exists.
- Baseline scope remains indicator/property + feature/zone.
- Duplicate alert prevention remains `(observation_id, rule_id)`.
- No alert is raised on fallback/invalid/insufficient states where existing logic prohibits it.
- Phase 2 indicators remain disabled.

### BE-6

Confirm:
- Dashboard API remains read-only.
- Missing readings remain unavailable/null rather than zero-filled.
- Pipeline status is still `unknown` if durable ingestion-run history has not yet been approved/implemented.
- No service-role secret reaches browser code.

### FS-5

Confirm:
- Existing backend end-to-end chain still passes.
- Copernicus -> BE-4 -> Supabase -> BE-5 -> BE-6 remains intact.
- Frontend authenticated leg is still a separate concern and must not block DO-3.

### Preflight Command

```bash
npm run check
```

Do not proceed if required checks fail.

## 3. DO-3 Functional Features

### 3.1 Scheduled Trigger

Implement a server-side scheduler that invokes the ingestion process automatically.

Requirements:
- explicit cadence;
- UTC-aware scheduling;
- documented execution window;
- safe retry behavior;
- no browser/client-side scheduling.

### 3.2 Secure Internal Invocation

BE-4 and BE-5 are internal server-to-server endpoints; neither has an approved
browser caller. They advertise no wildcard CORS origin. The shared handler
retains an OPTIONS no-work response, and the scheduled invoker calls both using
a POST with gateway and internal-job authentication.

Requirements:
- use `BLUE_SENTINEL_INTERNAL_JOB_SECRET` or approved equivalent;
- secret remains server-side;
- reject invalid authentication before privileged work;
- preserve body/date/scope limits;
- keep region/source locked to approved Phase 1 scope unless explicitly approved otherwise.

### 3.3 Approved Scope

```text
region = vembanad
source = sentinel-2-l2a
aggregation = P1D
```

BE-4 accepts the canonical `be-4-migration1-v1` and scheduler
`do-3-scheduled-v1` processing versions, rejecting other caller-supplied
versions. BE-4 rejects unsupported region/source and aggregation at its
privileged boundary. BE-5 rejects unsupported region/source.
Omitted scope uses the approved defaults for compatibility with the internal
scheduler; explicitly supplied null, malformed, or different values are
rejected with bounded validation messages. Do not silently broaden this scope.

### 3.4 BE-4 Invocation

Reuse the existing BE-4 orchestration rather than duplicating scientific logic.

Expected behavior:
- request bounded ingestion window;
- retrieve Copernicus data;
- persist only valid finite measurements;
- create no duplicate observations on retry;
- return honest no-data state where applicable.

### 3.5 BE-5 Chaining

If the approved DO-3 design includes automatic BE-5 evaluation:

```text
successful BE-4 persistence
  -> BE-5 evaluation
  -> alert persistence when applicable
```

Rules:
- do not run misleading alert evaluation after failed BE-4 execution;
- no-data must not fabricate a current observation;
- duplicate alert protection must remain intact;
- reuse existing BE-5 contracts rather than reimplementing baseline logic.

### 3.6 Durable Run Status

If approved by the team/schema owner, DO-3 may introduce an `ingestion_run` or equivalent operational record.

Recommended conceptual states:

```text
running
success
no_usable_data
failed
```

Recommended data may include:
- run ID;
- region/source;
- requested time window;
- start time;
- completion time;
- status;
- observations/scenes processed;
- safe failure code/message;
- timestamps.

Do not introduce this into production without approval.

If durable run history is not approved, DO-3 can still implement scheduling and failure notification while BE-6 pipeline status remains `unknown`.

**Current status: deferred.** No `ingestion_run` table was created and no
Migration 2 was written. The implemented `scheduled-ingestion` reports its
terminal status in the response and in safe structured logs, and BE-6 pipeline
status stays `unknown`. Creating the durable record requires an approved schema,
which has not been granted.

### 3.7 Failure Notification

DO-3 acceptance requires operational failure notification.

Safe notification context may include:
- environment;
- region;
- source;
- scheduled time;
- failed stage;
- run ID if available;
- sanitized error summary.

Never include secrets, access tokens, service-role keys, internal-job secrets, or Authorization headers.

**Current status: log-only behind a port.** The shipped notifier writes the
allowlisted, redacted payload to stderr; no external channel is approved. An
unexpected exception outside a stage is also routed through the same notifier
and returned to the caller only as a redacted message.

### 3.8 Retry and Idempotency

A scheduler retry must not create:
- duplicate scenes;
- duplicate observations;
- duplicate alerts;
- contradictory run state.

Existing BE-4 and BE-5 database-backed idempotency must be preserved.

### 3.9 No-Data Handling

```text
scheduled run
  -> Copernicus returns no usable data
  -> no measurement fabricated
  -> no new observation
  -> no misleading BE-5 alert
  -> run classified as no_usable_data if durable run state exists
```

### 3.10 Concurrency

Document whether concurrent runs are allowed, rejected/locked, or serialized. Whichever model is used must not corrupt observations, alerts, or run state.

**Current status: overlap intentionally allowed, no locking.** Because
`net.http_post` is asynchronous, a scheduled run can overlap a still-running
invocation. This is safe rather than serialized: BE-4 (`scene`/`observation`)
and BE-5 (`alert`) idempotency is enforced by database unique keys, so an
overlapping pass creates no duplicate business data. There is deliberately no
run-window de-duplication, so two independently failing runs produce two
operational notifications. This behavior is covered by tests.

### 3.11 Missed-Schedule (Dead-Man) Monitoring

The scheduler stopping silently must be observable independently of the job.

**Current status: interface and query only; external delivery pending
infrastructure approval.** `dead-man.ts` provides a pure health classifier
(`healthy` / `stale` / `never_run`) and a read-only query over Supabase Cron's
`cron.job_run_details`, ordered by execution start time. Detection depends on
cron timestamps/status only; it does not interpret `return_message`, assume a
pg_net request ID, or require `net._http_response` correlation. This supports
hosted pg_cron values such as `1 row` without unsafe casts. It introduces no new
production table and no second scheduler. Running the query is documented for
an operator; nothing is wired into the deployed function and no external alert
is delivered until a channel is approved.

## 4. Suggested Implementation Phases

### Phase 1 — Preflight and Clean Branch
- fetch/pull last known-good backend state;
- verify BE-4/5/6/FS-5;
- run `npm run check`;
- confirm clean secret posture;
- create a DO-3 branch.

Suggested branch:

```text
feature/do-3-scheduled-ingestion
```

### Phase 2 — Scheduler Contract
Define cadence, UTC execution time, ingestion window, payload, auth, retries, and scope constraints.

### Phase 3 — Scheduled BE-4 Invocation
Implement automatic invocation using the existing BE-4 contract.

### Phase 4 — Durable Operational State
Only if approved: migration, domain type, persistence adapter, lifecycle, and tests.

### Phase 5 — BE-5 Chaining
If approved, trigger BE-5 after valid BE-4 persistence while preserving duplicate-alert behavior.

### Phase 6 — Failure Notification
Implement safe operational notification with secret redaction.

### Phase 7 — Regression and Live Dev/Test Validation
Validate successful run, duplicate rerun, no-data, controlled failure, alert behavior, and cleanup where applicable.

### Phase 8 — Documentation and Review
Update architecture/validation docs only after implementation behavior is confirmed.

### Development/test migration bookkeeping

The DO-3 migration file remains unchanged. Development/test was applied by
executing the SQL file with `supabase db query -f`; this may not register
`20260929120000` in `supabase_migrations.schema_migrations`. Do not rerun the
SQL to reconcile history. First verify the linked project is
the explicitly approved dev/test ref and confirm all migration effects are
present. If and only if the schema is already at the migration's post-state and
its history row is absent, consider this history-only repair against dev/test;
it changes migration bookkeeping but does not execute migration SQL:

```bash
supabase migration repair --status applied 20260929120000 --project-ref "$DEV_PROJECT_REF"
```

This command was **not run**. Verify the installed CLI syntax, target ref, and
remote state before any authorized use. Never apply or repair production history.

## 5. Production Preconditions

Do not call DO-3 production-ready until these are resolved:
- official Copernicus credentials;
- approved production Supabase target;
- approved production seed/reference records;
- approved scheduler platform/cadence;
- approved notification channel;
- approved migration for ingestion-run history if used;
- production secrets;
- team review;
- deployment/rollback plan.

## 6. Non-Goals

DO-3 should not:
- redesign BE-4 scientific indices;
- change BE-5 seasonal methodology without separate approval;
- change BE-6 DTO casually;
- add Phase 2 indicators;
- use the Validation Console as production runtime infrastructure;
- expose scheduling controls to the browser;
- mutate production during development/audit.
