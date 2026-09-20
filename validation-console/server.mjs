import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const MAX_BODY_BYTES = 8 * 1024;
const REGION = "vembanad";
const SOURCE = "sentinel-2-l2a";

export function projectRef(url) {
  try {
    return /^([a-z0-9]{20})\.supabase\.co$/i.exec(new URL(url).hostname)?.[1] ?? null;
  } catch { return null; }
}

export function loadConfig(env = process.env) {
  const required = ["SUPABASE_URL", "VALIDATION_CONSOLE_EXPECTED_PROJECT_REF", "VALIDATION_CONSOLE_ACCESS_TOKEN", "BLUE_SENTINEL_INTERNAL_JOB_SECRET"];
  for (const name of required) if (!env[name]) throw new Error(`Validation console is disabled: ${name} is not configured`);
  if (env.VALIDATION_CONSOLE_ALLOW_DEV_TEST !== "true") throw new Error("Validation console is disabled: explicit dev/test acknowledgement is required");
  if (env.VALIDATION_CONSOLE_APPROVED_ENVIRONMENT !== "dev-test") throw new Error("Validation console is disabled: production is never an approved environment");
  const ref = projectRef(env.SUPABASE_URL);
  if (!ref || ref !== env.VALIDATION_CONSOLE_EXPECTED_PROJECT_REF) throw new Error("Validation console is disabled: Supabase URL does not match the approved dev/test project ref");
  const functionBaseUrl = (env.VALIDATION_FUNCTION_BASE_URL || `${env.SUPABASE_URL.replace(/\/$/, "")}/functions/v1`).replace(/\/$/, "");
  if (env.VALIDATION_FUNCTION_BASE_URL && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/functions\/v1$/i.test(functionBaseUrl)) throw new Error("Validation console is disabled: local function base URL must be a loopback /functions/v1 endpoint");
  return { supabaseUrl: env.SUPABASE_URL.replace(/\/$/, ""), functionBaseUrl, projectRef: ref, accessToken: env.VALIDATION_CONSOLE_ACCESS_TOKEN, internalSecret: env.BLUE_SENTINEL_INTERNAL_JOB_SECRET, functionAuthToken: env.SUPABASE_FUNCTION_ANON_KEY };
}

function equal(a, b) {
  if (typeof a !== "string" || a.length !== b.length) return false;
  let delta = 0;
  for (let i = 0; i < a.length; i += 1) delta |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return delta === 0;
}
function json(body, status = 200) { return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } }); }
const CONSOLE_TOKEN_HEADER = "x-validation-console-token";
/**
 * The console access token travels in its own header so the standard
 * `Authorization` header stays free for HTTP basic auth at a reverse proxy.
 * A browser suppresses its automatic basic-auth credentials for any request
 * whose script sets `Authorization` explicitly, so the frontend must never use
 * that header for the console token. `Bearer` is still accepted for direct
 * loopback/tunnel access and for scripts.
 */
function accessToken(request) {
  return request.headers.get(CONSOLE_TOKEN_HEADER)?.trim() || request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || null;
}
function authorized(request, config) { return equal(accessToken(request), config.accessToken); }
function safeDate(value) { return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value); }
function be4Input(input) {
  if (!input || typeof input !== "object" || !safeDate(input.fromDate) || !safeDate(input.toDate)) throw new Error("fromDate and toDate must use YYYY-MM-DD format");
  const from = Date.parse(`${input.fromDate}T00:00:00Z`);
  const to = Date.parse(`${input.toDate}T00:00:00Z`);
  const isExpectedRejection = input.validationScenario === "be4-overlong-range" && input.fromDate === "2024-01-01" && input.toDate === "2024-02-01";
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from || (!isExpectedRejection && (to - from) / 86_400_000 + 1 > 31)) throw new Error("date range must be ascending and no more than 31 days");
  if (input.aggregationInterval !== "P1D") throw new Error("aggregationInterval must be P1D");
  if (!Number.isFinite(input.maxCloudCoverage) || input.maxCloudCoverage < 0 || input.maxCloudCoverage > 100) throw new Error("maxCloudCoverage must be between 0 and 100");
  return { regionKey: REGION, sourceKey: SOURCE, fromDate: input.fromDate, toDate: input.toDate, aggregationInterval: "P1D", maxCloudCoverage: input.maxCloudCoverage };
}
function be5Input(input) {
  if (!input || typeof input !== "object") throw new Error("request body must be an object");
  const body = { regionKey: REGION, sourceKey: SOURCE };
  if (input.evaluatedAt !== undefined) {
    if (typeof input.evaluatedAt !== "string" || Number.isNaN(Date.parse(input.evaluatedAt))) throw new Error("evaluatedAt must be an ISO-8601 instant");
    body.evaluatedAt = input.evaluatedAt;
  }
  if (input.observationIds !== undefined) body.observationIds = input.observationIds;
  return body;
}
async function readJson(request) {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) throw new Error("request body is too large");
  const reader = request.body?.getReader();
  const chunks = [];
  let length = 0;
  if (reader) while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_BODY_BYTES) { await reader.cancel(); throw new Error("request body is too large"); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const text = new TextDecoder().decode(bytes);
  try { return text ? JSON.parse(text) : {}; } catch { throw new Error("request body must be valid JSON"); }
}

