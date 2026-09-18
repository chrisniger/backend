# BE-6 Dashboard API (V1)

`GET /functions/v1/dashboard-api?region=vembanad&source=sentinel-2-l2a&historyDays=90&alertLimit=50`

`region` is required. `source` filters current observations, history, and
alerts when present. `historyDays` is 1–366 (default 90); `alertLimit` is
1–100 (default 50). The endpoint is server-side and read-only. It uses no
`baseline_cache`, does not ingest data, and does not evaluate alerts.

```json
{
  "version": "v1",
  "generatedAt": "2026-09-18T12:00:00.000Z",
  "region": { "id": "vembanad" },
  "source": { "id": "sentinel-2-l2a" },
  "availability": "partial",
  "pipeline": {
    "status": "unknown",
    "latestObservationAt": "2026-01-12T00:00:00.000Z",
    "unavailableReason": null,
    "reasonSource": "not_persisted"
  },
  "features": [{
    "id": "feature-id",
    "kind": "whole_area",
    "availability": "available",
    "indicators": [{
      "key": "ndwi",
      "label": "Water Extent",
      "formulaRef": "NDWI",
      "unit": "index",
      "direction": 1,
      "availability": { "status": "available", "unavailableReason": null },
      "latest": {
        "value": -0.24,
        "observedAt": "2026-01-12T00:00:00.000Z",
        "sceneDate": "2026-01-12",
        "sourceId": "sentinel-2-l2a",
        "sampleCount": 25500,
        "validFraction": null,
        "stdDev": null
      },
      "history": []
    }]
  }],
  "alerts": []
}
```

Every feature always contains `ndti` (Turbidity), `ndci` (Chlorophyll), and
`ndwi` (Water Extent). Missing readings remain `latest: null`; missing history
remains `history: []`; no values are zero-filled or fabricated.

Overall and feature availability are `available` when all expected indicators
have a valid current observation, `partial` when some do, and `unavailable`
when none do. Individual indicators are `available` or `unavailable`.

`pipeline.status` is deliberately `unknown`: observations show data freshness,
not ingestion-job health. The current schema persists no no-usable-data reason,
so `unavailableReason` remains null. A future ingestion-run/status record can
populate these fields without a response break.

Alerts expose only BE-5 migration columns: identity, rule, feature, indicator,
severity, snapshots, timestamps, message, and source provenance from the linked
observation. There is no persisted alert status/resolution, so the API does not
call alerts active or resolved.

Errors: `400` validation, `404` unknown region/source, `405` method, `500`
missing server configuration, and `503` database read failure. No partial or
fabricated response replaces a failed database read.

The remaining BE-6 input gap is durable ingestion-run/no-usable-data status
persistence. It does not block the current read API, but it prevents a durable
unavailable-reason or job-health timeline.

## Dev/test live acceptance — 2026-09-18

The opt-in read-only suite ran against the personal non-production
`blue-sentinel-dev_TEST` project. **15 live checks passed, 0 failed, and 1 was
skipped; 2/2 opt-in integration tests passed.** The full local suite reported
**290 passed and 23 skipped**.

The source-filtered Vembanad response returned `ndti`, `ndci`, and `ndwi` for
the whole-area feature. All latest readings were at
`2026-01-12T00:00:00+00:00`; overall and whole-area availability were
`available`. It returned the persisted Moderate chlorophyll alert.

For `historyDays=90`, each indicator's history was correctly empty: the real
January observations fall outside the September request window. The response
kept `pipeline.status = "unknown"`, derived `latestObservationAt` from the
persisted observations, and left `unavailableReason` null. No contract mismatch
or RLS/authentication problem was observed.
