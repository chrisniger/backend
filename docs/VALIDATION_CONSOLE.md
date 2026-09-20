# Validation Console

`validation-console/` is an isolated DEV/TEST engineering UI for exercising the existing BE-4, BE-5, and BE-6 HTTP functions. For the step-by-step runbook that turns a `BLOCKED` page into real results, see `docs/validation.md`. It does not contain Copernicus processing, baseline calculation, alert logic, or dashboard shaping.

## Security model

The browser authenticates to the same-origin BFF with `VALIDATION_CONSOLE_ACCESS_TOKEN`. The BFF alone holds `BLUE_SENTINEL_INTERNAL_JOB_SECRET`; it forwards that secret only to BE-4 and BE-5. It fails closed unless `VALIDATION_CONSOLE_ALLOW_DEV_TEST=true`, `VALIDATION_CONSOLE_APPROVED_ENVIRONMENT=dev-test`, and the hosted `SUPABASE_URL` project ref exactly equals `VALIDATION_CONSOLE_EXPECTED_PROJECT_REF`. Client configuration contains no privileged values.

The BFF locks region to `vembanad`, source to `sentinel-2-l2a`, ingestion to `P1D`, and applies the console-side date/query bounds. Existing backend validation remains authoritative.

By default the BFF invokes deployed functions at `${SUPABASE_URL}/functions/v1`. If they are not deployed, set `VALIDATION_FUNCTION_BASE_URL=http://127.0.0.1:54321/functions/v1` only while a local Supabase Edge runtime is running on the same host. `SUPABASE_URL` remains the approved remote dev/test database target and is still checked against its expected project ref.

For a deployed project whose Functions gateway verifies JWTs, configure `SUPABASE_FUNCTION_ANON_KEY` in the BFF environment. The BFF sends it only to the Functions gateway; it is never emitted to the browser.

## Routes

`GET /api/environment`, `POST /api/be4/run`, `POST /api/be5/run`, `GET /api/be6`, and `POST /api/fs5/run` require a bearer console token. FS-5 uses only fixed bounded calls and reports fixture-only duplicate-alert assertions and cleanup as skipped; the console never issues arbitrary SQL or deletes rows.

## Failure semantics

The Functions gateway answers `404 {"code":"NOT_FOUND"}` when a function is not deployed, and an unreachable endpoint returns no HTTP response at all. Neither is a failed assertion, so the console distinguishes them from a real backend rejection:

| Upstream outcome | Console result |
| --- | --- |
| 2xx | `PASS` |
| `404` with `code: NOT_FOUND` | `ENDPOINT NOT DEPLOYED` (HTTP 503, `errorCode: endpoint_not_deployed`) |
| No HTTP response (DNS/TLS/connection failure) | `ENDPOINT UNREACHABLE` (HTTP 503, `errorCode: endpoint_unreachable`) |
| Any other non-2xx | `FAIL` |

BE-4/BE-5/BE-6 scenarios render a blocked endpoint as `ENDPOINT NOT DEPLOYED` / `ENDPOINT UNREACHABLE` instead of `FAIL`. FS-5 marks every stage that depends on that endpoint as `BLOCKED`, returns `status: blocked` with a `blockedReason`, and reports no `FAIL` stage. A genuine non-2xx backend response still reports `FAIL`.

## Scenarios and allowed inputs

Each task starts with a known-safe preset and retains a bounded Custom option. BE-4 provides successful January 2024 and January 2023 ingestion, repeat idempotency, strict-cloud no-data, and a fixed over-31-day expected-rejection scenario. Custom BE-4 requests require dates, an ascending inclusive range of no more than 31 days, and cloud coverage from 0 to 100.

BE-5 provides January 2026 seasonal and duplicate-alert reference scenarios plus controlled-data fallback, insufficient-history, and missing-observation scenarios. The latter three are explicitly shown as skipped until the deployed BE-5 endpoint provides a backend-owned fixture selector; the console never substitutes a different live evaluation. The browser can select a Phase-1 indicator for presentation, but does not invent observation identifiers or alter the backend evaluation scope. Phase-2 indicators are visibly disabled.

BE-6 provides current (90-day), historical (365-day), empty-history, and fixed validation-rejection scenarios. Its query controls remain bounded to 1–366 history days and 1–100 alerts. BE-4, BE-5, and BE-6 show structured summaries and retain raw response JSON in Technical details.

FS-5 runs the fixed January 2024 ingestion twice, BE-5's January evaluation, and the 365-day BE-6 read against the already approved project. It marks unavailable controlled-fixture assertions and cleanup as `SKIPPED`; it never claims the frontend/dashboard leg passed.

## Deployment prerequisites

FS-5 stays `BLOCKED` until `copernicus-data`, `baseline-alerts`, and `dashboard-api` are deployed to the approved dev/test project. `supabase/config.toml` pins `project_id = wgbdrverontxeqnaspcn`; the Vexnovate production project is never a target.

Custom secrets required by the deployed functions (the rest are Supabase-provided):

