# Test Coverage

| Area | Console coverage |
| --- | --- |
| Console authentication | Unauthenticated API rejection |
| Environment safety | Explicit dev/test acknowledgement and exact project-ref match |
| BE-4 boundary | Fixed Vembanad/Sentinel-2 scope and server-only internal secret |
| BE-5 boundary | Authenticated, server-side proxy boundary |
| BE-6 boundary | Fixed scope and bounded history/alert queries |
| BE-4 acceptance scenarios | Known successful, duplicate, strict-cloud no-data, historical, and fixed validation rejection |
| BE-5 acceptance scenarios | January seasonal/duplicate references plus controlled fallback, insufficient-history, and missing-observation guidance |
| BE-6 acceptance scenarios | Current, historical, empty-history, and fixed validation-rejection queries |
| FS-5 | Guard, BE-4 run/repeat, BE-5 evaluation, and BE-6 response; fixture-only alert duplicate and cleanup are skipped |

The scenario matrix maps to BE-4 ingestion/idempotency/no-data/request validation, BE-5 seasonal/fallback/availability/alert idempotency, BE-6 availability/history/alerts/request validation, and the backend portion of FS-5. Run `npm --prefix validation-console test` for boundary tests. Run `npm run check` for the existing backend lint, typecheck, edge typecheck, and test suite.
