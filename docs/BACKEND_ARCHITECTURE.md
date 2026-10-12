# Backend Architecture

## Scope

This document describes the Blue Sentinel Vembanad Phase 1 backend: Supabase
Postgres/PostGIS, Supabase Edge Functions, BE-4 satellite ingestion, BE-5
baseline and alert evaluation, BE-6 dashboard reads, the FS-5 backend flow,
DO-3 scheduled ingestion, and BE-10 Copernicus credit budget management. The
authenticated frontend leg of FS-5 is separate.

## System Flow

```text
Copernicus Sentinel Hub
  → BE-4 `copernicus-data`
  → `scene` / `observation` in Supabase Postgres/PostGIS
  → BE-5 `baseline-alerts`
  → `alert_rule` / `alert` persistence
  → BE-6 `dashboard-api`
```

Scheduled path:

```text
Supabase Cron (`pg_cron` + `pg_net`)
  → `scheduled-ingestion`
  → BE-4 `copernicus-data`
  → conditional BE-5 `baseline-alerts`
  → persisted observations / alerts
  → BE-6 reads latest data
```

Postgres is the system of record for seeded regions, sources, spatial features,
observed properties, scenes, observations, alert rules, and alerts. Existing
PostGIS reference data is used; ingestion does not invent spatial reference
records. Edge entry points run as Deno TypeScript functions. Domain and
orchestration modules use ports so their behavior can be tested without a live
provider or database.

## BE-4: Copernicus Ingestion

`copernicus-data` validates a bounded request, obtains a Copernicus
client-credentials token, requests Sentinel-2 statistics, validates usable
results, computes Phase 1 indices, and persists observations:

- **NDTI:** turbidity indicator.
- **NDCI:** chlorophyll indicator.
- **NDWI:** water-extent indicator; it is **not water level**.

The approved BE-4 scope is `region=vembanad`, `source=sentinel-2-l2a`, and
`aggregation=P1D`. Other region/source or aggregation values are rejected.
Processing versions are explicitly allowlisted. A BE-4 request may span at
most 31 inclusive calendar days; scheduled ingestion defaults to 30 days.

Empty results, cloud-only/masked intervals, zero usable pixels, or invalid
statistics produce `no_data`, not fabricated observations. Provider failures
and persistence failures remain failures, not no-data. Persistence uses
database-enforced idempotency keys:

- Scene: `(region_id, source_id, scene_date)`.
- Observation: `(property_key, feature_id, source_id, phenomenon_time)`.

New, duplicate-only, and mixed new/duplicate persistence can be successful;
only genuinely unresolved/unwritten observations yield a partial result.

## BE-5: Baselines and Alerts

`baseline-alerts` is protected by the shared internal-job authentication
boundary. It uses a seasonal monthly baseline as its primary method,
pooling eligible observations for the same calendar month over the configured
prior years. The current observation is excluded from its own baseline. A
rolling baseline is used only when seasonal history is absent; fallback quality
is explicit and suppresses alerting. Thin/invalid history, zero variance,
missing readings, and unresolved properties remain unavailable states. Phase 2
indicators remain disabled.

Alert persistence enforces duplicate protection on
`(observation_id, rule_id)`, so reevaluation cannot create duplicate alerts.

## BE-6: Dashboard API

`dashboard-api` is a read-only API. It returns persisted readings and alerts,
validates bounded query parameters, and represents missing or invalid readings
as unavailable/null rather than zero or synthetic values. Pipeline status
remains `unknown` with reason `not_persisted` while durable
`ingestion_run` history is deferred; it does not infer pipeline health from
observation age.

BE-10 adds credit freshness without changing the DTO's existing meaning.
The response carries `pipeline.creditExhausted`, `pipeline.budget`, and a
per-indicator `availability.unavailableReason` of `"credit_exhausted"` when the
current period has a recorded exhaustion gap. These are read from persisted
budget state; when the credit-status reader is absent or the budget tables are
not deployed, the dashboard behaves exactly as before.

## FS-5 Backend Flow

The backend FS-5 flow exercises Copernicus → BE-4 → persisted observations →
BE-5 → BE-6. It checks bounded ingestion, duplicate retry, no-data, alert
creation/deduplication, dashboard data, and cleanup of its deterministic
fixture. The authenticated browser-to-BE-6 leg is separate from this backend
flow.

## DO-3: Scheduled Ingestion

DO-3 is implemented and active in the approved dev/test project. Supabase Cron
uses `pg_cron` and `pg_net` to call the authenticated `scheduled-ingestion`
function daily at **02:30 UTC** (`30 2 * * *`). It uses fixed scope:

- Region: `vembanad`.
- Source: `sentinel-2-l2a`.
- Aggregation: `P1D`.
- Default inclusive lookback: 30 days; hard maximum: 31 days.

The scheduled function reuses BE-4 and invokes BE-5 only after usable BE-4 data
has been persisted. A BE-4 no-data result skips BE-5 and creates no synthetic
observation or alert. BE-4 scene/observation uniqueness and BE-5 alert
uniqueness make retries and overlapping runs safe; overlapping runs are allowed
without a lock.