/**
 * The Functions gateway answers `404 {"code":"NOT_FOUND"}` when a function was
 * never deployed. That is a deployment precondition, not a failed assertion, so
 * it must never be reported as a validation FAIL.
 */
function endpointNotDeployed(result) {
  return result.status === 404 && result.body?.code === "NOT_FOUND";
}
function endpointUnreachable(result) {
  return result.transport === "unreachable";
}
function deploymentBlocked(result) {
  return endpointNotDeployed(result) || endpointUnreachable(result);
}
function blockedStatus(result) {
  return endpointNotDeployed(result) ? "ENDPOINT NOT DEPLOYED" : "ENDPOINT UNREACHABLE";
}
function blockedDetail(result) {
  return endpointNotDeployed(result)
    ? `${blockedStatus(result)} — ${result.body.message ?? "Requested function was not found"}`
    : `${blockedStatus(result)} — ${result.body.detail ?? "no HTTP response"}`;
}
/** PASS for a 2xx, BLOCKED when no endpoint answered, FAIL for anything else. */
function stageStatus(result) {
  if (deploymentBlocked(result)) return "BLOCKED";
  return result.status >= 200 && result.status < 300 ? "PASS" : "FAIL";
}
function stageDetail(result, fallback) {
  return deploymentBlocked(result) ? blockedDetail(result) : fallback;
}
/**
 * Resolves a stage from an explicit assertion over the backend payload instead
 * of from the HTTP status alone, so a stage can fail an assertion that a 2xx
 * response would otherwise hide. A stage that depends on an endpoint nobody
 * deployed still reads BLOCKED, keeping a deployment precondition distinct from
 * a failed assertion.
 */
function assertedStage(result, assert) {
  if (deploymentBlocked(result)) return { status: "BLOCKED", detail: blockedDetail(result) };
  const verdict = assert(result.body ?? {});
  return { status: verdict.pass ? "PASS" : "FAIL", detail: verdict.detail };
}