| Secret | Used by |
| --- | --- |
| `COPERNICUS_CLIENT_ID` | copernicus-data |
| `COPERNICUS_CLIENT_SECRET` | copernicus-data |
| `BLUE_SENTINEL_INTERNAL_JOB_SECRET` | copernicus-data, baseline-alerts |

`dashboard-api` reads only the Supabase-provided `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. `BE4_OBSERVED_PROPERTY_KEY_*` and the `BE5_*` variables are optional and non-secret; unset keeps the documented defaults. `ais-stream` is out of scope and is not deployed for console validation.

Review, then run:

```bash
supabase link --project-ref wgbdrverontxeqnaspcn
supabase secrets set --project-ref wgbdrverontxeqnaspcn COPERNICUS_CLIENT_ID=... COPERNICUS_CLIENT_SECRET=... BLUE_SENTINEL_INTERNAL_JOB_SECRET=...
supabase functions deploy copernicus-data --project-ref wgbdrverontxeqnaspcn
supabase functions deploy baseline-alerts --project-ref wgbdrverontxeqnaspcn
supabase functions deploy dashboard-api --project-ref wgbdrverontxeqnaspcn
```

Deployed endpoints: `${SUPABASE_URL}/functions/v1/copernicus-data`, `/baseline-alerts`, and `/dashboard-api`. The Functions gateway verifies the JWT by default, so set `SUPABASE_FUNCTION_ANON_KEY` in the BFF environment (server-side only) to the dev project's publishable/anon key.

## Run

Copy `validation-console/.env.example` to a private `validation-console/.env`, load it into the process environment, then run `npm --prefix validation-console run start`. The default listener is `127.0.0.1:4310`, plus IPv6 loopback `[::1]:4310` so a client or port forwarder that resolves `localhost` to either family connects; override the port with `PORT` if needed. Both addresses are loopback, so the console never listens on a routable interface — reaching it from your workstation requires a tunnel (SSH port forward or the VS Code Ports panel), and opening the port in a security group alone will not work. Bind it behind an authenticated HTTPS reverse proxy on the AWS dev server; do not expose it directly to the public internet. `npm --prefix validation-console run build` verifies the static client build; the BFF serves the source assets in development.

## Authenticated HTTPS reverse proxy (AWS dev server)

The console is reachable only over loopback, so an operator workstation needs the proxy. `deploy/nginx/validation-console.conf` terminates TLS and requires HTTP basic auth before the console is reached; `deploy/nginx/allow.conf` denies by source by default and allows only loopback plus any operator addresses you add. Port 80 redirects to TLS.

```bash
sudo apt-get install -y nginx apache2-utils
sudo mkdir -p /etc/nginx/tls && sudo chmod 700 /etc/nginx/tls
sudo openssl req -x509 -nodes -newkey rsa:2048 -days 825 \
  -keyout /etc/nginx/tls/validation-console.key \
  -out /etc/nginx/tls/validation-console.crt \
  -subj "/CN=<hostname>" \
  -addext "subjectAltName=DNS:<hostname>,DNS:localhost,IP:127.0.0.1,IP:<public-ip>"
sudo chmod 600 /etc/nginx/tls/validation-console.key
sudo htpasswd -bc /etc/nginx/.htpasswd <operator>
# Workers run as www-data, so group-read is required or every request returns 500.
sudo chown root:www-data /etc/nginx/.htpasswd && sudo chmod 640 /etc/nginx/.htpasswd
sudo cp deploy/nginx/validation-console.conf /etc/nginx/sites-available/
sudo cp deploy/nginx/allow.conf /etc/nginx/snippets/vc-allow.conf
sudo ln -sf /etc/nginx/sites-available/validation-console.conf /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

Add one `allow <your-public-ip>;` line to `/etc/nginx/snippets/vc-allow.conf` and reload to
reach it directly. The line must go **above** the trailing `deny all;` — rules are evaluated
in order and the first match wins, so an `allow` appended after `deny all;` is never reached:

```bash
sudo sed -i '/^deny all;$/i allow YOUR.IP.HERE;' /etc/nginx/snippets/vc-allow.conf
sudo nginx -t && sudo systemctl reload nginx
```

Carrier-assigned addresses rotate, so an allow-listed operator can lose access without
warning. Loopback is always allowed, so an SSH tunnel or the VS Code Ports panel keeps
working regardless of the source address.

### Why the console token has its own header

The proxy authenticates the operator with HTTP basic auth, which occupies the `Authorization`
header. The console's access token therefore travels in `x-validation-console-token` instead.
This is not cosmetic: a script that sets `Authorization` explicitly suppresses the browser's
automatic basic-auth credentials, so using that header for the console token made every
`/api/*` call fail once the proxy was in front. `Bearer <token>` in `Authorization` is still
accepted for direct loopback and tunnel access. The proxy clears `Authorization` before
proxying so the operator's basic-auth password never reaches the console.

Sources are denied first, then challenged for basic auth, then checked for the console
token, so a blocked client never receives a credential prompt. The console's own CSP,
`nosniff`, and `referrer-policy` headers pass through the proxy unchanged.
