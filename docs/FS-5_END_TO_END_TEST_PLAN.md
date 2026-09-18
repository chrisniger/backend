# FS-5 End-to-End Test Plan — Proposed

**Scope:** validate the Phase-1 path without changing BE-4, BE-5, or BE-6
implementation. FS-5 is split so completed backend evidence is not confused
with the separately blocked authenticated frontend/dashboard leg.

## Backend E2E chain — implemented and executed

`src/test/fs5-end-to-end.test.ts` is opt-in (`FS5_LIVE_E2E=1`) and refuses any
URL whose project ref is not `wgbdrverontxeqnaspcn`
(`blue-sentinel-dev_TEST`). It uses local server-side credentials only and
never deploys an Edge Function or contacts production.

### Executed evidence — 2026-09-18

- Bounded real Copernicus BE-4 ingestion for 2024-01-10–16 processed all three
  persisted Phase-1 properties (`ndti`, `ndci`, `ndwi`) on the Vembanad
  whole-area feature. Its rerun attempted three observations and inserted zero.
- A strict-cloud 2024-07-15–16 interval returned `no_data`; observation count
  was unchanged, so no value was fabricated.
- A deterministic, disposable chlorophyll observation was inserted only for
  the BE-5/BE-6 alert leg. BE-5 created one alert, then a rerun created zero
  and reported one already present.
- BE-6 returned `ndti`, `ndci`, and `ndwi`, valid persisted provenance, bounded
  history, `available` overall/whole-area availability, `pipeline.status =
  "unknown"`, and the persisted chlorophyll alert. No null was zero-filled.
- Cleanup removed exactly one FS-5 observation and its one cascading alert.
  Existing BE-4/BE-5 dev/test data was not changed.

## Frontend authenticated dashboard leg — blocked externally

The Sprint Backlog FS-5 acceptance also requires an authenticated user to see
the result on the dashboard. That leg is not a backend failure and has not been
implemented here because all of the following are outside this repository's
current scope:

1. Frontend repository plus browser E2E harness.
2. Authorized dev/test deployment of BE-6 for browser access.
3. BE-7 / FS-2 authenticated dashboard path.

Once available, add a frontend E2E scenario that consumes BE-6 only, renders
Water Extent/NDWI and the persisted alert, and makes unavailable data visibly
honest without a fallback number.

## Remaining backend input gap

Until the BE-2 ingestion-run/status model exists, the unavailable scenario can
assert no observation and BE-6 `unavailable`/`unknown` semantics, but cannot
assert a durable provider-specific no-data reason.