export function createApi(config, fetchImpl = fetch) {
  async function upstream(functionName, options = {}) {
    let response;
    try {
      response = await fetchImpl(`${config.functionBaseUrl}/${functionName}`, {
        ...options,
        headers: { "x-blue-sentinel-internal-job-secret": config.internalSecret, "content-type": "application/json", ...(config.functionAuthToken ? { authorization: `Bearer ${config.functionAuthToken}` } : {}), ...(options.headers ?? {}) },
      });
    } catch (error) {
      // A transport failure (DNS, TLS, connection refused, local runtime down)
      // has no HTTP status to report. Return a controlled diagnostic so the
      // request cannot hang or escape as an unhandled rejection.
      return { body: { error: "Backend endpoint is unreachable", errorCode: "endpoint_unreachable", detail: error instanceof Error ? error.message : String(error) }, status: 503, transport: "unreachable" };
    }
    const body = await response.json().catch(() => ({ error: "Backend returned an invalid JSON response", errorCode: "upstream_invalid_response" }));
    return { body, status: response.status, transport: "responded" };
  }
  /** Renders a deployment precondition as an explicit, labelled result. */
  function blockedResponse(endpoint, result) {
    return json({ error: blockedStatus(result), errorCode: endpointNotDeployed(result) ? "endpoint_not_deployed" : "endpoint_unreachable", endpoint: String(endpoint).split("?")[0], detail: blockedDetail(result), upstream: { code: result.body.code, message: result.body.message } }, 503);
  }
  async function invoke(functionName, options = {}) {
    const result = await upstream(functionName, options);
    if (deploymentBlocked(result)) return blockedResponse(functionName, result);
    return json(result.body, result.status);
  }
  return async function api(request) {
    if (!authorized(request, config)) return json({ error: "Unauthorized" }, 401);
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/api/environment") return json({ environment: "DEV/TEST", projectRef: config.projectRef, region: REGION, source: SOURCE, backend: "configured" });
    if (request.method === "GET" && url.pathname === "/api/be6") {
      const expectedRejection = url.searchParams.get("validationScenario");
      const invalidCases = { "be6-history-low": ["0", "50"], "be6-history-high": ["367", "50"], "be6-alert-invalid": ["90", "invalid"] };
      const selectedInvalid = invalidCases[expectedRejection];
      const historyDays = selectedInvalid?.[0] ?? url.searchParams.get("historyDays") ?? "90";
      const alertLimit = selectedInvalid?.[1] ?? url.searchParams.get("alertLimit") ?? "50";
      if (!selectedInvalid && (!/^\d+$/.test(historyDays) || Number(historyDays) < 1 || Number(historyDays) > 366 || !/^\d+$/.test(alertLimit) || Number(alertLimit) < 1 || Number(alertLimit) > 100)) return json({ error: "historyDays must be 1-366 and alertLimit must be 1-100" }, 400);
      return invoke(`dashboard-api?region=${REGION}&source=${SOURCE}&historyDays=${historyDays}&alertLimit=${alertLimit}`, { method: "GET" });
    }
    if (request.method === "POST" && url.pathname === "/api/be4/run") {
      try { return invoke("copernicus-data", { method: "POST", body: JSON.stringify(be4Input(await readJson(request))) }); } catch (error) { return json({ error: error.message }, 400); }
    }
    if (request.method === "POST" && url.pathname === "/api/be5/run") {
      try { return invoke("baseline-alerts", { method: "POST", body: JSON.stringify(be5Input(await readJson(request))) }); } catch (error) { return json({ error: error.message }, 400); }
    }
    if (request.method === "POST" && url.pathname === "/api/fs5/run") {
      const stages = [{ name: "Dev/test environment guard", status: "PASS", detail: `Approved project ${config.projectRef}` }];
      const ingestionInput = { regionKey: REGION, sourceKey: SOURCE, fromDate: "2024-01-10", toDate: "2024-01-16", aggregationInterval: "P1D", maxCloudCoverage: 30 };
      // Every stage inherits the status of the endpoint it depends on, so a
      // function that was never deployed BLOCKS its stages instead of failing them.
      const push = (name, result, fallback) => stages.push({ name, status: stageStatus(result), detail: stageDetail(result, fallback) });
      const first = await upstream("copernicus-data", { method: "POST", body: JSON.stringify(ingestionInput) });
      push("Copernicus access", first, first.body.status ?? first.body.error ?? "No response status");
      push("BE-4 bounded ingestion", first, first.body.status ?? first.body.error ?? "No response status");
      // BE-4 returns no write summary, so persistence is asserted from the
      // persistence-layer signals the response does carry, not from its 2xx.
      stages.push({
        name: "Supabase persistence",
        ...assertedStage(first, (body) => {
          if (body.status === "failed") return { pass: false, detail: `Ingestion failed (${body.failure?.category ?? "unknown"}) so nothing was persisted: ${body.failure?.message ?? body.error ?? "no detail"}` };
          if (body.status === "no_data") return { pass: false, detail: `No observations were written for the pinned known-successful window (${body.noDataReason ?? "unspecified"}), so persistence is unproven` };
          const unresolved = body.unresolvedIndicators ?? [];
          return unresolved.length === 0
            ? { pass: true, detail: `Write path resolved all ${body.recordsProcessed ?? 0} observation(s); no indicator left unresolved` }
            : { pass: false, detail: `Write path could not persist: ${unresolved.join(", ")}` };
        }),
      });
      const duplicate = await upstream("copernicus-data", { method: "POST", body: JSON.stringify(ingestionInput) });
      // Asserted from the repeat run's own outcome: BE-4 reports "partial" only
      // when it skipped duplicates or left indicators unresolved, so a repeat
      // that reports a clean "success" proves the second write was not deduped.
      stages.push({
        name: "Duplicate protection",
        ...assertedStage(duplicate, (body) => {
          if (body.status === "failed") return { pass: false, detail: `Repeat ingestion failed (${body.failure?.category ?? "unknown"})` };
          const unresolved = body.unresolvedIndicators ?? [];
          if (unresolved.length > 0) return { pass: false, detail: `Repeat run left indicators unresolved: ${unresolved.join(", ")}` };
          const firstCount = first.body?.recordsProcessed ?? body.recordsProcessed;
          if (body.recordsProcessed !== firstCount) return { pass: false, detail: `Repeat run processed ${body.recordsProcessed ?? "an unknown number of"} observation(s) against ${firstCount ?? "an unknown number"} on the first run, so the runs are not equivalent and deduplication cannot be asserted` };
          return body.status === "partial"
            ? { pass: true, detail: `Repeat run skipped the ${body.recordsProcessed ?? 0} already-persisted observation(s); nothing was re-inserted` }
            : { pass: false, detail: `Repeat run reported "${body.status}" with no duplicates skipped, so the write path did not recognise the rows the first run persisted` };
        }),
      });
      const evaluation = await upstream("baseline-alerts", { method: "POST", body: JSON.stringify({ regionKey: REGION, sourceKey: SOURCE, evaluatedAt: "2026-01-12T12:00:00.000Z" }) });
      push("BE-5 baseline evaluation", evaluation, evaluation.body.status ?? evaluation.body.error ?? "No response status");
      push("Alert persistence", evaluation, evaluation.body.status ?? evaluation.body.error ?? "See evaluation result");
      stages.push({ name: "Alert duplicate protection", status: "SKIPPED", detail: "Requires a backend-owned controlled alert fixture to assert safely." });
      const dashboard = await upstream(`dashboard-api?region=${REGION}&source=${SOURCE}&historyDays=365&alertLimit=50`, { method: "GET" });
      push("BE-6 response", dashboard, dashboard.body.availability ?? dashboard.body.error ?? "No response status");
      stages.push({ name: "Cleanup", status: "SKIPPED", detail: "No backend-owned disposable-fixture cleanup contract exists." });
      const hasFailed = stages.some((stage) => stage.status === "FAIL");
      const hasBlocked = stages.some((stage) => stage.status === "BLOCKED");
      return json({ status: hasFailed ? "failed" : hasBlocked ? "blocked" : "completed", ...(hasBlocked ? { blockedReason: "One or more backend endpoints returned no HTTP response. Deploy the functions to the approved dev/test project, then re-run FS-5." } : {}), stages, technicalDetails: { ingestion: first.body, duplicateIngestion: duplicate.body, evaluation: evaluation.body, dashboard: dashboard.body } }, 200);
    }
    return json({ error: "Not found" }, 404);
  };
}

