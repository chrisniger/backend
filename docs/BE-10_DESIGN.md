# BE-10 — Copernicus Credit Budget Management

## Phase 1 — Repository Audit and Technical Design

**Product:** Blue Sentinel / Maritime Intelligence Platform — Vembanad Lake Pilot
**Branch:** `feature/do-3-scheduled-ingestion`
**Status:** Design for review. No database change, no code change, no deployment has been made.
**Authority:** `docs/Copernicus_Credit_Budget_Management_PRD_BE-10.docx` and `docs/BE-10_RAW_doc.md`.

This document is the Phase 1 deliverable: a repository audit, the proposed
integration points, the proposed database and contract changes, the accounting
and concurrency strategy, the notification boundary, and the risks and
unresolved decisions that gate Phase 2.

---

## 1. Current implementation assessment

### 1.1 Outbound Copernicus Statistical API paths (complete inventory)

Every outbound provider call in the repository is traced below. There is
**exactly one chargeable Statistical API request per BE-4 run, and no retry
loop anywhere.**

| # | Path | Trigger | Provider calls | Retry behavior |
|---|---|---|---|---|
| 1 | `copernicus-data/client.ts` → `fetchStats()` | Called by the BE-4 provider | 1 Statistics request | None — single `fetchWithTimeout`, 30 s abort (`DEFAULT_TIMEOUT_MS`) |
| 2 | `copernicus-data/client.ts` → `getAccessToken()` | Called before `fetchStats` | 1 OAuth token request (not a PU chargeable Statistics call) | None |
| 3 | `copernicus-data/ingestion.ts` → `createCopernicusIngestionProvider().fetchStatistics()` | The only production caller of 1 + 2 | 1 token + 1 Statistics per `runIngestion` | None |
| 4 | `copernicus-data/index.ts` → `runIngestionRequest()` (manual/internal endpoint) | Authenticated internal-job POST | One `runIngestion` per request | None (no HTTP retry) |
| 5 | `scheduled-ingestion/edge-invoker.ts` → `invokeBe4()` | DO-3 cron run | One POST to `/functions/v1/copernicus-data` per run | None (single `post`, 120 s abort) |
| 6 | `src/test/fs5-end-to-end.test.ts`, `copernicus-live-preflight.test.ts`, `copernicus-processing.test.ts`, `copernicus-ingestion-integration.test.ts` | Guarded live/opt-in test suites | Direct provider calls | Test-only; skipped by default |

**Conclusion:** the single, well-defined choke point for chargeable requests is
`fetchStats()` as reached through the `IngestionProvider` port. There is no
retry middleware, no batch path, and no second Statistics caller to miss.
Because `fetchStats` issues exactly one attempt, "attempts" and "calls" are
currently 1:1, but the accounting model must still record attempt/outcome
separately so a future retry or cache layer cannot silently under-count.

### 1.2 Does the API expose a reliable per-call cost field?

**No.** Two independent lines of evidence:

1. **Code evidence.** `copernicus-data/processing.ts` `validateStatsResponse()`
   accepts only `data[].interval` and `data[].outputs.default.bands.*.stats`.
   The response parser and `ProcessApiResponse` type carry no cost, usage or
   processing-unit field, and no field is read from response headers.
2. **Official documentation.** The CDSE "Processing Unit definition" page
   confirms Sentinel Hub bills by **Processing Units (PU)** computed
   server-side from request characteristics (area of interest, input bands,
   output format, data samples), with a Statistical API minimum of `0.01 PU`.
   The remaining PU balance is reduced **only on a 2XX response** and is visible
   only in the account, not in the API response body. (Copernicus Data Space
   Documentation, Sentinel Hub → Overview → Processing Unit definition.)

**Consequence for the design:** request count and payload size are the only
locally available, honest measurement signals. Per-call provider cost must be a
**nullable** field populated only if the provider ever exposes it. Request count
must never be presented to a user or an operator as an actual credit cost.

### 1.3 Existing schema, migrations, RLS and configuration

- **Migrations present:** only two, both under `supabase/migrations/`:
  `20260915120000_be5_alert_persistence.sql` (`alert_rule`, `alert`) and
  `20260929120000_do3_scheduled_ingestion.sql` (cron schedule). Both file
  headers are marked "PROPOSED, NOT DEPLOYED"; `docs/BACKEND_VALIDATION.md`
  records that the DO-3 migration is applied and reconciled in dev/test.
