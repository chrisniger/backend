# BE-5 — Baseline and Alert Specification (V1)

**Project:** Blue Sentinel / Maritime Intelligence Platform  
**Pilot:** Vembanad Lake Phase 1  
**Workstream:** BE-5 — Baseline & Alert Logic  
**Status:** V1 engineering specification  
**Baseline method superseded by:** `docs/BE-5_BASELINE_AND_ALERT_V1_1.md` — V1.1 makes the **seasonal monthly** baseline the primary Vembanad method (§4 below) and retains the 90-day rolling window as the **fallback** for a feature/zone with no seasonal history yet. Everything else in this document (deviation, rules, duplicate protection, missing-data handling, Phase 2 exclusion) still applies unchanged.  
**Primary input:** Valid observations produced by BE-4  
**Architecture:** Supabase Edge Functions + Supabase Postgres/PostGIS

---

## 1. Purpose

BE-5 defines how Blue Sentinel determines the expected historical condition for each active Phase 1 indicator, measures deviation from that baseline, evaluates alert rules, and prevents duplicate alerts.

BE-5 must:

1. calculate a reproducible baseline from valid historical observations;
2. compare the latest valid observation with that baseline;
3. calculate a `deviation_score`;
4. evaluate configurable alert rules;
5. create no more than one alert for the same observation/rule combination;
6. handle missing, cloudy, invalid, partial, or insufficient data without fabricating values;
7. keep Phase 2 indicators disabled.

BE-5 does not fetch satellite data, define the dashboard API, or schedule ingestion.

---

## 2. Phase 1 Indicator Scope

The active Phase 1 indicators are:

| Indicator | Satellite proxy/index | Status |
|---|---|---|
| Turbidity | NDTI-derived proxy | Active |
| Chlorophyll | NDCI-derived proxy | Active |
| Water Extent | NDWI-derived water extent | Active |

`water_extent` / NDWI is the third Phase 1 satellite indicator.

It must not be relabeled as `water_level`.

Actual water level requires a separate hydrometric/elevation source and is outside the current BE-5 V1 path unless such a source is later approved.

The following remain disabled Phase 2 placeholders:

- Coliform
- Dissolved Oxygen
- Salinity

They must not have active estimation, baseline, or alert logic in Phase 1.

---

## 3. BE-5 Inputs

BE-5 consumes valid observations persisted by BE-4.

Expected logical inputs include:

- `property_key`
- `feature_id`
- `source_id`
- `scene_id`
- `phenomenon_time`
- `value`
- `std_dev` where available
- `sample_count` where available
- `valid_fraction` where available

BE-5 must not create or infer a current measurement where BE-4 produced no usable observation.

---

## 4. V1 Baseline Method

> **V1.1 note.** The rolling 90-day window below is no longer the primary
> Vembanad method; it is the **fallback** for a feature/zone with no seasonal
> history yet, and its baselines are reported as
> `baseline_method = rolling_fallback` / `baseline_quality = fallback` with
> alerting disabled. The primary method is the seasonal monthly baseline
> described in `docs/BE-5_BASELINE_AND_ALERT_V1_1.md`. The scope rule
> (`property_key + feature_id`), the minimum-sample concept, the sample variance
> basis and the exclusion of the current observation from its own baseline all
> still apply to both methods.

A baseline represents the expected historical condition for a specific indicator and feature of interest.

### Baseline scope

Each baseline is calculated independently for:

```text
property_key + feature_id
```

Observations from unrelated indicators or monitoring features must not be combined.

### Historical window

V1 uses the **previous 90 calendar days** relative to the current observation being evaluated.

Example:

```text
Current observation: 15 September
Baseline look-back:   previous 90 calendar days
```

The 90-day window is a configurable engineering default. It does not mean 90 observations.

### Minimum history

At least **6 valid historical observations** must exist within the 90-day window.

If fewer than 6 valid observations are available:

```text
baseline_status = insufficient_history
deviation_score = unavailable
alert = none
```

### Baseline statistic

