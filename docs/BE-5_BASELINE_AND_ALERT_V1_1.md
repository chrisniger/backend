# BE-5 — Baseline and Alert Specification (V1.1 Addendum)

**Project:** Blue Sentinel / Maritime Intelligence Platform
**Pilot:** Vembanad Lake Phase 1
**Workstream:** BE-5 — Baseline & Alert Logic
**Status:** V1.1 **IMPLEMENTED** — seasonal monthly baseline is primary; seasonal aggregation rule **confirmed and shipped**
**Supersedes (method section only):** `docs/BE-5_BASELINE_AND_ALERT_V1.md` §4
**Source:** `docs/BE-5_Baseline_and_Alert_Logic_V1.1_Addendum-2.docx` (Seasonal Baseline Design) + team confirmations
**Architecture:** Supabase Edge Functions + Supabase Postgres/PostGIS

---

## 1. What changed in V1.1

The original V1 specification built every indicator's baseline from a rolling
90-day window. That method blends pre-monsoon and monsoon data exactly as
conditions shift, which can soften a real pollution spike or fire a false alert
once conditions return to normal.

V1.1 changes the **method**, not the alert or persistence model:

| Property | V1 | V1.1 |
|---|---|---|
| Primary method | rolling 90-day window | **seasonal monthly** (same calendar month over the previous 3 years) |
| Rolling 90-day method | primary | **retained as the fallback only** |
| Fallback trigger | n/a | a feature/zone with **no seasonal history yet** |
| Fallback labelling | n/a | `baseline_method = rolling_fallback`, `baseline_quality = fallback` |
| Alerting on a fallback reading | n/a | **disabled** — a provisional deviation score is reported, but no alert is raised |
| Baseline recalculation | every evaluation | when a calendar month closes or new backfill arrives (scheduling is DO-3) |

Nothing was deleted. The rolling implementation, its deviation path, the rule
engine, duplicate protection and the persistence contract are unchanged; only
the method-selection layer above them is new.

### Confirmed decisions

| Question | Decision |
|---|---|
| Seasonal aggregation rule | **All valid same-month scene observations** across the historical span |
| Seasonal window | Previous 3 same-calendar-month periods; the evaluation year's own month is excluded (Sept 2026 → Sept 2023 + 2024 + 2025) |
| Seasonal span | **3 years** |
| Minimum seasonal history | **Still unconfirmed** — explicit configuration, see §3.3 |
| Fallback alerting | Rolling fallback may produce a provisional deviation result, but **must not generate environmental alerts** |
| Terminology | `baseline_method` + `baseline_quality`; "reduced confidence" removed from the V1.1 contract |
| Recalculation | On month close or backfill affecting that month; never per observation. Scheduling is DO-3 |

---

## 2. Baseline method policy

```text
primary method   : seasonal_monthly                                        (baseline_quality = standard, alerts ON)
fallback method  : rolling_window  -> reported as rolling_fallback         (baseline_quality = fallback, alerts OFF)
```

The policy is resolved from configuration and applied per
`property_key + feature_id`:

- the **primary** method runs first;
- the **fallback** runs only when the primary method reports
  `no_seasonal_history` — i.e. no eligible same-calendar-month history exists;
- a thin, malformed, invalid, zero-variance or unresolved primary **never** falls
  back. Falling back there would silently evaluate the pilot with a method nobody
  selected, so the primary's own reason is surfaced instead
  (`insufficient_seasonal_history`, `configuration_incomplete`, `invalid_numeric_value`, …);
- a baseline produced by the fallback is returned with
  `quality: fallback`; `baselineAlertsEnabled()` maps that to **no alerting**, and
  `evaluateRules` reports every enabled rule as skipped with
  `fallback_alerts_disabled`. The deviation score is still computed and reported,
  so the reading is provisional rather than invisible.

For Vembanad the fallback should not appear at all once backfill is complete.

