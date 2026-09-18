# BE-4 Data Contract — Confirmed BE-2 Migration 1 Schema

**Project:** Blue Sentinel / Maritime Intelligence Platform
**Pilot:** Vembanad Lake Phase 1
**Workstream:** BE-4 — Automatic Satellite Data Pipeline
**Last updated:** 2026-09-18
**Status:** Migration 1 definitions and Phase 1 reference data confirmed. Scene and observation persistence is implemented against them. Only the no-data/run-status representation remains unresolved (see §7).

This document records the authoritative database contract for BE-4. The definitions below are the source of truth supplied by the BE-2 owner. BE-4 does not redesign them, and no competing table, enum, status column, or duplicate-key strategy has been introduced.

## 1. Confirmed tables in scope

| Table | Role in BE-4 |
|---|---|
| `region` | Parent of a scene. `id` is a text identifier. |
| `source` | Data source (`id` text identifier). |
| `feature_of_interest` | Spatial target referenced by each observation. |
| `observed_property` | Indicator definition referenced by each observation's `property_key`. |
| `scene` | One satellite acquisition day for a region/source pair. |
| `observation` | One measured indicator value for a feature at a point in time. |

### Confirmed `scene`

```sql
CREATE TABLE public.scene (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    region_id TEXT NOT NULL REFERENCES public.region(id),
    source_id TEXT NOT NULL REFERENCES public.source(id),
    scene_date DATE NOT NULL,
    cloud_coverage NUMERIC,
    ingested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(region_id, source_id, scene_date)
);
```

### Confirmed `observation`

```sql
CREATE TABLE public.observation (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    property_key TEXT NOT NULL REFERENCES public.observed_property(key),
    feature_id UUID NOT NULL REFERENCES public.feature_of_interest(id),
    source_id TEXT NOT NULL REFERENCES public.source(id),
    scene_id UUID REFERENCES public.scene(id),
    phenomenon_time TIMESTAMPTZ NOT NULL,
    value NUMERIC NOT NULL,
    std_dev NUMERIC,
    sample_count INTEGER,
    valid_fraction NUMERIC,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(property_key, feature_id, source_id, phenomenon_time)
);
```

### Supporting tables (known by reference only)

BE-2 supplied full DDL for `scene` and `observation` only. The following columns are confirmed because the schema above references them, and nothing beyond them is assumed:

- `region.id` — text identifier, referenced by `scene.region_id`.
- `source.id` — text identifier, referenced by `scene.source_id` and `observation.source_id`.
- `observed_property.key` — text identifier, referenced by `observation.property_key`.
- `feature_of_interest.id` (uuid), `feature_of_interest.region_id`, `feature_of_interest.kind` — used to resolve the whole-area feature.

## 2. Confirmed seeded identifiers

| Identifier | Confirmed value | Used for |
|---|---|---|
| `region_id` | `vembanad` | `scene.region_id`, feature lookup, ingestion request region |
| `source_id` | `sentinel-2-l2a` | `scene.source_id`, `observation.source_id` |
| whole-area feature | exists for `vembanad`; resolved by query (below) | `observation.feature_id` |

### Confirmed active `observed_property` reference data

| `key` | Indicator | `unit` | `formula_ref` | `direction` | `primary_source_id` | `active` |
|---|---|---|---|---:|---|---|
| `ndti` | Turbidity | `index` | `NDTI` | `1` | `sentinel-2-l2a` | `true` |
| `ndci` | Chlorophyll | `index` | `NDCI` | `1` | `sentinel-2-l2a` | `true` |
| `ndwi` | Water_Extent | `index` | `NDWI` | `1` | `sentinel-2-l2a` | `true` |

```sql
SELECT id
FROM feature_of_interest
WHERE region_id = 'vembanad'
  AND kind = 'whole_area';
```

BE-4 resolves the feature id at ingestion time; it is never hard-coded. If the query returns no row, the run fails with `MissingFeatureOfInterestError` before any write, rather than persisting an orphaned or invented feature id.

## 3. Domain result → confirmed columns

The pipeline produces `DomainObservation` values (one per Phase 1 indicator per usable aggregation interval). They map to the confirmed columns as follows.

