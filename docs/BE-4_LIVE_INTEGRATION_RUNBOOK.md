# BE-4 Live Integration Runbook

**Project:** Blue Sentinel / Maritime Intelligence Platform
**Workstream:** BE-4 — Automatic Satellite Data Pipeline
**Repository:** `blue-sentinel-workspace/backend`
**Prepared:** 2026-09-15
**Updated:** 2026-09-18 (bounded Vembanad dev/test acceptance)
**Status:** The reusable Edge-Function procedure below remains available, but
the bounded local-backend real-Copernicus acceptance has completed in
`blue-sentinel-dev_TEST`. It validated OAuth, Statistics API retrieval,
dynamic whole-area resolution, persistence of `ndti` / `ndci` / `ndwi`, rerun
idempotency, and no-fabrication behavior. It did not deploy an Edge Function.

> **Guardrails — read first**
> - Target a **development/test** Supabase project. Do not run this against production.
> - This runbook **verifies** reference data. It does **not** seed it. BE-4 must never insert or fabricate `region`, `source`, `feature_of_interest`, or `observed_property` rows.
> - All database queries in this runbook are **read-only** (`SELECT` / `count`). The only writes are the ones the ingestion Edge Function performs itself, to `scene` and `observation`.
> - Never commit credentials. Never log secrets. Use the function secret store.
> - No `git push`, no migration, no schema change, no `baseline_cache` access, no Migration 2, no BE-5, no DO-3.

---

## 1. Preconditions (all required before step 1)

| # | Precondition | Owner | Verified? |
|---|---|---|---|
| P1 | Development/test Supabase project exists and is reachable. | DB owner | ☐ |
| P2 | BE-2 Migration 1 (`scene`, `observation`, and supporting tables) applied to that project. | BE-2 / DB owner | ☐ |
| P3 | Confirmed reference rows exist in the target project (§2): `vembanad`, `sentinel-2-l2a`, its whole-area feature, and `ndti`/`ndci`/`ndwi`. | DB owner | ☐ |
| P4 | Function configuration uses the confirmed property keys (§3). | BE-4 operator | ☐ |
| P5 | Server-side Copernicus + Supabase credentials available (§4). | CTO / DB owner | ☐ |
| P6 | Supabase CLI installed and authenticated against the **dev/test** project. | BE-4 operator | ☐ |
| P7 | Backend suite green locally: `npm run check` (lint + both typechecks + 57 tests). | BE-4 operator | ☑ (verified 2026-09-15, pre-run) |

Record the project ref used for the run here: `____________________` (never a production ref).

**Recorded bounded acceptance:** `wgbdrverontxeqnaspcn`
(`blue-sentinel-dev_TEST`, personal non-production project). Credentials and
tokens were not recorded in this document.

---

## 2. Verify required seed/reference records

Run each query read-only and record the result. **Expect exactly one row** for ids and the whole-area feature, and **one row per Phase 1 indicator** for `observed_property`.

```sql
-- 2.1 region
SELECT id FROM public.region WHERE id = 'vembanad';

-- 2.2 source
SELECT id FROM public.source WHERE id = 'sentinel-2-l2a';

-- 2.3 whole-area feature of interest (BE-4 resolves this at ingestion time; it is never hard-coded)
SELECT id, region_id, kind
FROM public.feature_of_interest
WHERE region_id = 'vembanad' AND kind = 'whole_area';

-- 2.4 confirmed observed_property rows for the three Phase 1 indicators
SELECT key, name, unit, formula_ref, direction, primary_source_id, active
FROM public.observed_property
WHERE key IN ('ndti', 'ndci', 'ndwi')
ORDER BY key;
```

Pass conditions:

- [ ] `vembanad` exists in `region`.
- [ ] `sentinel-2-l2a` exists in `source`.
- [ ] Exactly one `whole_area` row for `vembanad`; copy its `id`: `____________________`.
- [ ] `observed_property` contains `ndti` / Turbidity, `ndci` / Chlorophyll, and `ndwi` / Water_Extent; each is `unit = index`, its matching formula reference, `direction = 1`, `primary_source_id = sentinel-2-l2a`, and active.

If any row is missing: **stop.** Report the gap to the DB owner. Do not seed it, and do not continue.

### Baseline row counts (capture before ingesting — needed for step 9)

```sql
SELECT
  (SELECT count(*) FROM public.scene)       AS scene_rows,
  (SELECT count(*) FROM public.observation) AS observation_rows;
```

Record: `scene_rows = ______`, `observation_rows = ______`.

---

## 3. Verify the exact `observed_property.key` values

