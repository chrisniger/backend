import test from "node:test";
import assert from "node:assert/strict";
import { createApi, loadConfig } from "../server.mjs";

const env = { SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co", VALIDATION_CONSOLE_EXPECTED_PROJECT_REF: "abcdefghijklmnopqrst", VALIDATION_CONSOLE_ALLOW_DEV_TEST: "true", VALIDATION_CONSOLE_APPROVED_ENVIRONMENT: "dev-test", VALIDATION_CONSOLE_ACCESS_TOKEN: "console-token", BLUE_SENTINEL_INTERNAL_JOB_SECRET: "internal-secret", SUPABASE_FUNCTION_ANON_KEY: "gateway-token" };
const config = loadConfig(env);
const auth = { authorization: "Bearer console-token" };
test("refuses an unapproved or non-explicit target", () => {
  assert.throws(() => loadConfig({ ...env, VALIDATION_CONSOLE_ALLOW_DEV_TEST: "false" }));
  assert.throws(() => loadConfig({ ...env, VALIDATION_CONSOLE_APPROVED_ENVIRONMENT: "production" }));
  assert.throws(() => loadConfig({ ...env, VALIDATION_FUNCTION_BASE_URL: "https://other.example/functions/v1" }));
  assert.throws(() => loadConfig({ ...env, VALIDATION_CONSOLE_EXPECTED_PROJECT_REF: "zzzzzzzzzzzzzzzzzzzz" }));
});
test("allows a loopback local Edge runtime while retaining the approved remote project", () => {
  assert.equal(loadConfig({ ...env, VALIDATION_FUNCTION_BASE_URL: "http://127.0.0.1:54321/functions/v1" }).functionBaseUrl, "http://127.0.0.1:54321/functions/v1");
});
test("rejects unauthenticated browser requests", async () => {
  const api = createApi(config);
  assert.equal((await api(new Request("http://console/api/environment"))).status, 401);
});
test("accepts its token from a dedicated header so basic auth can own Authorization", async () => {
  const api = createApi(config);
  // A reverse proxy may hold Authorization for HTTP basic auth. The browser must
  // still be able to present the console token, so it travels separately.
  assert.equal((await api(new Request("http://console/api/environment", { headers: { "x-validation-console-token": "console-token" } }))).status, 200);
  assert.equal((await api(new Request("http://console/api/environment", { headers: { authorization: "Basic dXNlcjpwYXNzd29yZA==" } }))).status, 401);
  assert.equal((await api(new Request("http://console/api/environment", { headers: { "x-validation-console-token": "console-toke" } }))).status, 401);
  // Bearer stays supported for direct loopback and tunnel access.
  assert.equal((await api(new Request("http://console/api/environment", { headers: auth }))).status, 200);
});
test("environment identity is safe and authenticated", async () => {
  const api = createApi(config);
  const response = await api(new Request("http://console/api/environment", { headers: auth }));
  assert.deepEqual(await response.json(), { environment: "DEV/TEST", projectRef: env.VALIDATION_CONSOLE_EXPECTED_PROJECT_REF, region: "vembanad", source: "sentinel-2-l2a", backend: "configured" });
});
test("BE-4 locks scope and keeps the internal secret at the BFF", async () => {
  let upstream;
  const api = createApi(config, async (url, init) => { upstream = { url, init }; return new Response(JSON.stringify({ status: "completed" }), { status: 200 }); });
  const response = await api(new Request("http://console/api/be4/run", { method: "POST", headers: auth, body: JSON.stringify({ regionKey: "other", sourceKey: "other", fromDate: "2026-01-01", toDate: "2026-01-02", aggregationInterval: "P1D", maxCloudCoverage: 30 }) }));
  assert.equal(response.status, 200);
  assert.match(upstream.url, /copernicus-data$/);
  assert.equal(upstream.init.headers["x-blue-sentinel-internal-job-secret"], "internal-secret");
  assert.equal(upstream.init.headers.authorization, "Bearer gateway-token");
  assert.deepEqual(JSON.parse(upstream.init.body), { regionKey: "vembanad", sourceKey: "sentinel-2-l2a", fromDate: "2026-01-01", toDate: "2026-01-02", aggregationInterval: "P1D", maxCloudCoverage: 30 });
});
test("BE-4 rejects an overlong request before reaching the backend", async () => {
  const api = createApi(config, async () => { throw new Error("should not call upstream"); });
  const response = await api(new Request("http://console/api/be4/run", { method: "POST", headers: auth, body: JSON.stringify({ fromDate: "2026-01-01", toDate: "2026-02-01", aggregationInterval: "P1D", maxCloudCoverage: 30 }) }));
  assert.equal(response.status, 400);
});
test("BE-4 forwards only the fixed expected-rejection scenario", async () => {
  let requestBody;
  const api = createApi(config, async (_url, init) => { requestBody = JSON.parse(init.body); return new Response(JSON.stringify({ errorCode: "validation" }), { status: 400 }); });
  const response = await api(new Request("http://console/api/be4/run", { method: "POST", headers: auth, body: JSON.stringify({ fromDate: "2024-01-01", toDate: "2024-02-01", aggregationInterval: "P1D", maxCloudCoverage: 30, validationScenario: "be4-overlong-range" }) }));
  assert.equal(response.status, 400);
  assert.deepEqual(requestBody, { regionKey: "vembanad", sourceKey: "sentinel-2-l2a", fromDate: "2024-01-01", toDate: "2024-02-01", aggregationInterval: "P1D", maxCloudCoverage: 30 });
});
test("BE-6 keeps query bounds and scope fixed", async () => {
  const api = createApi(config, async () => new Response("{}"));
  assert.equal((await api(new Request("http://console/api/be6?historyDays=367", { headers: auth }))).status, 400);
  assert.equal((await api(new Request("http://console/api/be6?historyDays=90&alertLimit=2", { headers: auth }))).status, 200);
});
test("BE-6 permits only named expected-rejection queries", async () => {
  let url;
  const api = createApi(config, async (requestUrl) => { url = requestUrl; return new Response(JSON.stringify({ errorCode: "validation" }), { status: 400 }); });
  const response = await api(new Request("http://console/api/be6?validationScenario=be6-history-low", { headers: auth }));
  assert.equal(response.status, 400);
  assert.match(url, /region=vembanad&source=sentinel-2-l2a&historyDays=0&alertLimit=50$/);
});

test("an undeployed function reads as ENDPOINT NOT DEPLOYED instead of a validation failure", async () => {
  const api = createApi(config, async () => new Response(JSON.stringify({ code: "NOT_FOUND", message: "Requested function was not found" }), { status: 404 }));
  const response = await api(new Request("http://console/api/be6?historyDays=90&alertLimit=50", { headers: auth }));
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.error, "ENDPOINT NOT DEPLOYED");
  assert.equal(body.errorCode, "endpoint_not_deployed");
  assert.equal(body.endpoint, "dashboard-api");
  assert.equal(body.upstream.code, "NOT_FOUND");
});

