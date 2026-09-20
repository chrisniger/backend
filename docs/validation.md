# Getting the Validation Page to Show True Results

The Validation Console (`validation-console/`) is only a BFF plus a static page. It does not evaluate anything itself: every stage is the raw outcome of an HTTP call to a deployed Edge Function. When the functions are missing, the page cannot show anything but a failure, so this is the checklist for turning the page from `BLOCKED`/`FAIL` into real `PASS`/`FAIL` results.

For the reference specification of the console, see `docs/VALIDATION_CONSOLE.md`. For the full end-to-end scenarios, see `docs/FS-5_END_TO_END_TEST_PLAN.md`.

## 1. Symptom: why the browser shows FAIL

Before the failure-semantics change, the page collapsed every problem into `FAIL`. A Supabase Functions gateway answers an undeployed function with:

```json
{ "code": "NOT_FOUND", "message": "Requested function was not found" }
```

The body carries no `status`, no `error`, and no HTTP-200 signal, so the old code rendered `FAIL` — indistinguishable from a real backend rejection. Reproduced against the approved project before the change:

```
/api/fs5/run  → status: failed
 - PASS     | Dev/test environment guard  | Approved project wgbdrverontxeqnaspcn
 - FAIL     | Copernicus access           | No response status
 - FAIL     | BE-4 bounded ingestion      | No response status
 - FAIL     | Supabase persistence        | See ingestion result
 - FAIL     | Duplicate protection        | See duplicate result
 - FAIL     | BE-5 baseline evaluation    | No response status
 - FAIL     | Alert persistence           | See evaluation result
 - SKIPPED  | Alert duplicate protection  |
 - FAIL     | BE-6 response               | No response status
 - SKIPPED  | Cleanup                     |

/api/be6 → HTTP 404 {"code":"NOT_FOUND","message":"Requested function was not found"}
```

All three console-backed functions returned 404:

```
== copernicus-data ==  404 {"code":"NOT_FOUND","message":"Requested function was not found"}
== baseline-alerts ==  404 {"code":"NOT_FOUND","message":"Requested function was not found"}
== dashboard-api ==    404 {"code":"NOT_FOUND","message":"Requested function was not found"}
```

The `FAIL` was therefore a **missing deployment / wrong backend target**, not a failing assertion. Two things used to hide that:

1. **Opaque stage details.** A not-deployed function looked exactly like a genuine validation failure.
2. **Missing gateway key.** `SUPABASE_FUNCTION_ANON_KEY` unset, plus `verify_jwt`, turns the same call into a `401` after deployment.

## 2. Console result vocabulary

| Upstream outcome | Console shows | Meaning |
| --- | --- | --- |
| `2xx` | `PASS` | The stage genuinely succeeded. |
| `404` with `code: NOT_FOUND` | `ENDPOINT NOT DEPLOYED` (HTTP 503, `errorCode: endpoint_not_deployed`) | Deploy the function; this is not a code failure. |
| No HTTP response (DNS/TLS/connection) | `ENDPOINT UNREACHABLE` (HTTP 503, `errorCode: endpoint_unreachable`) | Wrong base URL, local Edge runtime not running, or network blocked. |
| Any other non-2xx | `FAIL` | A real backend rejection; investigate BE-4/BE-5/BE-6. |
| Not run (fixture-only / no cleanup) | `SKIPPED` | Expected; the console never issues arbitrary SQL or deletes rows. |

FS-5 rolls these up: any stage that depends on a blocked endpoint becomes `BLOCKED`, the run returns `status: blocked` with a `blockedReason`, and **no stage reports `FAIL`**. A genuine non-2xx backend response still reports `FAIL` — that is the signal that something is actually wrong in the backend rather than in the deployment.

## 3. Fix the dev project configuration

`supabase/config.toml` must pin the approved **personal dev/test** project:

```toml
project_id = "wgbdrverontxeqnaspcn"
```

The Vexnovate production project is never a target. The console independently fails closed unless `VALIDATION_CONSOLE_ALLOW_DEV_TEST=true`, `VALIDATION_CONSOLE_APPROVED_ENVIRONMENT=dev-test`, and the hosted `SUPABASE_URL` project ref exactly equals `VALIDATION_CONSOLE_EXPECTED_PROJECT_REF`.

## 4. Set the gateway key (server-side only)

`validation-console/.env` supports:

```
SUPABASE_FUNCTION_ANON_KEY=
```

Set it to the dev project's publishable/anon key. The BFF sends it only to the Functions gateway; it is never emitted to browser code. Do not prefix it with `VITE_` — that would leak it into the static bundle. `validation-console/.env.example` documents the variable; copy it to a private `.env`:

```bash
cp validation-console/.env.example validation-console/.env
```

## 5. Required custom secrets