- **BE-2 Migration 1 tables** (`region`, `source`, `feature_of_interest`,
  `observed_property`, `scene`, `observation`) are owned by BE-2 and are **not**
  in this repository. `docs/Others/BE-4_DATA_CONTRACT.md` is the authoritative
  contract. `observation.value` is `NOT NULL`.
- **No `ingestion_run`, no `gap_reason`, no run-status column** exists; both are
  explicitly deferred to "BE-2 Migration 2". `docs/DO-3_SCHEDULED_INGESTION.md`
  and `docs/BACKEND_ARCHITECTURE.md` state that BE-6 therefore reports pipeline
  status as `unknown` (`not_persisted`).
- **No budget, credit, usage, quota or reservation identifier exists anywhere**
  in the source tree.
- **RLS pattern:** new BE-5 tables enable RLS with **no policy**, and the
  migration documents that as the intended secure state (service-role access
  only; browser never reads the table directly). This is the pattern BE-10
  tables must follow.
- **Configuration pattern:** BE-4/BE-5 read typed configuration from injected
  `readEnv(name) => string | undefined` readers (`BE5_*`, `BE4_*`). A malformed
  value throws rather than silently falling back.
- **Deployability constraint:** Supabase Edge Function environment variables
  only change by redeploying. Therefore an env-only budget value **cannot**
  satisfy PRD AC2 ("changed without a code deploy"). The budget policy must
  live in a database table read at request time.

### 1.4 BE-4 result contract, BE-5 dependency, BE-6 DTO, DO-3 orchestration

- **BE-4** (`copernicus-data/domain.ts`): `IngestionResult` is
  `success | partial | no_data | failed`. Idempotency is database-enforced on
  `scene (region_id, source_id, scene_date)` and
  `observation (property_key, feature_id, source_id, phenomenon_time)`.
  `ingestion.ts::runIngestion` is the single orchestration function.
- **BE-5** runs only after usable persisted BE-4 data; alert uniqueness is
  enforced on `alert (observation_id, rule_id)`. It has no independent provider
  call, so credit exhaustion cannot create fake alerts as long as no fake
  observation is created.
- **BE-6** (`dashboard-api/domain.ts`): `DashboardResponse.pipeline` is fixed to
  `{ status: "unknown", latestObservationAt, unavailableReason: null,
  reasonSource: "not_persisted" }`, and
  `IndicatorDto.availability` is
  `{ status: "available" | "unavailable", unavailableReason: null }`. There is
  currently **no** channel to express "missing because the budget ran out"
  versus "missing because of cloud/no-data/provider failure" — this contract
  must be extended (additively).
- **DO-3** (`scheduled-ingestion/orchestrator.ts`, `domain.ts`): classifies each
  stage as `success | partial | no_data | failed | transport`; only `success`
  and `partial` chain to BE-5; `ScheduledRunStatus` is
  `success | partial | no_usable_data | failed`. A new `credit_exhausted`
  outcome must be added and must **not** be routed into the failure path that
  treats provider faults as outages.

### 1.5 Notification interfaces and DO-5

- `scheduled-ingestion/notifier.ts` defines the `ScheduledNotifier` port with an
  allowlisted, redacted payload and a shipped `LoggingNotifier` (log-only).
- `scheduled-ingestion/dead-man.ts` defines `DeadManAlertSink`, explicitly
  **not wired** to any channel.
- No DO-5 code is present. No external channel, recipient list, webhook or
  contact mechanism is approved anywhere in the repository.

**Conclusion:** the notification *boundary* can be implemented (and reused), but
the *delivery* requirement is **BLOCKED** on an approved channel and recipient
mechanism. Phase 5 will implement the boundary, dedup state and payload
generation, and report delivery as BLOCKED.

### 1.6 Test infrastructure and safety guards

- Vitest (`vitest.config.ts`), `environment: "node"`, `include:
  src/test/**/*.{test,spec}.ts`. Two TypeScript projects: `tsconfig.json`
  (Node/backend modules and tests) and `tsconfig.edge.json` (Edge entrypoints).
  `npm run check` = lint + both typechecks + tests.
