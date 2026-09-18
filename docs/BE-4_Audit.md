# BE-4 Audit Prompt — Automatic Satellite Data Pipeline

Use this document as the complete assignment prompt for an independent engineering agent auditing BE-4 in the Blue Sentinel backend repository.

## Role and objective

Act as a senior backend, data-pipeline, and security reviewer. Audit the BE-4 automatic Sentinel-2 ingestion pipeline from HTTP request through Copernicus processing and Supabase persistence.

Your task is to determine whether the implementation is correct, safe, internally consistent, adequately tested, and faithful to the confirmed project contracts. Do not implement fixes unless the operator separately asks you to do so. Produce an evidence-backed review that another engineer can act on.

Treat documentation as evidence to verify, not as proof that the implementation is correct.

## Safety and operating constraints

- Work locally and read-only, apart from temporary test/build artifacts produced by existing project commands.
- Do not deploy an Edge Function.
- Do not run a migration or alter a database.
- Do not connect to production.
- Do not run the live integration runbook without explicit authorization and confirmed dev/test credentials.
- Do not seed reference data.
- Do not expose, print, copy, or commit credentials.
- Do not push, merge, rebase, commit, or rewrite Git history.
- Preserve all pre-existing working-tree changes. Start with `git status --short` and clearly distinguish existing changes from anything produced during the audit.
- Verify the confirmed `observed_property.key` mapping: `ndti` → Turbidity,
  `ndci` → Chlorophyll, and `ndwi` → Water_Extent.
- Never treat water extent/NDWI as water level.
- Do not expand BE-4 into BE-5 alerting or DO-3 scheduling.

## Authority order

When sources disagree, use this order and report the conflict:

1. Confirmed BE-2 Migration 1 DDL recorded in `docs/BE-4_DATA_CONTRACT.md`.
2. Explicit project decisions and acceptance boundaries in `docs/handoff.md`.
3. Current executable behavior in `supabase/functions/copernicus-data/`.
4. Current tests in `src/test/copernicus-*.test.ts`.
5. `docs/BE-4_LIVE_INTEGRATION_RUNBOOK.md`, `docs/backend_handoff.md`, and `README.md` as operational/status documentation.
6. Comments and historical status/count claims, which may be stale.

Do not silently resolve a contradiction. Identify both sources, explain the consequence, and state which authority you followed.

## Required reading

Read each file completely before reaching conclusions:

- `README.md`
- `docs/backend_handoff.md`
- `docs/handoff.md`
- `docs/BE-4_DATA_CONTRACT.md`
- `docs/BE-4_LIVE_INTEGRATION_RUNBOOK.md`
- `docs/PROJECT-WIDE CODE DOCUMENTATION STANDARD.md`
- `.env.example`
- `package.json`
- `tsconfig.json`
- `tsconfig.edge.json`
- `vitest.config.ts`
- `supabase/config.toml`
- every file in `supabase/functions/copernicus-data/`
- `src/test/copernicus-processing.test.ts`
- `src/test/copernicus-persistence.test.ts`
- `src/test/copernicus-ingestion-integration.test.ts`

Inspect related BE-5 code only where necessary to verify the handoff boundary from persisted observations. Do not audit BE-5 under this assignment.

## Confirmed BE-4 scope to verify

BE-4 should independently:

1. Accept and validate an ingestion request for Vembanad and Sentinel-2 L2A.
2. Authenticate with Copernicus Data Space without leaking secrets.
3. Build a Statistics API request for the configured bounding box, time range, aggregation interval, and cloud limit.
4. Validate provider response shape before calculations or persistence.
5. produce only the Phase 1 spectral indicators:
   - NDTI as the turbidity proxy;
   - NDCI as the chlorophyll proxy;
   - NDWI as water extent.
6. Distinguish successful no-data outcomes from failures.
7. Persist usable observations through the confirmed Migration 1 schema.
8. Resolve the whole-area `feature_of_interest` from `region_id`; never hard-code its UUID.
9. Use the confirmed `observed_property.key` mappings (`ndti` / `ndci` / `ndwi`)
   and verify incomplete injected mappings fail closed.