| Domain field | `observation` column | Notes |
|---|---|---|
| `indicator` | `property_key` | `ndti` (Turbidity), `ndci` (Chlorophyll), or `ndwi` (Water_Extent) |
| resolved whole-area feature | `feature_id` | Query result for `vembanad` |
| `sourceKey` | `source_id` | `sentinel-2-l2a` |
| scene for the observation's satellite day | `scene_id` | Resolved/created via `scene` (§4) |
| `observedFrom` | `phenomenon_time` | Provider UTC interval start; stable across runs so idempotency holds |
| `value` | `value` | Spectral index value; `NOT NULL` |
| `quality.stdDev` | `std_dev` | Only when the provider returns a standard deviation |
| `quality.usableSampleCount` | `sample_count` | Minimum valid sample count across the indicator bands plus water mask |
| `unit` (`"index"`) | — | Migration 1 has no unit column; the unit stays in the domain result and logs |
| `quality.waterFraction` | — | Retained in the domain result; no confirmed column |
| `quality.state` (`"usable"`) | — | Only usable data reaches persistence |

`valid_fraction` is written as `NULL`. Migration 1 provides no confirmed total-pixel denominator, so a fraction would have to be invented; it is left unset rather than derived from water fraction.

`cloud_coverage` is left `NULL`. The provider statistics response does not expose a validated scene cloud percentage for this request, and the prototype `1 - waterFraction` value was explicitly rejected by the BE-4 audit as not being cloud coverage. `ingested_at` uses its column default.

## 4. Scene derivation

- `scene_date` = UTC calendar date of `observation.observedFrom`. The provider returns UTC instants and BE-4 uses a daily aggregation interval, so this is the satellite day.
- All Phase 1 observations from the same aggregation interval share one scene row.
- `region_id` / `source_id` come from the ingestion request (confirmed seeded values).

## 5. Idempotency (database-enforced)

The confirmed unique constraints are the only idempotency mechanism. No application-side "check then insert" sequence and no competing key exist.

| Table | Confirmed unique key | Write strategy |
|---|---|---|
| `scene` | `(region_id, source_id, scene_date)` | Upsert with the confirmed conflict target (merge), returning the row id |
| `observation` | `(property_key, feature_id, source_id, phenomenon_time)` | Upsert with the confirmed conflict target and duplicate resolution set to ignore, so existing observations are skipped, not rewritten |

Repeat-run behavior:

- a repeated ingestion of the same satellite day resolves to the same `scene.id`;
- an observation that already exists under the confirmed observation key is not inserted again and is reported as `duplicatesSkipped`;
- `created_at` and the original measurement are never overwritten by a repeat run.

## 6. No-data and unusable imagery

Migration 1 has no explicit no-data or run-status structure, and `observation.value` is `NOT NULL`. Therefore:

- clouds, unusable pixels, missing statistics, malformed responses, and invalid numeric results are classified in the domain layer (`no_data` with a reason such as `cloud_cover`, `no_usable_pixels`, `no_observations`, `invalid_statistics`);
- **no** observation row is written for a scene without a valid measurement — no zero, no NULL, no synthetic, no stale, and no fabricated value;
- no scene row is written either when the scene has no usable data;
- the terminal result is preserved in the pipeline result and structured logs so it can be attached to the approved ingestion run/status design later.

Ingestion-run tracking stays unimplemented (`Phase 8` blocked). BE-4 deliberately does not create a run table, enum, status column, or gap-reason field, and does not read or modify `baseline_cache`.

## 7. Unresolved item requiring BE-2 confirmation

1. **No-data / run-status representation.** BE-2 must confirm how migration 2 represents ingestion runs, no-data outcomes, and gap reasons. Until then BE-4 preserves the outcome without persisting a run row.

## 8. Out of scope for BE-4

- BE-5 baselines, deviation scoring, thresholds, and alerts.
- DO-3 scheduling and deployment.
- `baseline_cache` (not read, not modified).
- Zone-level observations; the whole-area feature is the only spatial target in scope.
- Water level (optional, separate from water extent/NDWI, never derived from NDWI).