- Local baseline on this branch (recorded for Phase 1):
  ESLint passed, both tsc projects passed, Vitest **432 passed / 24 skipped /
  0 failed** (24 test files passed, 3 guarded-live files skipped).
- Guarded live suites are opt-in via explicit env flags
  (`BE4_LIVE_PREFLIGHT`, `BE5_LIVE_INTEGRATION`, `BE6_LIVE_VALIDATE`,
  `FS5_LIVE_E2E`) and must pass `assertApprovedDevTestTarget()` against the
  approved dev/test ref `wgbdrverontxeqnaspcn` (`blue-sentinel-dev_TEST`) before
  constructing a privileged client (`src/test/live-project-guard.ts`).
- Edge entrypoints cannot be imported by Node tests; runtime-neutral modules are
  tested directly and the boundary modules are tested via injected readers.

---

## 2. Proposed integration points

The PRD requires the decision point to be **isolated** (AC4) and integrated
**immediately before every BE-4 Statistical API request** (Phase 3). The design
keeps all accounting logic in one new runtime-neutral module and injects it
into the existing orchestration, so no scientific code and no provider client is
changed in a way that a future cache layer would have to touch.

1. **New module `supabase/functions/copernicus-data/budget-guard.ts`**
   (runtime-neutral, no Deno/DB imports). Owns: policy resolution, period
   computation, the reserve → execute → reconcile flow, outcome classification
   and dedup-key derivation. Backed by an injected `BudgetStore` port.
2. **`copernicus-data/ingestion.ts`** — `runIngestion` gains an optional budget
   dependency. Sequence becomes: `reserve` → (only if granted) provider call →
   `reconcile`. A denial short-circuits **before** the provider call and returns
   the new `credit_exhausted` result. The provider client (`client.ts`) is
   untouched.
3. **`copernicus-data/domain.ts`** — add `credit_exhausted` to the
   `IngestionResult` union with a budget snapshot and affected indicators.
4. **`copernicus-data/index.ts`** — construct the production `BudgetStore`
   (Supabase) and pass the guard into `runIngestion`; fail closed when budget
   persistence is unavailable.
5. **New Supabase store `copernicus-data/supabase-budget-store.ts`** — the only
   module that talks to the new tables/function via PostgREST/RPC.
6. **`scheduled-ingestion/{domain,orchestrator}.ts`** — add `credit_exhausted`
   as a non-failure scheduled outcome; do not emit a provider-outage
   notification for it; surface it to BE-6 freshness.
7. **`dashboard-api/{domain,dashboard-service}.ts`** — additively expose
   `credit_exhausted` availability/freshness reasons.
8. **Notifications** — reuse the `ScheduledNotifier` port shape; add a
   `budget-notifications.ts` module for the two distinct payloads (admin 70%,
   user stale-data) plus dedup state. Delivery remains behind a port.

---

## 3. Proposed database changes (Phase 2 — additive only)

All tables are new, owned by BE-10, additive, RLS-enabled with no policy
(service-role only), and documented in migration style consistent with the
existing migrations. No BE-2 table is altered, and no general-purpose
ingestion-run schema is introduced.

1. **`public.budget_policy`** — the runtime-editable ceiling (AC2).
   Columns: `id`, `name` (unique), `measurement_unit`
   (`request_count` for now), `limit_value`, `period`
   (`utc_day`), `active`, `effective_from`, `notes`, `created_at`,
   `updated_at`. "Currently active policy" = `active = true`, newest
   `effective_from <= now()`. One conservative dev/test placeholder row is
   seeded by the migration; the real pilot value is a data change, not a
   deploy.
2. **`public.copernicus_usage`** — append-only usage history (AC1).
   Per attempt: `occurred_at` (UTC), `region_key`, `source_key`,
   `polygon_ref`, `geometry_snapshot` (the bbox/geometry needed to reconstruct
   the request), `request_id`/`correlation_id`, `outcome`
   (`success` | `non_2xx` | `timeout` | `transport_error` | `uncertain`),
   `http_status`, `request_bytes`, `response_bytes`,
   `provider_reported_cost` (nullable), `cost_unit`, `cost_provenance`,
   `reserved_units`, `consumed_units`, `failure_class` (no secrets),
   `policy_id`, `accounting_period`, `run_reference`.
   Credentials, tokens and Authorization headers are never stored.
