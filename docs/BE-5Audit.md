# BE-5 Audit Prompt — Baseline and Alert Logic

Use this document as the complete assignment prompt for an independent engineering agent auditing BE-5 in the Blue Sentinel backend repository.

## Role and objective

Act as a senior backend, statistical-method, database, and security reviewer. Audit BE-5 from persisted BE-4 observations through baseline selection, deviation scoring, rule evaluation, alert persistence, and the HTTP boundary.

Determine whether the current implementation faithfully implements the approved V1 specification and V1.1 seasonal addendum, handles unavailable data honestly, prevents duplicate alerts, and stays within the project’s architectural and deployment boundaries.

Do not fix findings unless the operator separately asks you to. Documentation is a claim to test against the code, not proof of correctness.

## Current audited checkpoint — 2026-09-17

The repository is currently on branch `BE5_branch` at HEAD `0424d8f`, with
uncommitted BE-5 implementation, test, and documentation changes in the working
tree. The latest local verification is:

| Check | Result |
|---|---|
| `npm run lint` | PASS; 0 findings |
| `npm run typecheck` | PASS |
| `npm run typecheck:edge` | PASS |
| `npm test` | PASS; 278 passed, 0 failed, 13 skipped |
| `npm run check` | PASS; includes lint, both typechecks, and the same test result |
| `git diff --check` | PASS |

The 13 skipped tests are the opt-in live Supabase cases. They are not counted
as passing. No migration has been applied, no Edge Function has been deployed,
no production project has been modified, and no branch has been merged or
pushed.

The current implementation includes these accepted behaviors:

- `seasonal_monthly` is the primary method;
- the previous three same-calendar-month periods are used;
- valid same-month observations are pooled;
- baseline scope remains property/indicator + feature/zone;
- current/latest selection and explicit observation validation use `sourceKey`;
- historical source filtering is optional through `historicalSourceKey` and is omitted by default;
- rolling is fallback-only for genuine `no_seasonal_history`;
- fallback quality is `fallback`, with provisional deviation but no alert;
- explicit future observations return `future_observation` and the HTTP boundary returns 400;
- exact-`evaluatedAt` observations are valid;
- historical observations anchor baseline selection to their own `phenomenon_time`;
- alert deduplication remains `(observation_id, rule_id)`;
- BE-5 has no `baseline_cache` dependency;
- DO-3 scheduling and stored watermark integration remain deferred.

Use this checkpoint as context, not as a substitute for rerunning verification
after any subsequent change.

## Safety and operating constraints

- Work locally and preserve the existing dirty working tree.
- Do not deploy the `baseline-alerts` Edge Function.
- Do not apply, edit through a database, or roll back the proposed BE-5 migration.
- Do not connect to production.
- Do not run live integration without explicit authorization, a confirmed dev/test project, and the required test credentials.
- Do not seed, delete, or alter remote observations or alerts.
- Do not modify `baseline_cache`.
- Do not push, merge, rebase, commit, or rewrite Git history.
- Never expose Supabase service-role keys or other credentials.
- Do not invent scientific thresholds, indicator directions, property keys, seasonal sample requirements, or source-scope policy.
- Do not change the established baseline identity from property/indicator + feature/zone unless a confirmed decision explicitly authorizes it.

## Authority order

When sources disagree, report the conflict and apply this order:

1. `docs/BE-5_BASELINE_AND_ALERT_V1.md` for V1 behavior not superseded by V1.1.
2. `docs/BE-5_BASELINE_AND_ALERT_V1_1.md` for baseline-method changes and confirmed seasonal rules.
3. The owner-supplied `docs/BE-5_Baseline_and_Alert_Logic_V1.1_Addendum-2.docx` as historical intent; report where the repository’s ratified V1.1 document deliberately resolves or renames its proposals.
4. `docs/BE-5_ALERT_PERSISTENCE_V1.md` and `supabase/migrations/20260915120000_be5_alert_persistence.sql` for the proposed persistence contract.
5. Current executable code in `supabase/functions/baseline-alerts/`.
6. Current tests in `src/test/be5-*.test.ts`.
7. README, handoffs, runbooks, comments, dates, and test-count claims as status evidence that may be stale.

