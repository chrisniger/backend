# DO-3 Implementation Checklist

## Implementation Status (2026-10-03)

Branch `feature/do-3-scheduled-ingestion`. The implementation below is covered
by `npm run check` (432 passed, 24 skipped). Guarded live suites were skipped
because approved credentials were unavailable. Boxes remain unchecked where
an item depends on deployment, a remote live run, or approval.

Implemented:

- internal-job authentication (§C), applied through one shared boundary module
  by `copernicus-data`, `baseline-alerts` and `scheduled-ingestion`;
- scheduler contract and bounded scope (§B) as locked constants; the DO-3
  migration SQL was manually applied to development/test, with migration-history
  bookkeeping not yet verified (production untouched);
- scheduled BE-4 invocation and conditional BE-5 chaining (§D, §F);
- failure notification (§G) as a log-only notifier; unexpected boundary
  exceptions are notified and redacted as well;
- tests (§H): scheduler scope, internal auth at the request boundary, success /
  partial / no-data / failure classification, duplicate and mixed-duplicate
  accounting, overlapping-run idempotency, secret redaction, dead-man health,
  BE-4/BE-5 scope validation, and guarded live-project checks.

Pending (not done):

- §E durable run state — intentionally deferred; no schema approved, so BE-6
  pipeline status stays `unknown`;
- §G external notification channel and external dead-man delivery — pending
  infrastructure approval;
- §I guarded BE-4/BE-5/BE-6/FS-5 live scenarios — skipped in this uncredentialed
  check; DO-3 scheduled live validation remains pending;
- §B scheduler platform/cadence approval and production application/deployment.
  The dev/test SQL application is complete; migration-history reconciliation
  remains pending verification (see DO-3 runbook).

## A. Previous Work Confirmation

### BE-4
- [ ] Clean branch contains BE-4.
- [ ] NDTI/NDCI/NDWI code present.
- [ ] No-data handling remains honest.
- [ ] Scene idempotency intact.
- [ ] Observation idempotency intact.
- [x] Internal-job auth introduced as a DO-3 deliverable (section C) and now required by `copernicus-data`, `baseline-alerts` and `scheduled-ingestion`. At the pre-DO-3 checkpoint it did not exist.

### BE-5
- [ ] Seasonal baseline logic present.
- [ ] Duplicate alert constraint/logic present.
- [ ] Fallback alert behavior unchanged.
- [ ] Phase 2 indicators remain disabled.

### BE-6
- [ ] Dashboard API present.
- [ ] Honest unavailable/null semantics intact.
- [ ] Pipeline status behavior understood.
- [ ] No browser service-role exposure.

### FS-5
- [ ] Backend E2E test exists.
- [ ] Existing backend chain remains intact.
- [ ] Frontend authenticated leg remains separately pending.

### Preflight
- [ ] `npm run check` passes.
- [ ] No tracked `.env` files.
- [ ] No tracked secrets.
- [ ] Confirmed Validation Console artifacts (`docs/validation.md`, `docs/VALIDATION_CONSOLE.md`, `docs/TEST_COVERAGE.md`) are untracked and excluded from the production backend branch.
- [ ] Git working tree reviewed before DO-3 changes.

## B. Scheduler Design
- [ ] Scheduler platform selected.
- [ ] Cadence agreed.
- [ ] UTC behavior documented.
- [ ] Ingestion window defined.
- [ ] Retry behavior defined.
- [ ] Overlap/concurrency behavior defined.
- [ ] Region locked to `vembanad`.
- [ ] Source locked to `sentinel-2-l2a`.
- [ ] Aggregation locked to approved value (`P1D`) unless changed by approval.

## C. Authentication / Security
- [ ] Scheduler uses internal-job authentication.
- [ ] Secret is server-only.
- [ ] Unauthorized call rejected before privileged work.
- [ ] Request bounds preserved.
- [ ] No secret values logged.
- [ ] No production project hardcoded.
- [x] BE-4 and BE-5 live tests require explicit opt-in and a matching expected dev/test project ref before client construction.

## D. Scheduled BE-4
- [ ] Scheduler invokes existing BE-4 orchestration.
- [ ] Successful real-data path works.
- [ ] Retry does not duplicate scene.
- [ ] Retry does not duplicate observation.
- [ ] No-data creates no fabricated observation.
- [ ] Provider failure is distinguishable from no-data.

## E. Operational Run State (if approved)
- [ ] Schema approved before migration.
- [ ] `running` supported.
- [ ] `success` supported.
- [ ] `no_usable_data` supported.
- [ ] `failed` supported.
- [ ] Start/completion timestamps correct.
- [ ] Region/source associated correctly.
- [ ] Safe error metadata only.
- [ ] Latest-run query indexed appropriately.
- [ ] RLS posture safe.
- [ ] No browser-facing write policy added accidentally.

## F. BE-5 Chaining
- [ ] BE-5 is invoked only when appropriate.
- [ ] Failed BE-4 does not create misleading alert evaluation.
- [ ] No-data does not fabricate current reading.
- [ ] Duplicate alert prevention still passes.
- [ ] Seasonal behavior unchanged.

## G. Failure Notification
- [ ] Notification channel approved.
- [ ] Scheduler failure covered.
- [ ] Copernicus auth/API failure covered.
- [ ] Supabase failure covered.
- [ ] BE-5 failure covered if chained.
- [ ] Unexpected runtime failure covered.
- [ ] Message contains environment/region/source/time/stage.
- [ ] Message contains no secrets.
- [ ] Duplicate notifications are controlled if retries occur.

## H. Tests
- [ ] Scheduler payload test.
- [ ] Internal auth test.
- [ ] Successful execution test.
- [ ] Duplicate retry test.
- [ ] No-data test.
- [ ] Provider failure test.
- [ ] Persistence failure test.
- [ ] BE-5 chaining test if applicable.
- [ ] Alert duplicate test.
- [ ] Run-state lifecycle tests if applicable.
- [ ] Concurrency test or documented proof.
- [ ] Secret-redaction test.
- [ ] Environment guard test.

## I. Validation
- [ ] `npm run check` passes after DO-3.
- [ ] Guarded live dev/test success scenario passes.
- [ ] Guarded live duplicate scenario passes.
- [ ] Guarded live no-data scenario passes.
- [ ] Controlled failure notification tested safely.
- [ ] Production was not modified during validation.

## J. Final Review
- [ ] `BACKEND_ARCHITECTURE.md` updated if behavior changed.
- [ ] `BACKEND_VALIDATION.md` updated with verified evidence only.
- [ ] DO-3 documentation matches implementation.
- [ ] Remaining production prerequisites listed.
- [ ] Commit identity is `Chris Owen Akor <akorchrisowen@gmail.com>`.
- [ ] No AI/tool co-author trailers.
- [ ] No force push.