### 2.1 Quality and naming

| Field | Values | Meaning |
|---|---|---|
| `baseline_method` | `seasonal_monthly`, `rolling_fallback` | Method that produced the baseline, named for the role it played |
| `baseline_quality` | `standard`, `fallback` | `standard` = primary result and alerting enabled; `fallback` = provisional, alerting disabled |

`rolling_window` remains a valid *configured* method (and is what the rolling
calculation reports internally), because an operator may configure the rolling
method as the primary method in a non-Vembanad or test setup. In that case it is
reported under its own name at `standard` quality.

`baseline_quality` is a provenance label, **not** a score. It deliberately does
not reuse the retired Confidence Score wording: there is no `confidence_score`,
no `weight`, and no `reducedConfidence` field in the V1.1 contract.

### 2.2 Seasonal scope

- one baseline per indicator per monitoring feature, built from the **same
  calendar month** in previous years;
- contributing years are the previous `seasonal_month_span_years` occurrences of
  the evaluated month (September 2026 with a 3-year span draws on September 2023,
  2024 and 2025). The evaluation year's own month is what is being evaluated, so
  it is excluded from its own baseline — the same principle as V1 §4 excluding
  the current observation;
- V1 §4 exclusions still apply: other indicators, other features, cloudy/unusable
  records, `NULL`, NaN/Infinity, synthetic values and anything rejected by the
  active data-quality rule;
- the current observation is excluded from its own baseline.

---

## 3. The seasonal aggregation rule — confirmed

### 3.1 The rule

```text
September 2026 observation
  -> all valid September 2023 observations
   + all valid September 2024 observations
   + all valid September 2025 observations
  -> seasonal September baseline   (mean + sample standard deviation)
```

**Not** "September 2023 monthly mean, September 2024 monthly mean, September 2025
monthly mean → mean of those three". A calendar month contributes **every valid
same-month scene**, so a year with three usable scenes contributes three
observations and a year with one contributes one.

The rule is implemented once, as `sameMonthObservationsEstimator` in
`seasonal-baseline.ts`. The `SeasonalEstimator` port stays open so a reviewed
change of rule — or a test double — can be supplied without touching the seasonal
scope, deviation, rule or persistence modules. The estimator receives both views
of the eligible set (`samples` flat and chronologically ordered, plus `years`
grouped by calendar year) so a future strategy does not have to re-derive scope.

An estimator that cannot resolve reports as unavailable and **never** triggers
the fallback: `seasonal_aggregation_unresolved` remains in the contract for that
case, but the shipped estimator never emits it.

### 3.2 Minimum seasonal history — the one open decision

The 3-year span says how far back to look, **not** how much valid data must be
found. Three years of cloud cover could leave only three usable September scenes,
and the team has not yet confirmed whether that is enough for a trustworthy
baseline.

This is therefore explicit, overridable configuration:

- `seasonal_minimum_samples` (`BE5_SEASONAL_MINIMUM_SAMPLES`);
- default: the existing project-wide V1 minimum of **6** observations, carried
  over rather than newly invented;
- enforced inside the shipped estimator against the pooled observation count;
- below the minimum, the seasonal method reports
  `insufficient_seasonal_history` — which is **not** a fallback case.

Implication of the carried-over default: with 3 contributing years, the default
requires at least 2 valid same-month scenes per year. Whether the minimum should
be lower, higher, or counted in year-aggregates instead of observations is the
question to put to the team lead; only this value changes.

### 3.3 Recalculation

`seasonalRecalculationTrigger()` decides only *whether* a recomputation is due:

| Trigger | Condition |
|---|---|
| `first_computation` | no usable stored baseline for this indicator/feature/month |
| `month_closed` | the run's `YYYY-MM` period differs from the stored baseline's — a new calendar month began, **or** the same month came round in a new year, which shifts the contributing years |
| `backfill` | history newer than the stored baseline's computation instant arrived |
| `none` | the stored baseline is still current — do **not** recompute |