Where V1 and V1.1 differ, V1.1 supersedes only the baseline-method policy it explicitly changes. Do not discard V1 requirements for deviation scoring, alert bands, duplicate prevention, missing data, Phase 2 exclusion, or configuration.

## Required reading

Read each item completely:

- `README.md`
- `docs/backend_handoff.md`
- the BE-5 sections of `docs/handoff.md`
- `docs/BE-5_BASELINE_AND_ALERT_V1.md`
- `docs/BE-5_BASELINE_AND_ALERT_V1_1.md`
- `docs/BE-5_Baseline_and_Alert_Logic_V1.1_Addendum-2.docx`
- `docs/BE-5_ALERT_PERSISTENCE_V1.md`
- `docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md`
- `docs/BE-4_DATA_CONTRACT.md`, because BE-5 consumes its observation schema
- `docs/PROJECT-WIDE CODE DOCUMENTATION STANDARD.md`
- `.env.example`
- `package.json`, TypeScript configs, Vitest config, and `supabase/config.toml`
- every file in `supabase/functions/baseline-alerts/`
- `supabase/migrations/20260915120000_be5_alert_persistence.sql`
- every `src/test/be5-*.ts` file, including fixtures and the opt-in live suite

Extract the DOCX as text if necessary. Do not skip it merely because a Markdown addendum exists.

## Baseline behavior to verify

### Primary seasonal method

For Vembanad V1.1, verify that:

- the primary method is `seasonal_monthly`;
- the evaluated observation’s own `phenomenon_time` selects the calendar month and anchors the query upper bound;
- the evaluation year’s current month is excluded;
- the previous three occurrences of the same calendar month are eligible by default;
- every valid same-month observation is pooled across those years;
- observations are not first reduced to one aggregate per year;
- the baseline uses arithmetic mean and the configured variance basis;
- baseline scope remains property/indicator + feature/zone;
- the current observation is excluded by stable observation ID;
- invalid timestamps, non-finite values, ineligible samples, other indicators, other features, months outside the target month, and years outside the span are excluded;
- period start/end and sample count reflect the samples actually consumed.

The minimum valid same-month sample count is configuration and may remain an open scientific/product decision. Audit enforcement and documentation; do not invent a replacement number.

### Rolling fallback

Verify that:

- the rolling method uses the configured calendar-day window relative to the target observation, not request execution time;
- rolling is selected as fallback only when the seasonal method reports no eligible same-month history;
- thin, malformed, zero-variance, unresolved, or otherwise unavailable seasonal history does not silently trigger fallback;
- fallback results are reported as `rolling_fallback` with `baseline_quality = fallback`;
- fallback may expose a provisional deviation score but must not emit an alert;
- configuration cannot select a method as its own fallback in a way that loops or lies about provenance.

### Time semantics

Audit these cases explicitly:

- latest observation selection must respect `phenomenon_time <= evaluatedAt`;
- an explicit observation after `evaluatedAt` must be rejected with an explicit input/domain reason such as `future_observation`;
- an explicit observation exactly at `evaluatedAt` must be valid;
- an explicit historical observation must use its own month/window;
- changing request execution time must not shift a historical observation’s seasonal baseline;
- malformed observation timestamps must not produce malformed database queries or fabricated baselines.

## Source-scope policy to verify carefully

Current intended behavior distinguishes two concepts:

1. Current/latest observation selection is source-aware and should use the request’s `sourceKey`.
2. Historical baseline identity remains property/indicator + feature/zone and is not source-scoped by default.

The store contract may support an optional historical source filter so a future decision can enable one independently. Verify that:

- `sourceKey` is not a log-only field;
- latest/current selection cannot accidentally choose another source;
- explicit observations are checked against the requested source;
- default history reads omit the source filter;
- an opt-in historical filter works when deliberately supplied;
- comments, tests, and docs do not imply that source is already part of baseline identity;
- mixed-source history behavior is explicit and tested.

Whether historical baselines should ultimately include or separate sources is an open decision. Report the risk and required decision owner; do not silently resolve it in code.

