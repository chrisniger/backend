# DO-3 Audit and Acceptance

## 1. Audit Principle

Audit DO-3 deeply, while extending into BE-4, BE-5, BE-6 and FS-5 only where DO-3 modifies shared contracts, persistence, security, orchestration, migrations, or API behavior.

If earlier components are untouched:
- run regression tests;
- verify contracts;
- do not perform an unnecessary full manual re-audit.

If a shared/core component changed, widen the audit automatically.

## 2. Required Previous-State Verification

Before accepting any DO-3 result, verify the pre-DO-3 backend checkpoint:

```text
BE-4: complete and validated
BE-5: complete and validated
BE-6: complete and validated
FS-5 backend chain: validated
Frontend authenticated FS-5 leg: still pending/separate
```

Required command:

```bash
npm run check
```

If the baseline fails before DO-3 changes, stop.

## 3. DO-3 Acceptance Criteria

### AC-1 Automatic Execution
The scheduled job runs automatically according to the approved cadence.

### AC-2 Real Data Persistence
A scheduled run can result in real Vembanad Sentinel-2 observations when usable data exists.

### AC-3 Idempotent Retry
Rerunning the same logical ingestion does not duplicate scenes, observations, or alerts.

### AC-4 Honest No-Data
A known no-data/cloud-only interval creates no fabricated measurement, does not reuse stale data, and remains distinguishable from system failure.

### AC-5 Failure Notification
At least one safe controlled failure produces the approved sanitized notification.

### AC-6 Security
Internal-job auth is required; privileged secrets remain server-side; scope/date bounds remain enforced; production is not the default target.

### AC-7 Regression
Existing BE-4, BE-5, BE-6 and FS-5 backend tests remain passing.

### AC-8 Production Boundary
Report separately: implemented, locally tested, validated in dev/test, ready for review, ready for production.

## 4. Audit Areas

Audit scheduler configuration, BE-4 integration, run-state lifecycle if implemented, BE-5 chaining, BE-6 impact, notifications, concurrency, retry safety, no-data semantics, and environment isolation.

## 5. Failure Matrix

| Failure | Expected Result |
|---|---|
| Invalid scheduler auth | Rejected before privileged work |
| Copernicus OAuth failure | Failed run + safe notification |
| Copernicus API failure | Failed run + safe notification |
| No usable data | No observation; no fabricated alert; non-failure operational state |
| Supabase persistence failure | Failed run + safe notification |
| Duplicate retry | No duplicate business data |
| BE-5 failure if chained | Ingestion outcome preserved; alert-stage failure visible |
| Unexpected exception | Failed run + sanitized notification |

## 6. Test Requirements

Review coverage for scheduler request construction, auth, bounded window, success, duplicate retry, no-data, provider failure, persistence failure, BE-5 chaining, duplicate alerts, run-state lifecycle, concurrency, notifications, secret redaction, and environment guards.

## 7. Audit Severity

- **CRITICAL** — secret exposure, production mutation risk, auth bypass, destructive migration.
- **HIGH** — failure marked success, duplicate business data, serious regression.
- **MEDIUM** — incomplete failure handling, weak validation, race condition, test gap.
- **LOW** — maintainability/documentation mismatch.
- **INFO** — non-blocking future improvement.

## 8. Final Audit Output

Report:
1. Branch and commit.
2. Pre-DO-3 baseline result.
3. Exact DO-3 changes.
4. Previous components touched/not touched.
5. Scheduler result.
6. BE-4 integration result.
7. BE-5 integration result.
8. BE-6 impact.
9. Run-state result if applicable.
10. Idempotency result.
11. No-data result.
12. Failure notification result.
13. Security result.
14. `npm run check` result.
15. Live dev/test result.
16. Findings by severity.
17. Production-readiness gaps.
18. Final verdict: PASS / PASS WITH CONDITIONS / FAIL / NOT FULLY TESTED.

## 9. Remediation Record (2026-09-29)

A read-only audit of the DO-3 commit returned PASS WITH CONDITIONS. The
initial conditions were remediated on `feature/do-3-scheduled-ingestion` without
redesigning DO-3 and without deploying anything (`npm run check`: 395 passed,
24 skipped). The targeted follow-up remediation is documented separately after
its checks complete.

| Finding | Resolution |
|---|---|
| F-01 status semantics | BE-4 now reports `success` for new, all-duplicate and mixed runs, and exposes created / duplicates-skipped / attempted / unresolved counts. Only genuinely unwritten observations make a run `partial`. |
| F-02 boundary exceptions | An unexpected exception outside a stage is reported as a failed run and routed through the shared notifier; the HTTP response carries only a redacted message. |
| F-03 dead-man | `dead-man.ts` provides a health classifier plus a read-only `cron.job_run_details` query using run timestamps/status only; no `return_message` cast or `net._http_response` dependency. External delivery remains pending infrastructure approval. |
| F-04 durable run state | No `ingestion_run` table created. Deferral preserved: BE-6 pipeline status remains `unknown`. |
| F-05 boundary auth tests | The three privileged entrypoints delegate to one shared request boundary, and its request→response wiring is tested (missing `401`, wrong `401`, unconfigured `500`, valid delegates). |
| F-06 concurrency | Overlap is documented as intentionally allowed and tested: overlapping runs create no duplicate scenes, observations or alerts, and two failing runs produce two notifications. |
| F-10 response redaction | BE-4 and BE-5 logs and responses use a shared redactor for credential-shaped values; synthetic service-role, Copernicus, internal-job, Authorization/Bearer, and apikey regressions are covered. |
| F-11 CORS | BE-4, BE-5, and `scheduled-ingestion` are internal server-to-server endpoints with no approved browser caller; wildcard CORS was removed while POST and no-work OPTIONS behavior remain. |
| F-12 date-span bound | BE-4 enforces the maximum inclusive date span server-side, aligned with the widest approved scheduled window. |

Still outstanding, and not to be reported as complete: production deployment of
`scheduled-ingestion`/cron, reconciliation of dev/test migration history after
state verification, an approved external notification channel, external
dead-man delivery, durable ingestion-run history, and live dev/test validation
of the scheduled run.

## 10. Targeted remediation (2026-10-03)

The follow-up fixes the return-message cast assumption using timestamp/status
cron history, adjusts FS-5 to verify its fixture in NDCI history instead of
assuming global latest, adds explicit expected-ref guards to BE-4/BE-5 live
tests, locks BE-4/BE-5 Phase 1 scope, redacts boundary errors, and removes
wildcard CORS from internal endpoints. Local regression result: ESLint,
backend TypeScript, Edge TypeScript passed; Vitest 432 passed, 24 guarded live
cases skipped. The guarded remote suites and DO-3 scheduled live run were not
available and are not claimed as validated.
