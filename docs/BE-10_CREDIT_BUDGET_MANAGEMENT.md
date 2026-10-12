# BE-10 — Copernicus Credit Budget Management

Implementation and operational guide for the completed BE-10 work item, which
places a configurable, concurrency-safe budget guard around the single
chargeable Copernicus Statistical API request issued by BE-4. This guide
complements [Backend Architecture](BACKEND_ARCHITECTURE.md) rather than
repeating it: BE-4/5/6, DO-3 and FS-5 behavior is summarized only where BE-10
touches it.

- Work item: BE-10 — Copernicus Credit Budget Management.
- Owner branch: `feature/be-10-credit-budget`.
- Migration: `supabase/migrations/20261008120000_be10_credit_budget.sql`.
- Applied to: `blue-sentinel-dev_TEST` only. Production: **NOT READY**.

## 1. Purpose and scope

The pilot spends a metered Copernicus Data Space Ecosystem (CDSE) allowance on
Sentinel-2 Statistical API calls. BE-10 exists to protect that allowance and to
report exhaustion honestly, without inventing data.

In scope:

- A configurable ceiling that can change **without an application redeploy**.
- An atomic, concurrency-safe reservation taken immediately before every
  chargeable BE-4 request, so overlapping manual BE-4 and scheduled DO-3 runs
  cannot jointly exceed the ceiling.
- Append-only usage records so daily usage can be reconstructed.
- A distinct `credit_exhausted` outcome, explicit data-freshness gaps, and no
  fabricated observations.
- A 70% administrator threshold and a user-facing stale-data notice, with
  deduplication. External delivery of these notices is **not** implemented (see
  §9).

Out of scope: any change to scientific processing, provider client behavior,
BE-5 baseline/alert logic, or the BE-6 read contract beyond additive fields.

The shipped measurement unit is a **provisional request-count guard**. It is
never presented as an actual CDSE credit cost (§4, §7).

## 2. BE-4 integration architecture

BE-4 issues exactly one chargeable Statistics request per run and has no retry
loop. The single choke point is `fetchStatsWithMetrics` reached through the
`IngestionProvider` port. BE-10 injects a guard into `runIngestion` at that
point instead of modifying the provider client.

```text
runIngestion(request, provider, persistence, budgetGuard?)
  persistence.beginRun
  budgetGuard.authorize(context)          # reserve before any chargeable call
    ├─ denied: exhausted     → credit_exhausted   (no provider call)
    ├─ denied: not_configured→ failed/configuration (fail closed)
    └─ granted → provider.fetchStatistics(request)
         ├─ 2XX success (even no usable pixels) → settle success   (consume)
         └─ throws → classify failure            → settle per outcome (§6)
  persistence.completeRun
```

Key modules under `supabase/functions/copernicus-data/`:

| Module | Responsibility |
|---|---|
| `budget-guard.ts` | The isolated decision point (AC4): `authorize` → `settle`; maps provider failures to usage outcomes. Runtime-neutral. |
| `budget-domain.ts` | Pure accounting rules and types: UTC period, disposition, threshold, dedup keys, RPC-row mapping. |
| `budget-store.ts` | The `BudgetStore` port the guard depends on. |
| `budget-gap.ts` | Records one `credit_exhausted` gap per affected indicator. |
| `budget-notifications.ts` | 70% admin + stale-data evaluation, dedup claim, log-only sink. |
| `supabase-budget-store.ts` | The only production adapter; delegates atomicity to the SQL functions. |