These come from the function code, not from guesswork. Supabase-provided variables (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`) are injected at runtime and need no upload.

| Secret | Required by |
| --- | --- |
| `COPERNICUS_CLIENT_ID` | `copernicus-data` |
| `COPERNICUS_CLIENT_SECRET` | `copernicus-data` |
| `BLUE_SENTINEL_INTERNAL_JOB_SECRET` | `copernicus-data`, `baseline-alerts` (checked in `_shared/security.ts`) |

No other custom secret is genuinely required:

- `dashboard-api` reads only `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` and does **not** check the internal job secret.
- `BE4_OBSERVED_PROPERTY_KEY_{NDTI,NDCI,NDWI}` and the `BE5_*` variables are optional and non-secret; leaving them unset keeps the documented defaults.
- `COPERNICUS_TOKEN_URL` / `COPERNICUS_STATS_URL` are hardcoded constants, not secrets.
- `AISSTREAM_API_KEY` belongs to `ais-stream`, which is out of scope for console validation.

`BLUE_SENTINEL_INTERNAL_JOB_SECRET` must be uploaded with the **same value** held in `validation-console/.env`, otherwise every BE-4/BE-5 call returns `401`.

## 6. Deployment commands

Review, then run. The project ref identifies the dev/test target; it does not by itself authorise a deploy.

```bash
# 1. Link / select the approved dev/test project
supabase link --project-ref wgbdrverontxeqnaspcn

# 2. Upload custom secrets (BLUE_SENTINEL_INTERNAL_JOB_SECRET must match validation-console/.env)
supabase secrets set --project-ref wgbdrverontxeqnaspcn \
  COPERNICUS_CLIENT_ID=<dev copernicus client id> \
  COPERNICUS_CLIENT_SECRET=<dev copernicus client secret> \
  BLUE_SENTINEL_INTERNAL_JOB_SECRET=<value matching validation-console/.env>

# 3. Deploy only the three console-backed functions (never ais-stream)
supabase functions deploy copernicus-data --project-ref wgbdrverontxeqnaspcn
supabase functions deploy baseline-alerts  --project-ref wgbdrverontxeqnaspcn
supabase functions deploy dashboard-api    --project-ref wgbdrverontxeqnaspcn

# 4. Confirm
supabase functions list --project-ref wgbdrverontxeqnaspcn
supabase secrets list  --project-ref wgbdrverontxeqnaspcn
```

Expected function URLs:

- `https://wgbdrverontxeqnaspcn.supabase.co/functions/v1/copernicus-data`
- `https://wgbdrverontxeqnaspcn.supabase.co/functions/v1/baseline-alerts`
- `https://wgbdrverontxeqnaspcn.supabase.co/functions/v1/dashboard-api`

Note that deploying the functions does not deploy the BE-4/BE-5 migrations. Migrations remain a separate reviewed step.

## 7. Run the console

```bash
cp validation-console/.env.example validation-console/.env   # then fill it in
set -a; . validation-console/.env; set +a
npm --prefix validation-console run start                   # default 127.0.0.1:4310
```

`GET /api/environment` is the fastest health check: it proves the guard passed and the console authenticated before you interpret any stage result.

For a local run without a deployment, start the Supabase Edge runtime and set `VALIDATION_FUNCTION_BASE_URL=http://127.0.0.1:54321/functions/v1`. `SUPABASE_URL` still points at the approved remote dev/test database and is still checked against its expected project ref.

## 8. Confirm the fix

After deployment, FS-5 must report stages as real outcomes, not transport problems:

```
/api/fs5/run → status: completed
 - PASS    | Copernicus access / BE-4 bounded ingestion / Supabase persistence
 - PASS    | Duplicate protection / BE-5 baseline evaluation / Alert persistence
 - SKIPPED | Alert duplicate protection
 - PASS    | BE-6 response
 - SKIPPED | Cleanup
```

Still `BLOCKED` after deploying? Check, in order:

1. `GET /api/be6` — a `503 endpoint_not_deployed` means the function name or project ref is wrong.
2. A `401` means `SUPABASE_FUNCTION_ANON_KEY` is missing or is not the dev project's publishable key.
3. `endpoint_unreachable` means the base URL is wrong or the local Edge runtime is not running.
4. A stage `FAIL` now means the backend rejected a request — read the stage detail and the raw JSON under Technical details.

## 9. Verification commands

```bash
npm --prefix validation-console test      # console unit tests
npm --prefix validation-console run build # static client build
npm run lint                              # backend lint
npx tsc --noEmit                          # Node typecheck
npx tsc -p tsconfig.edge.json --noEmit    # Edge typecheck
npm run test                              # backend tests (live tests skip by design)
git diff --check                          # whitespace check
```

## 10. Boundaries

- Do not change BE-4/BE-5/BE-6 business logic to make the console pass.
- Do not expose privileged values to the browser; the BFF holds them.
- Do not deploy `ais-stream` for console validation.
- Do not point anything at the Vexnovate production project.