1. Confirm the target database returns the approved strings from §2.4: `ndti`, `ndci`, and `ndwi`.
2. Confirm the function environment is aligned as:
   - `BE4_OBSERVED_PROPERTY_KEY_NDTI=ndti`
   - `BE4_OBSERVED_PROPERTY_KEY_NDCI=ndci`
   - `BE4_OBSERVED_PROPERTY_KEY_NDWI=ndwi`
3. Set/confirm them as Edge Function secrets (server-side only):

```bash
supabase secrets set \
  BE4_OBSERVED_PROPERTY_KEY_NDTI="ndti" \
  BE4_OBSERVED_PROPERTY_KEY_NDCI="ndci" \
  BE4_OBSERVED_PROPERTY_KEY_NDWI="ndwi" \
  --project-ref "$DEV_PROJECT_REF"
```

Pass conditions:

- [ ] All three env vars hold the exact confirmed keys (no placeholders, no blanks).

> Do **not** leave a blank key and expect an observation. Do **not** substitute a guessed key to "make it work."

---

## 4. Configure server-side development/test credentials

Export locally (shell only — never write these into a committed file):

```bash
export DEV_PROJECT_REF="<dev/test-project-ref>"
```

Set the function secrets (server-side secret store, not `.env` committed to Git):

```bash
supabase secrets set \
  COPERNICUS_CLIENT_ID="<dev-client-id>" \
  COPERNICUS_CLIENT_SECRET="<dev-client-secret>" \
  SUPABASE_URL="https://${DEV_PROJECT_REF}.supabase.co" \
  SUPABASE_SERVICE_ROLE_KEY="<dev-service-role-key>" \
  --project-ref "$DEV_PROJECT_REF"
```

Pass conditions:

- [ ] `COPERNICUS_CLIENT_ID` / `COPERNICUS_CLIENT_SECRET` set (a missing pair returns `errorCode: "configuration"`, HTTP 500).
- [ ] `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` set (otherwise persistence is fail-closed via `UnconfiguredPersistenceAdapter` and the run fails with category `persistence`).
- [ ] The service-role key is used **server-side only** and never reaches the browser.
- [ ] Confirm no secret value is echoed back into any committed file:

```bash
git -C . status --short   # must show no .env / secret file staged
git -C . check-ignore -v .env   # .env must be ignored
```

---

## 5. Deploy/run the ingestion Edge Function

Deploy the function to the **dev/test** project:

```bash
supabase functions deploy copernicus-data --project-ref "$DEV_PROJECT_REF"
```

(Optional local serve instead of deploy, for a local smoke run:)

```bash
supabase functions serve copernicus-data --env-file ./supabase/.env.local
```

> `.env.local` / `supabase/.env.local` is a **local, untracked** file for `functions serve` only. Confirm it is ignored before use:
> `git check-ignore -v supabase/.env.local`

Pass conditions:

- [ ] Function deployed (or served locally) without build errors.
- [ ] Confirmed the deployment target is the dev/test project ref, not production.

---

## 6. Ingest one real Sentinel-2 result

Invoke the function once. Defaults are `regionKey = vembanad`, `sourceKey = sentinel-2-l2a`, `fromDate = now − 30 days`, `toDate = now`, `aggregationInterval = P1D`, `maxCloudCoverage = 30`. Narrow the window to a recent, low-cloud period for the first run.

```bash
curl -sS -X POST "https://${DEV_PROJECT_REF}.supabase.co/functions/v1/copernicus-data" \
  -H "Authorization: Bearer ${DEV_SUPABASE_ANON_OR_SERVICE_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
        "fromDate": "<YYYY-MM-DD>",
        "toDate":   "<YYYY-MM-DD>",
        "maxCloudCoverage": 30
      }' | tee /tmp/be4-run-01.json
```

Expected response shape (JSON body of the pipeline result):

- `status`: `success` | `partial` | `no_data` | `failed`
- `request`: the parsed request actually used
- `observations`: the domain observations produced (empty for `no_data` / `failed`)
- `recordsProcessed`: number of observations produced
- `unresolvedIndicators`: indicators skipped because no `observed_property.key` is configured
- on failure: `failure.category` (`configuration` | `authentication` | `provider` | `timeout` | `invalid_response` | `processing` | `persistence` | `validation` | `unknown`) and `errorCode`

> `recordsCreated` and `duplicatesSkipped` are **not** in the HTTP body; read them from the function logs (step 12).

Pass conditions:

- [ ] HTTP 200 with `status` in {`success`, `partial`, `no_data`} (a `failed` status is a stop-and-diagnose condition, not a pass).
- [ ] For a first run over a clear window, `status = success`.
- [ ] `unresolvedIndicators` is empty.

---

## 7. Inspect the resulting `scene` row

```sql
SELECT id, region_id, source_id, scene_date, cloud_coverage, ingested_at
FROM public.scene
WHERE region_id = 'vembanad' AND source_id = 'sentinel-2-l2a'
ORDER BY scene_date DESC;
```

