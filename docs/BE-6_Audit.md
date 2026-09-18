# BE-6 Audit Prompt — Main Dashboard API

Audit `supabase/functions/dashboard-api/` and
`src/test/be6-dashboard-api.test.ts` against `docs/BE-6_DASHBOARD_API_V1.md`
and `docs/BE-6_INPUT_HANDOFF.md` before dev/test integration.

Verify that BE-6:

- reads only the confirmed BE-2/BE-5 tables and never `baseline_cache`;
- keeps service-role access server-side;
- returns `ndti`, `ndci`, and `ndwi` for every feature and calls NDWI Water
  Extent;
- preserves null and empty history, never zero-filling missing data;
- consistently filters current data, history, and alerts by requested source;
- bounds history and alert reads;
- returns only persisted BE-5 alert fields, with no invented alert status;
- reports pipeline health as `unknown` until ingestion-run persistence exists;
- correctly aggregates available/partial/unavailable states; and
- handles malformed requests and database failures without leaking internals.

Required verification: tests cover healthy readings, missing indicators, empty
history, alerts/no alerts, multiple features, source filtering, unavailable
data, malformed input, database failure, and non-fabrication; lint, both
typechecks, full tests, and `git diff --check` pass.