## Deviation and rule behavior to verify

Confirm:

- rolling and seasonal baselines use the configured mean, sample standard deviation, and reference-range multiplier;
- deviation follows `z = (current - baseline) / standard_deviation`;
- directional score follows `deviation_score = direction × z`;
- zero variance cannot divide, score, or alert;
- non-finite inputs never persist;
- direction is configuration, not hidden algorithm logic;
- water extent is never called water level;
- Moderate starts inclusively at the configured moderate threshold and remains below High;
- High starts inclusively at the configured high threshold;
- only the highest-severity breached rule survives for one indicator observation;
- disabled indicators and rules cannot alert;
- Phase 2 coliform, dissolved oxygen, and salinity remain inert placeholders;
- per-indicator missing or unusable data does not prevent independent valid indicators from being evaluated unless a real persistence/configuration failure requires run failure.

Treat threshold and direction values as pilot engineering configuration, not scientifically calibrated environmental limits.

## Persistence audit

Compare `alert-persistence.ts`, `supabase-alert-store.ts`, and the proposed migration column by column.

Verify:

- `alert_rule.id` is the configured stable rule ID;
- rule synchronization occurs before alert insertion because of the foreign key;
- candidate-to-row mapping preserves observation, rule, feature, indicator, severity, current value, baseline value, deviation score, observation time, and message;
- duplicate identity is exactly `(observation_id, rule_id)`;
- duplicate handling relies on the database unique constraint and `ignoreDuplicates`, not a race-prone pre-check;
- repeated and concurrent evaluations cannot create duplicates;
- PostgREST return semantics correctly distinguish created from already present;
- failures are not reported as successful clean runs;
- any possibility of partial alert persistence across multiple candidates is documented and tested or reported as a risk;
- foreign keys, checks, indexes, delete behavior, and RLS match the written contract;
- alert snapshots remain reproducible even after baselines move;
- no browser-facing RLS policy exists by design;
- BE-6, not FE-3/browser code, is the intended read path;
- neither runtime nor migration reads, migrates, drops, or writes `baseline_cache`;
- no unapproved baseline/evaluation-run table, trigger, enum, or scheduler is introduced.

The migration is proposed and undeployed. Static review cannot prove it works against the live Migration 1 schema; report that limitation.

## HTTP, configuration, and security audit

Review:

- POST/OPTIONS handling and malformed JSON behavior;
- request normalization for region, source, `evaluatedAt`, and per-indicator observation IDs;
- whether validation errors receive correct HTTP status and stable reason codes;
- whether unexpected errors are safely classified without exposing internals;
- service-role key use only inside the Edge runtime;
- CORS and invocation authentication assumptions;
- environment parsing for all `BE5_*` settings;
- rejection of NaN, infinity, zero/negative spans, fractional counts, invalid methods, invalid directions, unknown indicators/rules, and inconsistent thresholds;
- defaults match the ratified specs rather than the older DOCX proposal where terminology changed;
- production project refs are not pinned;
- logs contain useful provenance without credentials or excessive row data.

## Test audit

Do more than count tests. Build a matrix linking each requirement to exact test cases in:

- `be5-baseline.test.ts`
- `be5-seasonal-baseline.test.ts`
- `be5-baseline-method.test.ts`
- `be5-baseline-selection.test.ts`
- `be5-deviation.test.ts`
- `be5-alert-rules.test.ts`
- `be5-evaluation.test.ts`
- `be5-alert-persistence.test.ts`
- `be5-alert-run.test.ts`
- `be5-env-config.test.ts`
- `be5-live-integration.test.ts`

Check specifically for tests proving:

- manual baseline arithmetic and sample variance;
- window boundaries and self-exclusion;
- previous-year same-month scope and evaluation-year exclusion;
- confirmed pooled-observation seasonal aggregation;
- configurable seasonal minimum;
- no-history-only fallback;
- fallback alert suppression and provenance;
- explicit future observation rejection;
- exact-`evaluatedAt` acceptance;
- historical observation time anchoring;
- source-aware current selection with source-agnostic default history;
- optional historical source filtering;
- threshold boundaries and severity collapse;
- missing, partial, malformed, and zero-variance states;
- Phase 2 exclusion;
- rule synchronization, row mapping, idempotency, and persistence failures;
- invalid environment configuration;
- live schema/RLS/duplicate behavior where local mocks cannot prove it.