10. Enforce idempotency through confirmed database unique constraints, not application-side check-then-insert logic.
11. Remain independently callable before DO-3 scheduling exists.

The following are not BE-4 deliverables:

- baseline calculation, deviation scores, thresholds, or alerts;
- scheduler deployment or cron orchestration;
- Migration 2 ingestion-run/status storage before BE-2 publishes its contract;
- writes to `baseline_cache`;
- zone-level processing beyond the confirmed whole-area feature;
- calibrated physical turbidity/chlorophyll values unless separately approved;
- water level derived from NDWI.

## Audit procedure

### 1. Establish repository state

Record:

- current branch and HEAD;
- working-tree changes;
- relevant recent commits;
- installed Node/npm versions;
- whether dependencies are already present;
- whether Deno/Supabase CLI is available, without installing or authenticating anything.

Do not assume test counts in handoff documents are current. Derive counts from the actual run.

### 2. Trace the runtime end to end

Follow one successful request through:

```text
HTTP boundary
  -> request parsing and defaults
  -> credential/configuration validation
  -> Copernicus authentication
  -> Statistics request construction
  -> provider response validation
  -> availability classification
  -> NDTI/NDCI/NDWI extraction
  -> domain observations
  -> feature/scene/observation persistence
  -> HTTP status and response body
```

For every transition, verify input validation, type assumptions, failure classification, logging, and whether partial work can be reported inaccurately.

### 3. Audit provider and scientific processing

Verify at minimum:

- token and Statistics endpoints, request headers, timeout behavior, and abort handling;
- error messages cannot leak bearer tokens, client secrets, service keys, or raw sensitive payloads;
- bbox ordering and CRS are correct for the API contract;
- date boundaries and aggregation intervals are unambiguous UTC values;
- cloud-limit defaults and validation are consistent across HTTP parsing and client payload construction;
- the evalscript output band ordering matches the TypeScript interpretation;
- NDTI, NDCI, and NDWI formulas and band assignments are consistent in evalscript, helpers, tests, and documentation;
- response validation rejects malformed, non-finite, and incomplete statistics;
- empty responses and zero usable pixels become `no_data`, not zero-valued observations;
- multi-interval provider responses do not accidentally discard, merge, or mislabel intervals;
- `sample_count`, standard deviation, water fraction, and timestamps preserve correct provenance;
- prototype compatibility conversions cannot enter confirmed BE-4 persistence as calibrated measurements.

Flag scientific claims that exceed what the repository proves.

### 4. Audit orchestration and error semantics

Confirm the pipeline distinguishes:

- configuration failure;
- authentication failure;
- provider HTTP failure;
- timeout;
- invalid provider response;
- calculation/processing failure;
- persistence failure;
- ordinary no-data conditions;
- partial success caused by unresolved indicator keys or duplicates.

Check whether status, `recordsProcessed`, unresolved indicators, logs, and HTTP codes tell the same story. Look for cases where writes can partially succeed while the response suggests nothing was written, or where failure messages expose external details.

### 5. Audit the persistence boundary

Compare all store queries and row mappings directly against `docs/BE-4_DATA_CONTRACT.md`.

Verify:

- `scene` identity is exactly `(region_id, source_id, scene_date)`;
- observation identity is exactly `(property_key, feature_id, source_id, phenomenon_time)`;
- scene upsert behavior and observation ignore-duplicate behavior match those constraints;
- the feature query is limited to the requested region and `kind = 'whole_area'`;
- one scene is shared correctly by observations from the same satellite interval/day;
- `scene_date` is derived in UTC from the provider observation time;
- duplicate retries do not overwrite existing observations or `created_at`;
- no scene or observation is written for unusable data;
- `valid_fraction` and `cloud_coverage` are not fabricated;
- unresolved property keys cannot create malformed rows;
- foreign-key and PostgREST failures are surfaced accurately;
- there is no hidden dependency on `baseline_cache` or unconfirmed Migration 2 objects.

Specifically compare every SQL example in the live runbook against the confirmed schema. Do not assume a runbook query is valid merely because it is documented. For example, verify that every selected column actually exists on the table being queried.