3. **`public.budget_reservation`** — the live counter used for atomic
   pre-call reservations. Columns: `request_id` (unique), `policy_id`,
   `accounting_period`, `reserved_units`, `state`
   (`reserved` | `consumed` | `released`), `created_at`, `expires_at`.
   Reservation is performed by a `SECURITY DEFINER` SQL function
   (`reserve_budget(...)`) that locks the active policy row
   (`SELECT ... FOR UPDATE`), sums committed usage + live reservations for the
   period, and inserts a reservation only when the ceiling would not be
   exceeded. This is the concurrency-safe core.
4. **`public.budget_notification`** — notification delivery/dedup state.
   Columns: `dedup_key` (unique), `policy_id`, `accounting_period`,
   `notification_kind` (`admin_threshold` | `user_stale_data`), `threshold`,
   `payload` (redacted jsonb), `status` (`pending` | `delivered` | `failed`),
   `attempts`, `created_at`, `delivered_at`, `last_error`. Unique key prevents
   duplicate notifications for the same threshold/period.

5. **`public.copernicus_credit_gap`** — explicit, BE-10-owned credit-exhaustion
gap events (confirmed decision, option B below). Columns: `id`, `policy_id`,
`accounting_period`, `region_key`, `source_key`, `indicator`, `gap_reason`
(`credit_exhausted`), `last_successful_observed_at`, `budget_snapshot`
(redacted jsonb: unit/limit/used), `detected_at`. Unique key on
`(policy_id, accounting_period, region_key, source_key, indicator)` so a given
exhaustion is recorded once per indicator per period. This is **not** a
general-purpose ingestion-run schema: it records only the budget gap and the
last successful update, never a fabricated observation. `observation` is never
written or modified to represent a gap, because `observation.value` is
`NOT NULL` and a zero/NULL would be a fabricated measurement.

**Credit-exhausted gap representation — confirmed.** The design review selected
**option B**: persist a BE-10-owned gap event in `copernicus_credit_gap` (above),
with BE-6 reading it together with the latest observation timestamp. This keeps
the exhaustion record self-contained and auditable instead of re-deriving it,
while still refusing to invent any observation row.

---

## 4. API / result-contract changes

All changes are additive; existing statuses and fields are preserved.

- **BE-4 `IngestionResult`**: new
  `IngestionCreditExhaustedResult { status: "credit_exhausted"; request;
  reason: "credit_exhausted"; affectedIndicators; budgetSnapshot:
  { policyId, unit, limit, used, period, resetsAt } }`. Existing
  `success | partial | no_data | failed` unchanged.
- **DO-3 `ScheduledRunStatus`**: add `credit_exhausted`. It is a non-failure
  operational outcome: BE-5 does not run, no provider-outage notification is
  emitted, scheduler status remains accurate, and partial work already
  persisted is preserved.
- **BE-6 `DashboardResponse`**: extend `pipeline` with a real freshness reason
  and extend `IndicatorDto.availability.unavailableReason` (currently
  `null`) to carry `credit_exhausted` (and later `no_data`), while keeping
  `null` valid so existing callers stay compatible.
- **`StageResponse`** (DO-3 edge invoker): allow `status: "credit_exhausted"`.

---

## 5. Notification integration