Repeated runs inside the same month with no new backfill return `none`, so the
seasonal baseline is not recalculated for every incoming observation. Scheduling,
storage of `computed_at`/backfill watermarks and run ownership are **DO-3** scope;
nothing here reads a clock or triggers a run.

---

## 4. Configuration surface (V1.1)

All values stay configuration. Unset keeps the engineering default; a malformed
value fails the request loudly rather than falling back.

| Variable | Default | Meaning |
|---|---|---|
| `BE5_BASELINE_METHOD` | `seasonal_monthly` | primary method |
| `BE5_FALLBACK_BASELINE_METHOD` | `rolling_window` | fallback method, or `none` |
| `BE5_FALLBACK_BASELINE_QUALITY` | `fallback` | quality attributed to a fallback baseline |
| `BE5_SEASONAL_MONTH_SPAN_YEARS` | `3` | previous same-month periods (confirmed: 3) |
| `BE5_SEASONAL_MINIMUM_SAMPLES` | `6` (carried over) | minimum valid same-month observations; the open item |
| `BE5_BASELINE_WINDOW_DAYS` | `90` | rolling fallback window |
| `BE5_MINIMUM_SAMPLES`, `BE5_NORMAL_RANGE_MULTIPLIER`, `BE5_MODERATE_THRESHOLD`, `BE5_HIGH_THRESHOLD`, `BE5_INDICATOR_DIRECTION`, `BE5_INDICATORS_DISABLED`, `BE5_RULES_DISABLED` | V1 values | unchanged from V1 |

Notes:

- A method cannot fall back to itself; an explicit self-fallback is rejected.
- `seasonal_month_span_years` is a **span**; the aggregation rule is code, not
  configuration.
- `seasonal_minimum_samples` must be a whole number of at least 2, the floor the
  sample variance basis can use.

---

## 5. Module map

New, all schema-independent and unit-tested:

| Module | Responsibility |
|---|---|
| `baseline-method.ts` | method policy, self-fallback normalization, fallback selection, `baseline_quality` → alerting, reported method naming |
| `seasonal-baseline.ts` | seasonal calendar scope, the shipped aggregation rule, year grouping, `BaselineValue` assembly, recalculation trigger |
| `baseline-selection.ts` | primary → fallback routing and quality assignment |

Extended:

| Module | Change |
|---|---|
| `domain.ts` | `BaselineQuality`, `ReportedBaselineMethod`, `BaselineProvenance`, seasonal parameters incl. minimum samples, `quality` on `BaselineValue`, `reportedMethod`/`quality`/`alertsEnabled` per indicator, new reasons `insufficient_seasonal_history` and `fallback_alerts_disabled` |
| `config.ts` | method/quality/seasonal configuration, `resolveBaselineMethodPolicy`, `resolveSeasonalParameters`, `resolveBaselineLookbackDays` |
| `baseline.ts` | unchanged rolling algorithm; reports `method: rolling_window`, `quality: standard` |
| `rules.ts` | `alertsEnabled` option; reports `fallback_alerts_disabled` instead of alerting on a provisional baseline |
| `evaluation.ts` | routes through `baseline-selection`, applies the fallback alerting switch, surfaces method/quality per indicator |
| `alert-run.ts` | method-aware observation lookback, reports `baselineMethod` and per-indicator `baselineProvenance` |
| `env-config.ts` | the new variables with validation |
| `index.ts` | unchanged HTTP boundary; inherits the new configuration |

The `alert-run` history query uses the **primary** method's lookback: the rolling
window when rolling is primary, and a deliberate over-fetch of
`(span + 1) × 366` days for the seasonal primary, which the seasonal filter then
narrows to the evaluated calendar month.

---

## 6. Open items