test("an unreachable endpoint returns a controlled diagnostic instead of throwing", async () => {
  const api = createApi(config, async () => { throw new TypeError("fetch failed"); });
  const response = await api(new Request("http://console/api/be4/run", { method: "POST", headers: auth, body: JSON.stringify({ fromDate: "2024-01-10", toDate: "2024-01-16", aggregationInterval: "P1D", maxCloudCoverage: 30 }) }));
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.error, "ENDPOINT UNREACHABLE");
  assert.equal(body.errorCode, "endpoint_unreachable");
  assert.match(body.detail, /fetch failed/);
});

test("FS-5 blocks stages that depend on an undeployed endpoint and reports no FAIL", async () => {
  const api = createApi(config, async () => new Response(JSON.stringify({ code: "NOT_FOUND", message: "Requested function was not found" }), { status: 404 }));
  const response = await api(new Request("http://console/api/fs5/run", { method: "POST", headers: auth, body: "{}" }));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.status, "blocked");
  assert.match(body.blockedReason, /Deploy the functions/);
  assert.equal(body.stages.some((stage) => stage.status === "FAIL"), false);
  assert.equal(body.stages.find((stage) => stage.name === "Copernicus access").status, "BLOCKED");
  assert.equal(body.stages.find((stage) => stage.name === "BE-5 baseline evaluation").status, "BLOCKED");
  assert.equal(body.stages.find((stage) => stage.name === "BE-6 response").status, "BLOCKED");
  assert.equal(body.stages.find((stage) => stage.name === "Dev/test environment guard").status, "PASS");
});

test("FS-5 keeps a genuine backend rejection as FAIL rather than BLOCKED", async () => {
  const api = createApi(config, async () => new Response(JSON.stringify({ status: "failed", error: "ingestion failed" }), { status: 502 }));
  const response = await api(new Request("http://console/api/fs5/run", { method: "POST", headers: auth, body: "{}" }));
  const body = await response.json();
  assert.equal(body.status, "failed");
  assert.equal(body.stages.find((stage) => stage.name === "Copernicus access").status, "FAIL");
  assert.equal(body.blockedReason, undefined);
});