- **Admin 70% threshold.** Detect the crossing from persisted accounting
  (previous period usage < 70% and current ≥ 70%, or simply "≥ 70% and no
  `admin_threshold` notification exists for this period"). Dedup key:
  `(policy_id, period, 'admin_threshold', 70)`.
- **User stale-data on exhaustion.** Emitted when the budget is exhausted and
  affected indicators have no fresh data. Dedup key:
  `(policy_id, period, 'user_stale_data', 100)`.
- **Channel.** Reuse the `ScheduledNotifier` port and redacted-payload shape.
  The shipped implementation remains log-only plus persisted
  `budget_notification` rows. **External delivery is BLOCKED** pending an
  approved channel and recipient mechanism; no email address, webhook or
  contact list will be invented.

---

## 6. Concurrency and accounting strategy

- **Reserve-before-call.** A chargeable request reserves capacity atomically
  before `fetchStats` is invoked. The reservation function serializes on the
  active policy row, so overlapping BE-4 (manual) and DO-3 (scheduled)
  executions cannot jointly exceed the ceiling — the check is not an in-memory
  counter.
- **Reconcile-after-call.** On a 2XX success the reservation is consumed and an
  append-only `copernicus_usage` row is written. On a definitive rejection the
  reservation is released.
- **Uncertain outcomes are conservative.** A timeout, transport error or 5xx
  can be billable (the provider may have executed the request before the
  response was lost). Such an attempt is recorded as `uncertain` and its
  reservation is **retained**, so an ambiguous failure can never silently
  erase a possibly-billable attempt.
- **Period rollover.** `accounting_period` is the UTC day derived from
  `occurred_at`; a new period starts with zero usage, so processing resumes
  automatically. A ceiling change (new/changed active policy) takes effect
  without a deploy.
- **Distinct outcomes.** `failed` (provider/transport/persistence), `no_data`
  (cloud/no usable pixels), `credit_exhausted` (budget) and
  `budget_not_configured` (missing/inactive policy) are kept distinct in both
  the result contract and the persisted classification.

---

## 7. Risks and unresolved decisions

### 7.1 Confirmed decisions (design review)

| # | Item | Decision |
|---|---|---|
| R1 | Measurement unit | **Request count (provisional).** Enforce a configurable daily request ceiling; never present it as actual credit cost. |
| R3 | Notification delivery | **Boundary only.** Implement payloads, threshold detection and `budget_notification` dedup state behind a port; external delivery reported as **BLOCKED**. |
| R5 | Credit-exhausted gap | **Option B — persist** a BE-10-owned `copernicus_credit_gap` event per indicator/period. |
| R6 | Uncertain outcome accounting | **Retain the reservation** for timeout/transport/5xx (`uncertain`), never erase a possibly-billable attempt. |
| R7 | Missing/disabled policy | **Fail closed** with `budget_not_configured`; migration seeds one conservative dev/test placeholder policy. |

### 7.2 Remaining risks / unresolved decisions

| # | Item | Status | Proposed default |
|---|---|---|---|
| R2 | API exposes no per-call cost | Resolved (evidence §1.2) | `provider_reported_cost` nullable + `cost_provenance` |
| R4 | Budget policy must be runtime-editable | Resolved by design | DB table, not env |
| R8 | Who raises the ceiling mid-pilot | Open (PRD open question) | Operational ownership to be named |
| R9 | 70% boundary semantics | Open | `>= 70%` triggers (exactly 70% counts) |
| R10 | BE-6 contract change needs frontend coordination | Open | Additive; keep `null` valid |
| R11 | Placeholder budget value | Open | Low conservative request ceiling in dev/test only |

---

## 8. Acceptance criteria coverage (planned)

| AC | Requirement | Planned mechanism |
|---|---|---|
| AC1 | Every Statistical API call logged for daily usage reconstruction | `copernicus_usage` append-only rows (time, region/source, polygon, request id, outcome, sizes, cost) |
| AC2 | Ceiling configurable without a code deploy | `budget_policy` table read at request time |
| AC3 | Exhaustion yields `credit_exhausted` gaps, no fake data, no full failure | New non-failure `credit_exhausted` result + BE-6 freshness; no observation write |
| AC4 | API-call decision isolated for future caching | Single `budget-guard.ts` module behind a `BudgetStore` port, invoked at the `IngestionProvider` choke point |
| AC5 | Platform admin alerted at 70% | Threshold detection from persisted accounting + dedup + notification boundary (delivery BLOCKED) |

---

## 9. Phase 1 checkpoint

- No unidentified outbound Statistical API call path remains (§1.1).
- No architectural change beyond extending BE-4/DO-3/BE-6 in place is proposed.
- Local baseline reproduces: `npm run check` → ESLint pass, both tsc pass,
  Vitest 432 passed / 24 skipped / 0 failed.
- Blocking decisions R1, R3, R5, R6, R7 are **confirmed** (§7.1), so the
  Phase 2 database work is unblocked.
- Notification **delivery** remains BLOCKED on an approved channel/recipient
  mechanism; only the boundary and dedup state will be built.
- Production remains untouched; no push, merge or deploy.