| Open item | Where it lives now |
|---|---|
| **Minimum valid same-month observations for a seasonal baseline** | `BE5_SEASONAL_MINIMUM_SAMPLES` / `seasonal_minimum_samples`, defaulted to the carried-over project minimum of 6. Explicit, overridable, tested; no scientific threshold invented. |
| Confirm the backfill finishes before launch, not during it | Operational. Not implemented here; BE-4 runs the same processing over past scenes. |
| How the fallback and its quality surface for a zone added later | `baselineProvenance` per indicator (`method`, `quality`, `alertsEnabled`) on the run result. Presentation is BE-6 scope. |
| Live validation of the seasonal path | Needs 3 years of Vembanad history seeded in a dev/test project; the live suite currently selects the rolling method explicitly. See `docs/BE-5_LIVE_INTEGRATION_RUNBOOK.md`. |

Resolved since the first V1.1 draft: the aggregation rule, the 3-year span, the
fallback trigger, the exclusion of the evaluation year's own month, fallback
alerting behaviour, and the method/quality naming.

---

## 7. Verification status

| Check | Result |
|---|---|
| `npm run lint` | **PASS** — 0 findings |
| `npm run typecheck` (Node) | **PASS** |
| `npm run typecheck:edge` (Edge/Deno) | **PASS** |
| `npm test` | **PASS** — 271 passed, 13 skipped (57 BE-4 + 214 BE-5) |
| Seasonal aggregation rule | **IMPLEMENTED** — all valid same-month observations across the 3-year span |
| Backfill of 3 years of Vembanad history | **NOT DONE** — required before a pilot launch |
| Live validation | **PENDING** — unseeded reference data + dev/test credentials |

Tests covering the confirmed decisions:

| Behaviour | Suite |
|---|---|
| All valid same-month observations pooled (not one aggregate per year) | `be5-seasonal-baseline.test.ts` |
| Other calendar months excluded; evaluation year excluded; 3-year boundary | `be5-seasonal-baseline.test.ts` |
| Per-feature and per-indicator isolation | `be5-seasonal-baseline.test.ts` |
| Configurable minimum sample behaviour | `be5-seasonal-baseline.test.ts`, `be5-env-config.test.ts` |
| Seasonal baseline allows alert evaluation | `be5-baseline-selection.test.ts`, `be5-alert-run.test.ts` |
| No seasonal history selects the fallback | `be5-baseline-selection.test.ts`, `be5-alert-run.test.ts` |
| Fallback produces a provisional score and **no alert** | `be5-alert-rules.test.ts`, `be5-baseline-selection.test.ts`, `be5-alert-run.test.ts` |
| Thin / malformed / unresolved seasonal calculation does **not** fall back | `be5-baseline-selection.test.ts`, `be5-alert-run.test.ts` |
| Recalculation due on month close or backfill only | `be5-seasonal-baseline.test.ts` |

---

## 8. Definition of done (V1.1)

- [x] Seasonal monthly baseline is the primary Vembanad method.
- [x] The aggregation rule is the confirmed one: all valid same-month observations across the 3-year span.
- [x] Rolling 90-day baseline retained as fallback only, not deleted.
- [x] Fallback applies only when there is no seasonal history for the feature/zone.
- [x] A fallback baseline may produce a provisional deviation result but **no** alert.
- [x] `baseline_method` / `baseline_quality` are the reported method/quality terms; "reduced confidence" is gone from the V1.1 contract.
- [x] Baseline-method, span and minimum-sample configuration are explicit, validated and overridable.
- [x] Calculation, rule and persistence modules remain modular and independent.
- [x] Missing/partial-data behaviour and duplicate protection unchanged.
- [x] Recalculation decision is month-close/backfill based, with scheduling left to DO-3.
- [ ] **Confirm the minimum seasonal sample count** (configurable; defaulted to the carried-over project minimum of 6).
- [ ] 3 years of Vembanad history backfilled before launch.
- [ ] Live validation against a dev/test project.
