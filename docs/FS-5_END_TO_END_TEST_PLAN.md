# FS-5 End-to-End Test Plan — Proposed

**Scope:** validate the deployed Phase-1 flow without changing BE-4, BE-5, or
BE-6 implementation. This is a plan only; no FS-5 test is implemented here.

## Preconditions

- A designated non-production Supabase project with BE-4/BE-5/BE-6 functions
  and their approved migrations deployed.
- Server-side Copernicus and Supabase secrets configured; no secret is logged.
- A test user/authentication path approved by BE-7/FS-2.
- Isolated, clearly identifiable test observations and alerts with cleanup
  authorization.

## Scenario

1. Invoke a small bounded Copernicus interval for Vembanad through BE-4.
   Assert NDTI, NDCI, and NDWI are persisted for the dynamically resolved
   whole-area feature, or assert the explicit no-fabrication result for an
   unusable interval.
2. Invoke BE-5 for the resulting observation/history. Assert the configured
   baseline outcome and, for a controlled triggering reading, one persisted
   alert with duplicate protection on rerun.
3. Request BE-6 with the same region/source. Assert its current reading,
   provenance, bounded history, availability, pipeline `unknown` state, and
   persisted alert match the database-backed outcome.
4. Authenticate as the approved dashboard user and load the dashboard. Assert
   FE panels render the BE-6 response, including Water Extent/NDWI terminology
   and an obvious unavailable state where no usable observation exists.
5. Repeat the relevant reads/runs. Assert no duplicate observation or alert is
   created and no frontend fallback value appears.
6. Clean up only the isolated test data and verify it is absent afterward.

## Acceptance evidence

- Correlated request/observation/alert identifiers, with credentials redacted.
- API response and rendered dashboard assertions for healthy, alerting, and
  unavailable cases.
- Database counts before/after rerun and cleanup.
- No production project, production data, or browser service-role access.

## Known dependency

Until the BE-2 ingestion-run/status model exists, the unavailable scenario can
assert no observation and BE-6 `unavailable`/`unknown` semantics, but cannot
assert a durable provider-specific no-data reason.