### 6. Audit HTTP and security boundaries

Review:

- request method handling and malformed JSON behavior;
- input bounds, date ordering, numeric limits, and unsupported fields;
- authentication expectations at the Supabase function boundary;
- CORS behavior and whether it matches the intended server/client architecture;
- use of the service-role key strictly on the server;
- log redaction and error-body exposure;
- environment-variable validation;
- denial-of-service risks from excessive ranges, intervals, payload sizes, or provider calls;
- whether production project references or credentials are pinned anywhere.

Separate confirmed vulnerabilities from deployment assumptions that need external confirmation.

### 7. Audit tests rather than merely counting them

Map each requirement to a specific test. Verify that mocks reproduce the important database and HTTP semantics rather than making the implementation pass trivially.

Required behavioral coverage includes:

- successful provider authentication and fetch;
- malformed and non-JSON provider responses;
- timeouts and HTTP failures;
- no observations, no usable pixels, and invalid statistics;
- all three Phase 1 indicators and interval timestamps;
- unresolved property keys;
- feature lookup failure;
- first-run inserts;
- repeated and overlapping-run idempotency;
- duplicate counts and partial status;
- no-data producing no writes;
- database failure propagation;
- credential redaction;
- request validation at the HTTP boundary where feasible.

Identify assertions that only verify mocks, branches that are untested, and live claims unsupported by local tests.

### 8. Run local verification

Run, in this order:

```bash
npm run lint
npm run typecheck
npm run typecheck:edge
npm test
npm run check
```

If a command fails, preserve the first useful error and determine whether the failure is caused by the implementation, test environment, dependency state, or pre-existing working-tree changes. Do not install tools or modify lockfiles unless explicitly authorized.

Do not describe skipped live tests as passing. Record passed, failed, and skipped counts separately.

### 9. Reconcile documentation

Check that README, handoffs, runbook, environment examples, code comments, and current tests agree on:

- implemented versus blocked phases;
- test counts and dates;
- confirmed versus unresolved property keys;
- response fields versus log-only metrics;
- no-data behavior;
- live integration status;
- Migration 2 dependency;
- production safety;
- water extent terminology.

Treat stale status claims as documentation findings even when runtime code is correct.

## Finding standard

Report only actionable findings. Each finding must contain:

1. Severity: Critical, High, Medium, or Low.
2. Short title describing the defect, not the symptom.
3. Exact file and line reference.
4. Evidence and a reproducible scenario.
5. Expected behavior from the authoritative contract.
6. Actual behavior.
7. User, data, security, or operational impact.
8. Minimal recommended correction.
9. Missing regression test, where applicable.

Severity guide:

- Critical: credential exposure, production-impacting destructive behavior, or systemic data corruption.
- High: incorrect persisted measurements, broken idempotency, cross-region/source corruption, or routine pipeline failure.
- Medium: important edge-case failure, misleading status, material validation gap, or contract drift.
- Low: documentation/test-maintainability defect with limited runtime impact.

Do not elevate style preferences to findings. Put non-blocking improvements in a separate section.

## Required final report

Return the audit in this order:

1. Executive verdict: `ready`, `ready with conditions`, or `not ready`.
2. Findings ordered by severity, then confidence.
3. Requirement-to-test coverage matrix.
4. Verification command results with exact counts.
5. Confirmed external blockers and unresolved decisions.
6. Documentation inconsistencies.
7. Residual risks that cannot be proven locally.
8. Recommended next actions in priority order.

If no code defects are found, say so explicitly, but still report skipped live validation, unresolved external inputs, and documentation drift. Never claim production readiness solely from mocked tests.

## Known context to verify, not assume

- The confirmed seeded identifiers are expected to be `vembanad` and `sentinel-2-l2a`.
- Exact `observed_property.key` values are confirmed: `ndti`, `ndci`, `ndwi`.
- Ingestion-run/no-data persistence is blocked on a BE-2 Migration 2 contract.
- Live BE-4 integration is documented as prepared but unexecuted.
- The current repository may have BE-5 changes in the working tree; do not attribute them to BE-4.
- Historical handoff test totals may be stale after later BE-5 work.