V1 uses:

- rolling arithmetic mean as the baseline value;
- sample standard deviation as the variability measure.

For valid historical values `x1 ... xn`:

```text
baseline_mean = arithmetic mean of valid historical observations
baseline_std_dev = sample standard deviation of valid historical observations
```

### Recalculation

The baseline is recalculated whenever a new valid current observation is evaluated.

The current observation itself must not be included in the historical baseline used to evaluate that observation.

### Eligible observations

Include only valid historical observations.

Exclude:

- missing observations;
- cloudy/unusable observations where BE-4 produced no valid measurement;
- `NULL` values;
- NaN or Infinity;
- synthetic or fallback values;
- observations rejected by the active data-quality rule.

---

## 5. Normal Range

For V1, the reference normal range is:

```text
baseline_mean ± (2 × baseline_std_dev)
```

This range is primarily an explanatory/reference range.

The actual alert decision is based on the directional `deviation_score` and configured thresholds.

### Manual-check requirement

The baseline implementation must be testable against a fixed historical dataset for which the mean, sample standard deviation, and expected range can be calculated manually.

This satisfies the BE-5 acceptance requirement that the calculated normal range matches a manual check.

---

## 6. Deviation Score

The project term is:

```text
deviation_score
```

Do not use `confidence_score`.

### Base z-score

V1 uses a z-score-style deviation:

```text
z = (current_value - baseline_mean) / baseline_std_dev
```

### Directional deviation

The alert engine must normalize indicator direction so that:

> a higher `deviation_score` consistently means movement in the adverse direction.

V1 therefore uses:

```text
deviation_score = direction × z
```

where `direction` is configuration associated with the indicator.

For the current pilot interpretation:

- Turbidity / NDTI: upward movement is adverse.
- Chlorophyll / NDCI: upward movement is adverse.
- Water Extent / NDWI: adverse direction is evaluated as configured for the V1 flood/storm-risk use case.

The direction must remain configurable rather than being embedded in the calculation code.

### Zero variance

If:

```text
baseline_std_dev = 0
```

then:

```text
status = zero_variance
deviation_score = unavailable
alert = none
```

The system must never divide by zero or emit Infinity/NaN.

---

## 7. V1 Alert Thresholds

V1 uses the following configurable engineering defaults:

| Deviation score | Outcome |
|---|---|
| `< 2.0` | No alert |
| `>= 2.0 and < 3.0` | Moderate |
| `>= 3.0` | High |

These are **pilot engineering thresholds**, not scientifically calibrated environmental limits.

They must remain configurable so they can be changed without rewriting the baseline or alert engine.

The current live schema already exposes fields named:

- `alert_z_moderate`
- `alert_z_high`

The V1 defaults align with 2.0 and 3.0 respectively, but BE-5 logic must consume configuration rather than hard-code values throughout the codebase.

---

## 8. Alert Rule Contract

A V1 alert rule should logically contain:

```text
indicator
operator
threshold
severity
enabled
```

A rule may be evaluated only when:

1. the indicator is enabled for Phase 1;
2. a valid current observation exists;
3. a valid baseline exists;
4. a deviation score can be calculated;
5. the rule is enabled.

If any required input is unavailable, BE-5 must return a non-alert outcome with an explicit reason.

---

## 9. Duplicate Alert Prevention

BE-5 must create exactly one alert for a triggering observation/rule combination.

Logical V1 identity:

```text
observation_id + rule_id
```

Expected behavior:

```text
Observation A + Rule X
        ↓
First evaluation
        ↓
Alert created

Observation A + Rule X
        ↓
Re-evaluation
        ↓
No second alert
```

Until normalized alert persistence exists in the live database, this behavior remains behind an alert-persistence interface/port and must be verified with deterministic tests.

When persistent alert storage is introduced, the same identity should be enforced with a database uniqueness constraint or equivalent database-backed idempotency mechanism.

---

## 10. Missing and Partial Data

Missing satellite data is a data-availability condition, not a normal reading and not automatically an environmental alert.