Pass conditions:

- [ ] Exactly one new scene for the ingested satellite day.
- [ ] `region_id = 'vembanad'`, `source_id = 'sentinel-2-l2a'`.
- [ ] `scene_date` equals the UTC calendar date of the observation's `observedFrom`.
- [ ] `cloud_coverage` is `NULL` (no validated scene cloud value exists for this request — expected, not a defect).
- [ ] Record `scene.id`: `____________________` (must match the observations' `scene_id`).

---

## 8. Inspect the resulting `observation` rows

```sql
SELECT id, property_key, feature_id, source_id, scene_id,
       phenomenon_time, value, std_dev, sample_count,
       valid_fraction, cloud_coverage, created_at
FROM public.observation
WHERE source_id = 'sentinel-2-l2a'
ORDER BY phenomenon_time DESC, property_key;
```

Pass conditions:

- [ ] One row per Phase 1 indicator.
- [ ] `property_key` exactly equals the confirmed `observed_property.key` — no guessed or default value.
- [ ] `feature_id` equals the whole-area feature id captured in §2.3.
- [ ] `scene_id` equals the `scene.id` from §7.
- [ ] `phenomenon_time` equals the provider interval start (UTC) — stable across runs.
- [ ] `value` is a real finite spectral-index value — never `0` used as a placeholder, never synthetic, never stale.
- [ ] `valid_fraction` is `NULL` and `cloud_coverage` is `NULL` (expected per the data contract).
- [ ] `std_dev` present only if the provider returned a standard deviation; `sample_count` is the minimum valid sample count.

Record observed rows: `____________________`.

---

## 9. Rerun the identical ingestion

Re-invoke the function with **byte-identical** parameters to step 6:

```bash
curl -sS -X POST "https://${DEV_PROJECT_REF}.supabase.co/functions/v1/copernicus-data" \
  -H "Authorization: Bearer ${DEV_SUPABASE_ANON_OR_SERVICE_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
        "fromDate": "<YYYY-MM-DD>",
        "toDate":   "<YYYY-MM-DD>",
        "maxCloudCoverage": 30
      }' | tee /tmp/be4-run-02.json
```

Expected: `status = partial` is acceptable here because duplicates are reported as `duplicatesSkipped` (see the logs). The pipeline result does not expose `duplicatesSkipped` in the body.

---

## 10. Verify `scene` and `observation` row counts did not increase incorrectly

```sql
SELECT
  (SELECT count(*) FROM public.scene)       AS scene_rows,
  (SELECT count(*) FROM public.observation) AS observation_rows;
```

Compare against the baseline captured in §2 and the first-run records from §7–§8.

Pass conditions:

- [ ] `scene_rows` is **unchanged** from after run 1 (the same satellite day upserts to the same `scene.id`).
- [ ] `observation_rows` is **unchanged** from after run 1 (duplicate observations are skipped, not inserted).
- [ ] The function log for run 2 shows `duplicatesSkipped` equal to the number of observations produced in run 1, and `recordsCreated = 0`.
- [ ] `created_at` on existing `observation` rows is **unchanged** (no overwrite).
- [ ] `scene.id` is unchanged; `ingested_at` behavior matches the confirmed upsert (not a fabricated new row).

Record run-2 counts: `scene_rows = ______`, `observation_rows = ______`.

---

## 11. Test cloudy / no-usable-data behavior

Drive the pipeline to an unusable outcome. Two options (use at least one):

```bash
# Option A — force the cloud threshold to reject everything
-d '{ "fromDate": "<YYYY-MM-DD>", "toDate": "<YYYY-MM-DD>", "maxCloudCoverage": 0 }'

# Option B — target a known cloudy window for the region
-d '{ "fromDate": "<cloudy-YYYY-MM-DD>", "toDate": "<cloudy-YYYY-MM-DD>", "maxCloudCoverage": 5 }'
```

Expected response: `status = "no_data"` with `noDataReason` of `cloud_cover` or `no_usable_pixels` (`no_observations` / `invalid_statistics` are also valid where applicable).

Pass conditions:

- [ ] Response `status = "no_data"` with a reason; not a crash, not a fabricated success.
- [ ] No `scene` row and no `observation` row was created for the unusable scene:

```sql
SELECT
  (SELECT count(*) FROM public.scene)       AS scene_rows,
  (SELECT count(*) FROM public.observation) AS observation_rows;
-- must equal the §10 counts
```

- [ ] Function log shows the no-data outcome with its reason.

---

## 12. Verify no fabricated observation is created

```sql
-- 12.1 No zero/placeholder values
SELECT id, property_key, value
FROM public.observation
WHERE source_id = 'sentinel-2-l2a' AND value = 0;

-- 12.2 No observation without a real scene
SELECT o.id
FROM public.observation o
LEFT JOIN public.scene s ON s.id = o.scene_id
WHERE o.scene_id IS NOT NULL AND s.id IS NULL;

-- 12.3 No orphaned property_key outside the confirmed set
SELECT DISTINCT o.property_key
FROM public.observation o
LEFT JOIN public.observed_property p ON p.key = o.property_key
WHERE p.key IS NULL;

-- 12.4 TIMESTAMPTZ values are finite and real (not the epoch placeholder)
SELECT id, phenomenon_time, created_at
FROM public.observation
WHERE source_id = 'sentinel-2-l2a'
ORDER BY created_at;
```

Pass conditions (all must be **empty** result sets except 12.4, which must show real timestamps):

- [ ] 12.1 — no row uses `0` as a satellite measurement.
- [ ] 12.2 — every `scene_id` resolves to a real scene.
- [ ] 12.3 — no observation references an unconfirmed `property_key`.
- [ ] 12.4 — no epoch/placeholder timestamps; `created_at` reflects the ingest.

---

## 13. Capture logs / results

```bash
# Persist both run bodies and the function logs for the evidence pack
cp /tmp/be4-run-01.json docs/evidence/be4-run-01.json   # git-ignored staging dir; strip secrets before sharing
cp /tmp/be4-run-02.json docs/evidence/be4-run-02.json
supabase functions logs copernicus-data --project-ref "$DEV_PROJECT_REF" > /tmp/be4-logs.txt
```

Capture for the evidence pack:

- [ ] Both response bodies (`status`, `recordsProcessed`, `unresolvedIndicators`).
- [ ] Function logs showing `[BE-4] ingestion result`, `[BE-4] ingestion completed` with `recordsCreated` / `duplicatesSkipped`, and the `[BE-4] no usable satellite data` reason.
- [ ] The SQL results from §2, §7, §8, §10, §11, §12.
- [ ] Confirm captured logs contain **no** credentials, tokens, or service-role key (scan before sharing).

> Do not paste credentialed logs into docs. Redact `apikey`, `Authorization`, and token values.

---

## 14. Produce final BE-4 acceptance evidence

### Bounded local-backend evidence (accepted)

The real Copernicus → BE-4 → dev/test path was exercised without deploying an
Edge Function. Valid January dates persisted all three confirmed Phase-1
indicators; the January extension reached six valid observations per indicator
across 2023–2025. A rerun was idempotent, and deliberately cloudy/no-data
intervals did not fabricate observations. `valid_fraction` remains `NULL` when
the Statistics API does not provide a total-pixel denominator.

Durable `no_usable_data`/run-status persistence was deliberately not inferred:
Migration 1 has no run-status structure. That design is carried forward as the
BE-6 unavailable-state input gap in `docs/BE-6_INPUT_HANDOFF.md`.

### Optional deployed-function evidence

| # | Acceptance criterion | Evidence | Result |
|---|---|---|---|
| A1 | Reference records exist and were verified (not seeded by BE-4). | §2 query output | ☐ |
| A2 | `observed_property.key` values confirmed and configured exactly. | §3 | ☐ |
| A3 | Credentials configured server-side; nothing committed. | §4, `git check-ignore` | ☐ |
| A4 | Function deployed/served against the dev/test project. | §5 | ☐ |
| A5 | One real Sentinel-2 result ingested successfully. | §6 response, §7 scene, §8 observations | ☐ |
| A6 | Scene row correct (`region`, `source`, `scene_date`, `cloud_coverage = NULL`). | §7 | ☐ |
| A7 | Observation rows correct (`property_key`, `feature_id`, `scene_id`, `value`, `phenomenon_time`). | §8 | ☐ |
| A8 | Repeat run created no extra scene or observation rows. | §10 | ☐ |
| A9 | Cloudy/no-data run produced `no_data`, no writes, no fabricated value. | §11 | ☐ |
| A10 | No fabricated/orphaned/placeholder observations exist. | §12 | ☐ |
| A11 | Logs and results captured and secret-scanned. | §13 | ☐ |
| A12 | Backend suite still green after the run. | `npm run check` | ☐ |

Sign-off: `____________________` — Date: `__________` — Dev/test project ref: `____________________`

Once A1–A12 pass, BE-4 phase 15 (final acceptance) can be marked complete and the handoff status moved from "live integration pending" to "live integration verified."

---

## 15. Explicitly out of scope for this runbook

- Seeding or fabricating production/dev reference data.
- Running against production.
- Implementing Migration 2, ingestion-run tracking, `baseline_cache`, BE-5 (baselines/scoring/alerts), or DO-3 (scheduling).
- Any `git push`.