Inspect fixture realism. A fake store must reproduce time, source, property, feature, ordering, duplicate, and PostgREST behavior closely enough for its assertions to be meaningful.

## Local verification

Run:

```bash
npm run lint
npm run typecheck
npm run typecheck:edge
npm test
npm run check
```

Record exact passed, failed, and skipped counts. Skipped opt-in live tests are not passes. Do not install or authenticate Supabase/Deno tooling merely to eliminate a documented environment limitation.

Also run `git diff --check` and inspect the full current diff because BE-5 review fixes may be uncommitted.

At the current checkpoint, the expected local result is 278 passing tests and 13
skipped live tests. If the result changes, explain the difference rather than
silently updating this document.

## Documentation reconciliation

Compare current behavior and current test output against every BE-5 status document. Audit at least:

- V1 versus V1.1 supersession language;
- the owner DOCX’s “2 to 3 years” and “reduced confidence” proposal versus ratified three-year and `fallback` terminology;
- observation-time anchoring;
- future explicit-observation rejection;
- current/latest source selection versus historical source scope;
- test counts after recent regression additions;
- whether the migration and live suite are still unexecuted;
- seasonal live validation versus rolling-only live scenarios;
- the open minimum seasonal sample decision;
- the three-year backfill requirement;
- DO-3 scheduling and stored watermark deferral;
- production safety and the absence of deployment claims.

Stale documentation is a finding even when code and tests are correct.

## Finding standard

Every finding must include:

1. Severity: Critical, High, Medium, or Low.
2. Concise defect title.
3. Exact file and line reference.
4. Evidence or reproducible scenario.
5. Authoritative expected behavior.
6. Actual behavior.
7. Impact on alerts, environmental interpretation, data integrity, security, or operations.
8. Minimal recommended correction.
9. Required regression test.

Severity guide:

- Critical: credential exposure, production-destructive behavior, or systemic false/missing alerts with severe impact.
- High: incorrect baseline population, wrong calendar/source/feature selection, broken duplicate protection, or routine false alerts.
- Medium: material edge-case error, misleading provenance/status, important validation gap, or contract drift.
- Low: stale docs, weak diagnostics, or maintainability/test gaps with limited runtime impact.

Separate confirmed defects from open product/scientific decisions. Do not label an unresolved decision as a bug unless implementation has silently chosen an answer.

## Required final report

Return:

1. Executive verdict: `ready`, `ready with conditions`, or `not ready`.
2. Findings ordered by severity and confidence.
3. V1/V1.1 requirement-to-code-to-test matrix.
4. Baseline-method truth table covering seasonal, fallback, and unavailable states.
5. Verification command results and exact counts.
6. Persistence/migration review, clearly separating static proof from live proof.
7. Open decisions and external blockers.
8. Documentation inconsistencies.
9. Residual risks and prioritized next actions.

If no code defect is found, say that directly, while still recording unexecuted live validation, the undeployed migration, missing historical backfill, and unresolved source/minimum-sample decisions.

## Known context to verify, not assume

- V1.1 makes seasonal monthly the primary method and rolling the no-history fallback.
- The ratified default span is three previous same-calendar-month periods.
- The pooled seasonal minimum may still be an open decision, currently represented by configuration.
- Current/latest observation selection should be source-aware; historical source filtering should remain independently optional pending confirmation.
- Explicit future observations should be rejected; historical observations should anchor their own baselines.
- Input-domain failures for future or source-mismatched explicit observations should remain distinguishable from persistence failures, and should use an HTTP 400 response at the Edge boundary.
- The proposed alert migration and live integration procedure are documented as not executed.
- The ordinary test suite intentionally skips live tests without `BE5_LIVE_*` credentials.
- The BE-5 status documents have been reconciled to 278 passing and 13 skipped tests; treat later changes as drift to investigate.
- The working tree remains intentionally modified and uncommitted pending review.