BE-5 must:

- never replace a missing indicator with zero;
- never reuse stale data as if it were current;
- never fabricate an observation;
- never generate an environmental alert solely because data is missing.

If a current observation is unavailable:

```text
current_value = unavailable
deviation_score = unavailable
alert = none
```

### Independent indicator evaluation

BE-5 V1 evaluates each active indicator independently.

A combined weighted score is **not required for BE-5 V1 acceptance**.

Therefore, if one active indicator is unavailable, the other valid indicators may still be evaluated independently.

This removes combined-score weighting from the core BE-5 V1 path.

---

## 11. Phase 2 Indicators

Phase 2 indicators must remain disabled configuration placeholders:

```text
coliform:
  enabled: false
  phase: 2

dissolved_oxygen:
  enabled: false
  phase: 2

salinity:
  enabled: false
  phase: 2
```

No active baseline or alert logic may run for them in Phase 1.

Tests must prove that supplying such an indicator to the evaluator cannot create a Phase 1 alert.

---

## 12. Live Supabase Findings

The live Supabase project was inspected directly.

### Existing baseline-related storage

The only currently deployed baseline-related table is:

```text
public.baseline_cache
```

It is a legacy/prototype structure with the following fields:

- `id` UUID
- `region` TEXT
- `baselines` JSONB
- `std_devs` JSONB
- `sample_count` INTEGER
- `source` TEXT
- `historical_from` DATE
- `historical_to` DATE
- `computed_at` TIMESTAMPTZ
- `created_at` TIMESTAMPTZ

The table has:

- primary key on `id`;
- unique constraint on `region`;
- authenticated/anonymous read policy;
- service-role management policy.

The table currently contains **no rows**.

### What is not currently deployed

The live schema currently contains no:

- normalized baseline table;
- alert table;
- alert-rule table;
- alert-related enum;
- baseline/alert database function;
- baseline/alert trigger;
- alert uniqueness constraint.

The Phase 1 `observed_property` reference rows are confirmed: `ndti` / Turbidity,
`ndci` / Chlorophyll, and `ndwi` / Water_Extent. Each uses unit `index`, its
matching formula reference, direction `1`, primary source `sentinel-2-l2a`, and
is active.

### V1 persistence position

`baseline_cache` is legacy prototype evidence only.

New BE-5 calculation and alert logic must **not depend on `baseline_cache` as the new persistence model**.

The V1 baseline calculator, deviation calculator, rule evaluator, and alert persistence contract should remain modular and schema-independent.

A normalized persistence adapter can be connected when the storage structure is introduced without changing the calculation/rule engine.

---

## 13. Configuration

V1 defaults must be represented as configuration rather than scattered hard-coded values.

Minimum configuration:

```text
baseline_window_days = 90
minimum_samples = 6
baseline_statistic = mean
variance_basis = sample
moderate_threshold = 2.0
high_threshold = 3.0
indicator_direction
indicator_enabled
rule_enabled
```

Changing configuration must not require rewriting the baseline or rule-evaluation algorithms.

---

## 14. Acceptance Test Plan

### AC1 — Normal range matches a manual check

Use a deterministic fixture containing at least six valid historical observations.

Test:

1. manually calculate the mean;
2. manually calculate the sample standard deviation;
3. manually calculate the reference range;
4. run the BE-5 baseline calculator;
5. assert identical results.

### AC2 — Out-of-range reading creates exactly one alert

For each active indicator:

- NDTI / turbidity
- NDCI / chlorophyll
- NDWI / water extent

Test:

1. prepare sufficient valid history;
2. provide a current observation whose `deviation_score` breaches a configured threshold;
3. evaluate BE-5;
4. assert one alert candidate/result;
5. evaluate the same observation/rule again;
6. assert no duplicate alert is produced.

### AC3 — Phase 2 indicators remain inactive

For:

- coliform
- dissolved oxygen
- salinity

Assert:

1. the indicator is disabled;
2. no baseline-dependent alert rule becomes active;
3. no alert is generated even if an observation is supplied to the test harness.

---

## 15. Additional Tests

The V1 suite should cover:

- exactly 6 valid observations;
- fewer than 6 valid observations;
- observations outside the 90-day window;
- cloudy/no-data historical records excluded;
- invalid numeric values excluded;
- manual mean check;
- manual sample-standard-deviation check;
- zero variance;
- moderate threshold boundary;
- high threshold boundary;
- disabled rule;
- disabled indicator;
- repeated evaluation;
- per-indicator isolation;
- per-feature isolation;
- missing current observation;
- persistence-adapter failure;
- unsupported indicator.

---

## 16. Implementation Sequence

Current implementation path:

```text
BE-5.1  Baseline & alert specification
BE-5.2  Confirm current live database state
BE-5.3  Implement baseline calculator
BE-5.4  Implement deviation-score calculator
BE-5.5  Implement configurable alert-rule evaluator
BE-5.6  Connect persistent alert storage when normalized storage exists
BE-5.7  Implement missing/partial-data behavior
BE-5.8  Add disabled Phase 2 indicator configuration
BE-5.9  Complete automated tests
BE-5.10 Run acceptance verification
```

Schema-independent BE-5 calculation/rule modules should not be rewritten simply because the future persistence structure changes.

---

## 17. Definition of Done

BE-5 V1 is complete when. Checked items are verified at unit/module level unless
noted; the rolling method items remain implemented as the V1.1 fallback:

- [x] Active indicators are NDTI/turbidity, NDCI/chlorophyll and NDWI/water extent.
- [x] The retained rolling baseline uses valid observations from the previous 90 calendar days relative to the target observation.
- [x] At least six valid rolling observations are required.
- [x] The retained rolling baseline uses arithmetic mean and sample standard deviation.
- [x] Normal-range result matches a manual calculation.
- [x] Cloudy/no-data/synthetic/invalid values are excluded through the BE-4 input contract, numeric validation and injectable quality eligibility rule.
- [x] Deviation score follows the configured directional z-score calculation.
- [x] Zero variance returns an explicit unavailable state.
- [x] Moderate and High thresholds are configurable with V1 defaults of 2.0 and 3.0.
- [x] An alert-triggering observation produces exactly one alert/result for a rule.
- [x] Reprocessing the same observation/rule is deduplicated by the adapter contract and proposed unique constraint.
- [x] Missing current observations generate no environmental alert.
- [x] Coliform logic is disabled.
- [x] Dissolved oxygen logic is disabled.
- [x] Salinity logic is disabled.
- [x] Automated non-live tests pass.
- [ ] Persistent alert storage is applied and duplicate protection is verified against a live dev/test database.
- [x] Engineering handoff is updated with module-level acceptance evidence and the remaining live gap.

---

## 18. Current Working Position

The BE-5 V1 behavior is now defined.

The calculation and rule-evaluation layer can proceed independently of the final persistence shape.

The following are the retained V1 engineering defaults for the rolling method,
which V1.1 now uses only as the no-seasonal-history fallback. The V1.1 primary
method and its three-year seasonal defaults are documented in
`docs/BE-5_BASELINE_AND_ALERT_V1_1.md`. All values must remain configurable:

```text
90-day historical window
minimum 6 valid observations
rolling mean
sample standard deviation
Moderate threshold = 2.0
High threshold = 3.0
```

Combined indicator weighting is not required for BE-5 V1.

The live Supabase database currently contains only the empty legacy `baseline_cache` for baseline-related storage and no normalized alert persistence.

Therefore the correct architecture is:

```text
BE-4 observations
        ↓
Baseline calculator
        ↓
Deviation calculator
        ↓
Rule evaluator
        ↓
Alert candidate/result
        ↓
Alert persistence port
        ↓
Normalized persistent storage when introduced
```

Do not introduce new scientific conversions, literature fallback baselines, or active Phase 2 indicator logic as part of BE-5 V1.