Wiring (`copernicus-data/index.ts`): the budget store, guard, and
latest-observation lookup are built from the same server configuration as BE-4
persistence (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`). The guard is omitted
only when that server configuration is absent, in which case persistence already
fails the run closed before any provider call. After the run, the boundary
persists exhaustion gaps and evaluates the notifications.

The guard reserves a single unit (`STATISTICAL_REQUEST_UNITS = 1`) per attempt;
the reservation context carries the request id, region/source, polygon
reference, a geometry snapshot, the run reference, and the attempt instant.

## 3. Database tables and SQL functions

The migration is additive. It creates five tables and two `SECURITY DEFINER`
functions, enables RLS **with no policy** on every table (service-role only,
matching the BE-5 pattern), and alters or drops no existing object.

### Tables

- **`public.budget_policy`** — the configurable ceiling.
  `id`, `name` (unique), `measurement_unit` (`request_count`), `period`
  (`utc_day`), `limit_value` (> 0), `active`, `effective_from`,
  `notes`, `created_at`, `updated_at` (maintained by the
  `be10_touch_updated_at` trigger).
- **`public.copernicus_usage`** — append-only per-attempt history (§7).
  `request_id` is unique; a trigger rejects `UPDATE`/`DELETE`.
- **`public.budget_reservation`** — the live capacity counter.
  `request_id` (unique), `policy_id`, `accounting_period`, `reserved_units`
  (> 0), `state` (`reserved` | `consumed` | `released`), `created_at`,
  `reconciled_at`, `expires_at`. The period counter is
  `sum(reserved_units) where state in ('reserved','consumed')`.
- **`public.copernicus_credit_gap`** — explicit exhaustion gaps.
  Unique on `(policy_id, accounting_period, region_key, source_key, indicator)`;
  `gap_reason` is `credit_exhausted`; `indicator` is constrained to
  `ndti`/`ndci`/`ndwi`; carries `last_successful_observed_at`,
  `budget_snapshot`, `detected_at`.
- **`public.budget_notification`** — delivery/dedup state.
  `dedup_key` (unique), `notification_kind` (`admin_threshold` |
  `user_stale_data`), `threshold` (0–100), `payload` (redacted jsonb),
  `status` (`pending` | `delivered` | `failed`), `attempts`, timestamps.

### Functions

- **`public.reserve_budget(p_request_id, p_reserved_units, p_now, p_policy_id)`**
  — `SECURITY DEFINER`. Locks the resolved policy row (`SELECT … FOR UPDATE`),
  computes the UTC accounting period, replays idempotently for a known
  `request_id`, sums the committed counter, and inserts a reservation only when
  the ceiling would not be exceeded. Returns `granted`, `denial_reason`
  (`exhausted` | `not_configured`), `reservation_id`, `policy_id`,
  `accounting_period`, `limit_value`, `used_units`, `remaining_units`,
  `resets_at`. The row lock is what serializes overlapping manual BE-4 and
  scheduled DO-3 executions.
- **`public.reconcile_budget(p_request_id, p_state)`** — `SECURITY DEFINER`.
  Moves a reservation from `reserved` to `consumed` or `released`. The table is
  aliased and the predicate qualified, because the `RETURNS TABLE` OUT column
  `state` collides with `budget_reservation.state` in the `WHERE` clause. A
  second call for an already-settled request returns the settled state without
  changing it.

Note: `reserve_budget` returns the period counter as `used_units`, not the
request's own units. The domain mapper `reservationOutcomeFromRpc` derives the
reserved units from the amount that was requested, so accounting is correct.

## 4. Configurable budget policies

The ceiling lives in `public.budget_policy`, not an Edge secret, because a
Supabase Edge Function environment variable changes only by redeploying — which
would violate the "configurable without a code deploy" requirement.

- The **active policy** is the newest `active` row with
  `effective_from <= now()`.
- Changing the ceiling is a **data change**: update `limit_value`, or add a new
  active row with a later `effective_from`. No redeploy is required.
- The migration seeds one conservative placeholder,
  `dev-test-placeholder`, at **10 requests/UTC day**. This is a development/test
  protection value only. It is **not** an approved production budget and **not**
  a statement of actual CDSE credit cost. The real pilot ceiling is a data
  change to this row.
- `measurement_unit` is constrained to `request_count` and `period` to
  `utc_day`; supporting another unit is a reviewable schema change, not a silent
  reinterpretation.
- A missing or inactive policy fails **closed**: the guard denies with
  `not_configured`, and BE-4 returns a `configuration` failure rather than
  issuing uncapped requests.

## 5. Atomic reservation and reconciliation lifecycle

1. **Authorize.** `createBudgetGuard().authorize(context)` calls
   `store.reserve({ requestId, units: 1, now })`. The production adapter invokes
   the `reserve_budget` RPC; it never computes the allowance in JavaScript.
2. **Reserve (atomic).** The SQL function locks the active policy row, sums the
   committed counter for the UTC period, and inserts a `reserved` row only if
   `used + units <= limit_value`. A replay of the same `request_id` returns the
   existing reservation and does not reserve twice.
3. **Execute.** Only a granted reservation proceeds to the provider call. A
   denial short-circuits with an accounting snapshot.
4. **Reconcile.** `settle` maps the attempt outcome to a disposition:

   | Outcome | Disposition | Reservation state |
   |---|---|---|
   | `success` (2XX) | `consume` | `consumed` |
   | `non_2xx` (definitive HTTP response) | `release` | `released` |
   | `not_attempted` (pre-call config/auth failure) | `release` | `released` |
   | `timeout` | `retain` | stays `reserved` |
   | `transport_error` | `retain` | stays `reserved` |
   | `uncertain` | `retain` | stays `reserved` |

   `retain` deliberately skips `reconcile`, so an attempt that may have been
   billable keeps consuming capacity. `reconcile_budget` only transitions from
   `reserved`, so a repeated settle cannot release the same capacity twice.

The live counter is the **reservation table**, not the usage history: a usage
row alone cannot say whether its reservation was later released.

## 6. Provider response and 5xx accounting behavior

`attemptFromProviderFailure` maps the provider client's error codes:

| Client code | Meaning | Usage outcome | Disposition |
|---|---|---|---|
| `configuration` | Missing credentials/token before the request | `not_attempted` | release |
| `authentication` | Token request failed (not a chargeable Statistics call) | `not_attempted` | release |
| `http` + status | Definitive non-2XX Statistics response (**including a 5xx**) | `non_2xx` | release |
| `http` + no status | Request-level failure with no response received | `uncertain` | retain |
| `timeout` | 30 s abort with no response | `timeout` | retain |
| `invalid_response` | 2XX body unreadable/unparseable/invalid | `uncertain` (httpStatus 200) | retain |
| any other error after reservation | Unexpected failure | `uncertain` | retain |

A 2XX Statistics response is settled as `success` and **consumes** its
reservation even when the imagery is unusable (cloud/no usable pixels), because
it still may reduce the provider balance. A successful call that then yields no
data is still reported to callers as `no_data`.

**5xx today release their reservation.** A 5xx is a definitive non-2XX HTTP
response, and the provider documents that only a 2XX response reduces the
balance; the implementation therefore releases it. Retaining ambiguous 5xx
responses instead (on the theory that the provider may have executed a billable
request) is an **open decision** and is not implemented. This is called out in
§13 and in [Backend Validation](BACKEND_VALIDATION.md).

## 7. Usage tracking and append-only audit records

Each attempt writes one `public.copernicus_usage` row after the outcome is
known. The row records the attempt instant, UTC accounting period, policy and
reservation ids, region/source, polygon reference, geometry snapshot, request
id, outcome, HTTP status, request/response payload sizes, nullable provider cost
with `cost_unit`/`cost_provenance`, reserved and consumed units, failure class,
and the BE-4 run reference. **No credential, token, or header is ever stored.**

- The table is append-only: a trigger rejects `UPDATE`/`DELETE`, and the adapter
  writes with `ignoreDuplicates` on `request_id`, so a repeated attempt id is
  ignored rather than overwritten.
- `reserved_units` is the amount requested for the attempt; `consumed_units` is
  non-zero only for a `success`.
- `provider_reported_cost` is nullable and, when populated, carries
  `cost_unit`/`cost_provenance`. Because the Statistical API exposes no per-call
  cost, records use `cost_provenance = "not_exposed_by_provider"`. Request count
  is never presented as an actual credit cost.
- Append-only rows are retained across live test runs as an audit trail.

## 8. `credit_exhausted` gaps and data freshness

When the ceiling is reached, BE-4 returns a `credit_exhausted` result carrying
the affected indicators and a budget snapshot, and writes **no observation**.
The BE-4 boundary then records one `public.copernicus_credit_gap` row per
affected Phase 1 indicator via `persistCreditExhaustionGaps`, which resolves the
last persisted observation instant from the confirmed reference data.

- `observation.value` is `NOT NULL`, so a gap is never represented as a zero or
  null reading; it is its own record.
- The gap upsert is idempotent per
  `(policy, period, region, source, indicator)`.
- A failed or empty latest-observation lookup records `null` for the last
  successful update, but the exhaustion event is still recorded.

BE-6 exposes this read-only (`createSupabaseCreditStatusReader` reads the active
policy, the committed counter, and the current-period gaps):

- `pipeline.creditExhausted` — true when the current period has any gap;
- `pipeline.budget` — `{ policyId, accountingPeriod, limitValue, committedUnits,
  usagePercent }` or `null`;
- per-indicator `availability.unavailableReason = "credit_exhausted"` for
  indicators with a recorded gap.

The reader is optional and injected. If it is absent, errors, or the budget
tables are not deployed, the dashboard service degrades to no credit status and
behaves exactly as before. Existing observations are preserved; exhausted
indicators become stale, and a new UTC period or a changed ceiling resumes
ingestion.

## 9. 70% administrator notification and delivery limitations

`evaluateBudgetNotifications` evaluates two distinct notices from the
**committed reservation counter** — the same number the allowance enforces, not
the usage history:

| Notice | Trigger | Dedup key |
|---|---|---|
| `admin_threshold` | committed ≥ 70% of the ceiling (inclusive) | `policyId\|period\|admin_threshold\|70` |
| `user_stale_data` | committed ≥ the ceiling (exhausted) | `policyId\|period\|user_stale_data\|100` |

Deduplication is a database guarantee: the caller claims a notice through
`budget_notification.dedup_key`, and only the process that created the row
delivers it, so repeated or overlapping runs cannot cause an alert storm. The
two notices are independent and each is claimed at most once per period. A
delivery failure is logged without changing the run.

**Delivery is log-only.** `LoggingBudgetNotificationSink` writes an allowlisted,
pre-redacted payload to stderr, and every payload is marked
`delivery: "log_only"`. No external channel, recipient, email address, or
webhook is approved anywhere in the repository. **External delivery is
BLOCKED**, and implementing the boundary and dedup state is explicitly not the
same as delivering. Do not describe external notification delivery as complete.

## 10. BE-5, BE-6, DO-3 and FS-5 integration

- **BE-5.** Unchanged. It runs only after BE-4 has usable persisted data. A
  `credit_exhausted` run creates no observation, so BE-5 is skipped and no alert
  is fabricated; existing alert uniqueness on `(observation_id, rule_id)` is
  unaffected.
- **BE-6.** Additive DTO extension only (§8). Existing statuses and fields are
  preserved; `null` remains valid, so existing callers stay compatible.
- **DO-3.** The orchestrator classifies `credit_exhausted` as its own stage kind
  and returns `ScheduledRunStatus = credit_exhausted`. It is **not** a failure,
  is **not** classified as a Copernicus outage, emits no failure notification,
  and does not invoke BE-5. The `30 2 * * *` (02:30 UTC) schedule is unchanged.
- **FS-5.** The backend chain is unchanged. An opt-in budget leg
  (`FS5_LIVE_BUDGET=1`) uses a mock provider and a synthetic 2030 period to
  confirm exhaustion skips the provider, writes no observation, surfaces the gap
  through BE-6, and resumes on the next period; it cleans up after itself.

## 11. Development/test validation evidence

All live data was confined to `blue-sentinel-dev_TEST`
(`wgbdrverontxeqnaspcn`). No production target was used.

Local (`npm run check`, final): ESLint passed, backend TypeScript passed,
Edge/Deno TypeScript passed, Vitest **501 passed, 30 skipped, 0 failed** (35
test files: 31 passed, 4 guarded-live files skipped).

BE-10 automated coverage: budget domain helpers (19), store contract including
concurrent reservation (17), guard with BE-4 integration and DO-3 handling (9),
credit gaps (4), notifications (7), migration structure (10), end-to-end
exhaustion/recovery (1), and the guarded live dev/test suite (5).

Live dev/test:

- **BE-10 live: 5/5, reproduced twice.** Atomic reservation up to the ceiling and
  denial beyond it; success consumes its reservation and records usage; the 70%
  admin warning and the exhaustion stale-data notice are each claimed once per
  period; `credit_exhausted` gaps are recorded per indicator and surfaced
  through BE-6 freshness; ingestion resumes on a new UTC period. Synthetic 2030
  accounting periods are used, so the live placeholder budget and real
  observations are unaffected; reservations, gaps, and notification claims are
  cleaned after the run, while append-only usage rows are retained.
- **FS-5 live: 4/4**, including the BE-10 budget leg.

Two accounting defects were found by the live validation and fixed before
review:

1. `reconcile_budget` failed with "column reference `state` is ambiguous"; the
   table is now aliased and the predicate qualified.
2. Reserved units were recorded as zero for every settled attempt because the
   adapter read a `reserved_units` column `reserve_budget` never returns (it
   returns the period counter `used_units`); the mapping now derives the
   reserved amount from the requested units in `reservationOutcomeFromRpc`.

See [Backend Validation](BACKEND_VALIDATION.md) for the full combined evidence
across BE-4, BE-5, BE-6, FS-5, DO-3, and BE-10.

## 12. Production configuration and deployment checklist

Production deployment is **NOT READY**. The BE-10 migration is applied to
`blue-sentinel-dev_TEST` only, and no production project ref is pinned in this
repository. Prerequisites and steps (owned by the production approval process —
this document does not authorize any deployment):

1. Approved production Supabase target and a reference-data/seeding plan.
2. Official Copernicus credentials and production Vault secrets:
   `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `COPERNICUS_CLIENT_ID`,
   `COPERNICUS_CLIENT_SECRET`, `BLUE_SENTINEL_INTERNAL_JOB_SECRET`, and a
   non-secret `BLUE_SENTINEL_ENVIRONMENT` label.
3. Review and apply migration `20261008120000_be10_credit_budget.sql` through the
   approved migration review, against the named dev/test target first.
4. Replace the `dev-test-placeholder` ceiling with the approved pilot value as a
   **data change** (a new active row or an edited `limit_value`), never a code
   deploy.
5. Approve an external notification channel and recipients, or explicitly accept
   log-only operation in writing (§9).
6. Approve a monitoring and rollback plan, including a decision on the 5xx
   accounting question (§6, §13).
7. Confirm production reference data and the observed-property key mapping used
   by the gap lookup.

## 13. Known limitations and unresolved decisions

- **Measurement unit is provisional.** `request_count` is a protection
  mechanism, not the confirmed CDSE credit cost; the API exposes no per-call
  cost.
- **Placeholder budget.** The seeded 10-requests/day ceiling is a dev/test value
  and must not be presented as an approved production budget.
- **External notification delivery is BLOCKED.** No channel or recipient
  mechanism is approved; only the log-only sink exists.
- **5xx accounting is open.** A definitive 5xx currently releases its
  reservation; whether to retain potentially-billable 5xx responses instead is
  an unresolved decision.
- **No automatic reservation expiry.** `budget_reservation.expires_at` exists but
  is not set by the caller, and there is no sweeper. A crashed run keeps
  consuming capacity until the period rolls over — the conservative behavior
  required for ambiguous outcomes.
- **No durable ingestion-run history.** `ingestion_run` remains deferred, so
  BE-6 pipeline status stays `unknown` (`not_persisted`).
- **Operational ownership open.** Who may raise the ceiling mid-pilot, and the
  exact 70%-boundary semantics (implemented as inclusive `>= 70%`), remain
  operational decisions.
- **Single measurement unit.** Only `request_count`/`utc_day` is supported;
  adding PU or currency later is a reviewable schema change.