/** Routes the four FS-5 upstream calls; `ingestions` supplies each copernicus-data reply in order. */
function fs5Fetch(ingestions, { baseline = { status: "success" }, dashboard = { availability: "available" } } = {}) {
  let call = 0;
  return async (url) => {
    const target = String(url);
    if (target.includes("copernicus-data")) return new Response(JSON.stringify(ingestions[Math.min(call++, ingestions.length - 1)]), { status: 200 });
    if (target.includes("baseline-alerts")) return new Response(JSON.stringify(baseline), { status: 200 });
    return new Response(JSON.stringify(dashboard), { status: 200 });
  };
}
const runFs5 = (fetchImpl) => createApi(config, fetchImpl)(new Request("http://console/api/fs5/run", { method: "POST", headers: auth, body: "{}" }));
const stageOf = (body, name) => body.stages.find((stage) => stage.name === name);

test("FS-5 fails Supabase persistence on a 2xx whose write path left an indicator unresolved", async () => {
  const response = await runFs5(fs5Fetch([
    { status: "partial", recordsProcessed: 3, unresolvedIndicators: ["ndwi"] },
    { status: "partial", recordsProcessed: 3, unresolvedIndicators: ["ndwi"] },
  ]));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(stageOf(body, "Supabase persistence").status, "FAIL");
  assert.match(stageOf(body, "Supabase persistence").detail, /could not persist: ndwi/);
  // The endpoint itself answered, so the transport-level stages stay PASS.
  assert.equal(stageOf(body, "Copernicus access").status, "PASS");
});

test("FS-5 reports persistence as unproven when the pinned window yields no data", async () => {
  const response = await runFs5(fs5Fetch([
    { status: "no_data", recordsProcessed: 0, noDataReason: "cloud_cover", unresolvedIndicators: [] },
    { status: "no_data", recordsProcessed: 0, noDataReason: "cloud_cover", unresolvedIndicators: [] },
  ]));
  const body = await response.json();
  assert.equal(stageOf(body, "Supabase persistence").status, "FAIL");
  assert.match(stageOf(body, "Supabase persistence").detail, /cloud_cover/);
});

test("FS-5 proves persistence and deduplication when the first run writes and the repeat run skips", async () => {
  const response = await runFs5(fs5Fetch([
    { status: "success", recordsProcessed: 3, unresolvedIndicators: [] },
    { status: "partial", recordsProcessed: 3, unresolvedIndicators: [] },
  ]));
  const body = await response.json();
  assert.equal(stageOf(body, "Supabase persistence").status, "PASS");
  assert.equal(stageOf(body, "Duplicate protection").status, "PASS");
  assert.match(stageOf(body, "Duplicate protection").detail, /skipped the 3 already-persisted observation/);
});

test("FS-5 fails Duplicate protection when the repeat run writes instead of deduplicating", async () => {
  const response = await runFs5(fs5Fetch([
    { status: "success", recordsProcessed: 3, unresolvedIndicators: [] },
    { status: "success", recordsProcessed: 3, unresolvedIndicators: [] },
  ]));
  const body = await response.json();
  assert.equal(stageOf(body, "Duplicate protection").status, "FAIL");
  assert.match(stageOf(body, "Duplicate protection").detail, /no duplicates skipped/);
  assert.equal(stageOf(body, "Supabase persistence").status, "PASS");
});

test("FS-5 fails Duplicate protection when the repeat run is not equivalent to the first", async () => {
  const response = await runFs5(fs5Fetch([
    { status: "success", recordsProcessed: 3, unresolvedIndicators: [] },
    { status: "partial", recordsProcessed: 1, unresolvedIndicators: [] },
  ]));
  const body = await response.json();
  assert.equal(stageOf(body, "Duplicate protection").status, "FAIL");
  assert.match(stageOf(body, "Duplicate protection").detail, /not equivalent/);
});

test("FS-5 still blocks both asserted stages when the ingestion endpoint is not deployed", async () => {
  const api = createApi(config, async () => new Response(JSON.stringify({ code: "NOT_FOUND", message: "Requested function was not found" }), { status: 404 }));
  const body = await (await api(new Request("http://console/api/fs5/run", { method: "POST", headers: auth, body: "{}" }))).json();
  assert.equal(stageOf(body, "Supabase persistence").status, "BLOCKED");
  assert.equal(stageOf(body, "Duplicate protection").status, "BLOCKED");
});