The current notifier is log-only. Dead-man health classification
(`healthy`, `stale`, `never_run`) and a read-only `cron.job_run_details` query
exist; external dead-man delivery is not wired. Durable `ingestion_run` state
and an external failure-notification channel remain deferred/pending approval.

## BE-10: Copernicus Credit Budget Management

`copernicus-data` consults an isolated budget guard immediately before its
single chargeable Copernicus Statistical API request:

```text
BE-4 run
  → reserve capacity (atomic, policy-locked)
  → allowed? → provider Statistics request → reconcile + usage record
             → denied  → credit_exhausted (or a configuration failure)
```

**Measurement unit.** The CDSE Statistical API returns no per-call cost and the
provider bills processing units server-side, so the guard counts **requests** as
a provisional protection mechanism and never presents a request count as an
actual credit cost. Usage records keep `provider_reported_cost` nullable with
`cost_unit`/`cost_provenance`.

**Configuration (AC2).** The ceiling is a row in `public.budget_policy`, not an
Edge secret, so it changes without a redeploy. The active policy is the newest
`active` row with `effective_from <= now()`. The migration seeds a conservative
dev/test placeholder (10 requests/day). That placeholder is a development/test
protection value only: it is **not** an approved production budget and it is
**not** a statement of actual CDSE credit cost. The real pilot ceiling is a data
change to the policy row.

**Persistence (AC1).** `public.copernicus_usage` is append-only (a trigger
rejects update/delete) and records the attempt instant, region/source, polygon
reference and geometry snapshot, request id, outcome, HTTP status, request and
response payload sizes, nullable provider cost with provenance, reserved and
consumed units, failure class and run reference. No credential, token or header
is stored. A timeout still writes a row, so an ambiguous attempt is never
silently erased.

**Concurrency.** `public.reserve_budget(...)` is `SECURITY DEFINER` and locks the
active policy row before it reads the committed counter and inserts, so
overlapping manual BE-4 and scheduled DO-3 runs cannot exceed the ceiling. The
counter is the sum of `reserved_units` over reservations in `reserved` or
`consumed` state. A reservation holds the units requested for that attempt: the
RPC returns the period counter as `used_units`, so the caller records the
requested amount as the reserved units rather than reading a non-existent
`reserved_units` column. `public.reconcile_budget(...)` settles a reservation and
only transitions from the `reserved` state, so a repeated settle cannot release
the same capacity twice.

**Accounting.** A 2XX success consumes its reservation. A definitive non-2XX
HTTP response (including a 5xx) and a pre-call configuration/authentication
failure release it, because the provider documents that only a 2XX response
reduces the balance. A timeout, a transport error, or an unusable 2XX response
is recorded as uncertain and **retains** the reservation: no usable response was
received, so the provider may still have executed a possibly-billable request
and the attempt is never silently erased.

**Exhaustion (AC3).** Exhaustion returns a distinct `credit_exhausted` BE-4
result, writes no observation, and records one `public.copernicus_credit_gap` row
per affected indicator with the last successful update timestamp. It is
distinguishable from `no_data` (cloud/no usable pixels) and from a provider
failure. A new UTC period or a changed ceiling resumes ingestion. A missing or
inactive policy fails closed with a `configuration` error rather than issuing
uncapped requests.

**Notifications (AC5).** A conservative 70% admin threshold and a user-facing
stale-data notice are evaluated from persisted accounting. `public.budget_notification`
holds delivery/dedup state with a unique `dedup_key`, so a threshold is claimed
at most once per period; the admin notice and the user-facing stale-data notice
use separate dedup keys. **No external channel or recipient mechanism is
approved:** the shipped sink is log-only and every payload is marked
`delivery: "log_only"`. External delivery is **BLOCKED** pending an approved
channel and recipients.

**Deployment.** Migration `20261008120000_be10_credit_budget.sql` is applied to
the approved dev/test project (`blue-sentinel-dev_TEST`) only. Production has not
been modified, and no production project ref is pinned in this repository.
Applying BE-10 to production requires separate authorization.

## Security

- BE-4, BE-5, and `scheduled-ingestion` require
  `BLUE_SENTINEL_INTERNAL_JOB_SECRET`; missing/wrong request credentials are
  rejected, and missing server configuration fails closed.
- Service-role keys, Copernicus credentials, and internal-job secrets are
  server-side only.
- BE-4/BE-5 boundary errors and DO-3 notifications are redacted before they
  are returned or logged; raw boundary exception text is not logged.
- BE-4, BE-5, and scheduled-ingestion are server-to-server endpoints without
  wildcard CORS. BE-6 remains read-only and supports its dashboard caller.
- Live write suites require explicit opt-in and enforce the approved dev/test
  project ref before constructing privileged clients.
- No production project is a default target; production commands must explicitly
  name their target and require separate authorization.

## Production Prerequisites

Production deployment is **not ready**. Before production use, obtain an
approved production Supabase target and reference-data/seeding plan, official
Copernicus credentials, production Vault secrets, approval for migration and
function deployment, an approved external notification channel, and a
monitoring/rollback plan. Production has not been modified by this branch.
