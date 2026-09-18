# BE-6 Input Handoff — BE-4 / BE-5 Acceptance Review

**Reviewed:** 2026-09-18
**Scope:** data contracts available to BE-6 before implementation. This is a
current-state handoff, not a replacement for historical Sprint Task Backlog
wording.

The official backlog retains its original “water level” wording as historical
source context. For the implemented Phase-1 contract, that item is resolved as
NDWI-derived `water_extent`; this document and current working records use the
confirmed name.

## Accepted upstream evidence

| Contract | Status | Evidence |
|---|---|---|
| BE-4 Vembanad ingestion | Accepted in dev/test | Real Copernicus Statistics API responses produced and persisted NDTI (`ndti`), NDCI (`ndci`), and NDWI water extent (`ndwi`) observations for `vembanad` from `sentinel-2-l2a`; the whole-area feature was resolved dynamically. |
| BE-4 duplicate acceptance | Accepted in dev/test | A real rerun skipped existing scene/observation identities; it created no additional observations. |
| BE-4 no-data safety | Accepted at the observation contract | Cloudy/no-data intervals returned no usable data and created no invented observation, `valid_fraction`, or measurement. |
| BE-5 baseline acceptance | Accepted in dev/test | A January 2026 evaluation used six pooled January observations per active indicator from 2023–2025, represented all three years, selected `seasonal_monthly`, and calculated the baseline and deviation. |
| BE-5 exactly-one-alert acceptance | Accepted in dev/test | The January chlorophyll evaluation persisted one Moderate alert; a rerun created none. The `(observation_id, rule_id)` database constraint was also exercised directly. |
| Phase-2 indicators | Disabled | Coliform, dissolved oxygen, and salinity remain outside the active BE-5 evaluation and alert path. |

`water_extent` / NDWI is the Phase-1 water indicator. It is not water level;
water-level measurements would require a separately approved hydrometric source.

## BE-6-ready contracts

BE-6 can begin against the following server-side data boundaries:

- `observation` records scoped by active property/indicator, feature/zone,
  source, and `phenomenon_time`, with `ndti`, `ndci`, and `ndwi` as the active
  Phase-1 property keys.
- `alert_rule` and `alert`, including database-enforced unique alert identity
  on `(observation_id, rule_id)`.
- BE-5 output semantics: `seasonal_monthly` primary baseline, a standard
  baseline eligible for normal alerting, and `rolling_fallback` marked
  `baseline_quality = fallback` with environmental alerting suppressed.
- Explicit unavailable/no-alert outcomes for missing observation, insufficient
  history, and no usable upstream observation.

BE-6 must read through its server-side API. It must not expose a service-role
credential or query alert/observation tables directly from the browser.

## Genuine BE-6 input gaps

1. **Durable unavailable-state history is not yet defined.** BE-4 correctly
   avoids fabricated observations for `no_usable_data`, but Migration 1 has no
   ingestion-run/status record. BE-6 cannot show a durable, queryable
   unavailable/no-data timeline until the BE-6 unavailable-state design is
   agreed with the BE-2 Migration 2 ingestion-run/status contract.
2. **Calendar-month coverage is incomplete.** January has real seasonal
   acceptance; other months have not yet been backfilled and accepted. BE-6
   should surface history/baseline availability rather than imply year-round
   seasonal coverage.

Neither gap prevents BE-6 implementation of the current observation and alert
read contracts. They constrain unavailable-state presentation and year-round
coverage claims.