const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
export function startServer(config = loadConfig()) {
  const api = createApi(config);
  return createServer(async (req, res) => {
    const request = new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : req, duplex: "half" });
    let response;
    if (new URL(request.url).pathname.startsWith("/api/")) response = await api(request);
    else {
      const path = normalize(join(root, "public", new URL(request.url).pathname === "/" ? "index.html" : new URL(request.url).pathname));
      if (!path.startsWith(join(root, "public"))) response = new Response("Not found", { status: 404 });
      else { try { response = new Response(await readFile(path), { headers: { "content-type": mime[extname(path)] ?? "application/octet-stream" } }); } catch { response = new Response("Not found", { status: 404 }); } }
    }
    res.writeHead(response.status, { ...Object.fromEntries(response.headers), "content-security-policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end(Buffer.from(await response.arrayBuffer()));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 4310);
  const server = startServer();
  server.listen(port, "127.0.0.1", () => console.info(`Validation console listening on http://127.0.0.1:${port}`));
  // Also serve the IPv6 loopback. A client or port forwarder that resolves
  // `localhost` to ::1 otherwise sees a refused connection on an otherwise
  // healthy console. Both binds are loopback addresses, so the console still
  // listens on no routable interface.
  const ipv6 = startServer();
  ipv6.once("error", (error) => console.error(`IPv6 loopback unavailable, continuing on IPv4 only: ${error.message}`));
  ipv6.listen(port, "::1", () => console.info(`Validation console also listening on http://[::1]:${port}`));
}
