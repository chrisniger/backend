/**
 * Renderer regression tests for the validation console page.
 *
 * The page is one browser script, so these tests drive the shipped app.js
 * behind a minimal DOM shim built from the shipped index.html. They assert
 * against the real backend payload shapes: BE-5 returns `indicatorEvaluations`
 * (not `results`/`evaluations`) and BE-4 returns no write summary. Both used to
 * render as empty cells because the renderers read fields the backend never
 * sends.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const html = readFileSync(new URL("public/index.html", root), "utf8");
const appJs = readFileSync(new URL("public/app.js", root), "utf8");

const ENVIRONMENT = { status: 200, body: { environment: "DEV/TEST", projectRef: "abcdefghijklmnopqrst", region: "vembanad", source: "sentinel-2-l2a", backend: "configured" } };
const BE4 = {
  status: 200,
  body: {
    status: "partial",
    request: { regionKey: "vembanad", sourceKey: "sentinel-2-l2a", fromDate: "2024-01-10", toDate: "2024-01-16", aggregationInterval: "P1D", maxCloudCoverage: 30 },
    observations: [
      { indicator: "ndti", value: -0.18434271145971787, observedFrom: "2024-01-13T00:00:00Z", quality: { state: "usable", usableSampleCount: 25500 } },
      { indicator: "ndci", value: 0.22574871193776733, observedFrom: "2024-01-13T00:00:00Z", quality: { state: "usable", usableSampleCount: 25500 } },
      { indicator: "ndwi", value: -0.28063005951489844, observedFrom: "2024-01-13T00:00:00Z", quality: { state: "usable", usableSampleCount: 25500 } },
    ],
    recordsProcessed: 3,
    unresolvedIndicators: [],
  },
};
const EVALUATION = {
  status: 200,
  body: {
    status: "success",
    evaluatedAt: "2026-01-12T12:00:00.000Z",
    windowDays: 1464,
    baselineMethod: "seasonal_monthly",
    alertsCreated: 0,
    alertsAlreadyPresent: 1,
    unresolvedIndicators: [],
    alerts: [{ ruleId: "chlorophyll-v1-moderate", indicator: "chlorophyll", severity: "moderate", deviationScore: 2.3427782523229066, message: "Chlorophyll deviation score 2.34 is at or above the configured threshold 2" }],
    indicatorEvaluations: [
      { indicator: "turbidity", currentValue: -0.17263101691317426, deviationScore: -0.9239272955854481, baseline: { baselineValue: -0.15329361277696968, sampleCount: 6, method: "seasonal_monthly" } },
      { indicator: "chlorophyll", currentValue: 0.2318130702842614, deviationScore: 2.3427782523229066, baseline: { baselineValue: 0.2073481548485618, sampleCount: 6, method: "seasonal_monthly" } },
      { indicator: "water_extent", currentValue: -0.24001505634720532, deviationScore: 1.7669, baseline: { baselineValue: -0.2734, sampleCount: 6, method: "seasonal_monthly" } },
    ],
  },
};
const BE6 = {
  status: 200,
  body: {
    version: "v1",
    availability: "available",
    pipeline: { status: "unknown", latestObservationAt: "2026-01-12T00:00:00+00:00", unavailableReason: null, reasonSource: "not_persisted" },
    features: [{ id: "feature-1", kind: "whole_area", availability: "available", indicators: [{ key: "ndti", label: "Turbidity", latest: { value: -0.17263101691317426 }, history: [] }] }],
    alerts: [{ id: "alert-1", indicator: "chlorophyll", severity: "moderate" }],
  },
};
const FS5 = {
  status: 200,
  body: {
    status: "completed",
    stages: [
      { name: "Dev/test environment guard", status: "PASS", detail: "Approved project abcdefghijklmnopqrst" },
      { name: "Copernicus access", status: "PASS", detail: "partial" },
      { name: "BE-4 bounded ingestion", status: "PASS", detail: "partial" },
      { name: "Supabase persistence", status: "PASS", detail: "Write path resolved all 3 observation(s)" },
      { name: "Duplicate protection", status: "PASS", detail: "Repeat run skipped 3 observations" },
      { name: "BE-5 baseline evaluation", status: "PASS", detail: "success" },
      { name: "Alert persistence", status: "PASS", detail: "success" },
      { name: "Alert duplicate protection", status: "SKIPPED", detail: "Requires a controlled fixture." },
      { name: "BE-6 response", status: "PASS", detail: "available" },
      { name: "Cleanup", status: "SKIPPED", detail: "No cleanup contract exists." },
    ],
    technicalDetails: { ingestion: BE4.body, duplicateIngestion: BE4.body, evaluation: EVALUATION.body, dashboard: BE6.body },
  },
};
const UNDEPLOYED = { status: 503, body: { error: "ENDPOINT NOT DEPLOYED", errorCode: "endpoint_not_deployed", endpoint: "dashboard-api", detail: "ENDPOINT NOT DEPLOYED — Requested function was not found" } };

function responder(overrides = {}) {
  const prefixes = Object.keys(overrides);
  return (path) => {
    const override = prefixes.find((prefix) => path.startsWith(prefix));
    if (override) return overrides[override];
    if (path.startsWith("/api/environment")) return ENVIRONMENT;
    if (path.startsWith("/api/be4/run")) return BE4;
    if (path.startsWith("/api/be6")) return BE6;
    if (path.startsWith("/api/be5/run")) return EVALUATION;
    if (path.startsWith("/api/fs5/run")) return FS5;
    return { status: 404, body: { error: `unexpected ${path}` } };
  };
}

/** Builds the page from the shipped markup and runs the shipped script against it. */
function createPage(handler) {
  class El {
    constructor(id) { this.id = id; this.textContent = ""; this.innerHTML = ""; this.value = ""; this.hidden = false; this.options = []; }
    add(option) { this.options.push(option); if (!this.value) this.value = option.value; }
  }
  const els = new Map();
  const get = (id) => { if (!els.has(id)) els.set(id, new El(id)); return els.get(id); };
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) get(m[1]);
  for (const m of html.matchAll(/id="([^"]+)"[^>]*\bvalue="([^"]*)"/g)) get(m[1]).value = m[2];
  for (const m of html.matchAll(/<[a-z]+ id="([^"]+)"[^>]*\shidden(?=[\s>])/g)) get(m[1]).hidden = true;
  for (const m of html.matchAll(/<select id="([^"]+)">(.*?)<\/select>/gs)) { const first = m[2].match(/value="([^"]+)"/); if (first) get(m[1]).value = first[1]; }
  globalThis.document = { querySelector: (selector) => selector.startsWith("[data-action=") ? get(`btn:${selector.slice(13, -1)}`) : els.get(selector.slice(1)) };
  globalThis.performance = { now: () => 0 };
  globalThis.Option = class { constructor(label, value) { this.label = label; this.value = value; } };
  globalThis.fetch = async (path) => {
    const { status = 200, body } = handler(String(path)) ?? {};
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  eval(appJs);
  return { get, click: (action) => get(`btn:${action}`).onclick() };
}

async function signedIn(overrides) {
  const page = createPage(responder(overrides));
  page.get("token").value = "console-token";
  await page.get("sign-in").onclick();
  assert.equal(page.get("console").hidden, false, "sign-in should reveal the console");
  return page;
}

const text = (el) => el.innerHTML.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

test("sign-in reveals the console only for a token the backend accepts", async () => {
  const page = createPage(responder({ "/api/environment": { status: 401, body: { error: "Unauthorized" } } }));
  page.get("token").value = "wrong";
  await page.get("sign-in").onclick();
  assert.equal(page.get("login-error").textContent, "Authentication failed.");
  assert.equal(page.get("console").hidden, true);
  assert.equal(page.get("login").hidden, false);
});

test("BE-5 renders one row per indicatorEvaluations entry from the shipped payload shape", async () => {
  const page = await signedIn();
  await page.click("be5");
  const rendered = text(page.get("be5-result"));
  for (const indicator of ["turbidity", "chlorophyll", "water_extent"]) assert.match(rendered, new RegExp(indicator));
  assert.match(rendered, /seasonal_monthly · n=6/);
  assert.match(rendered, /moderate/, "the chlorophyll alert severity must come from the alerts array");
  assert.match(rendered, /Alerts already present 1/);
  assert.doesNotMatch(rendered, /No per-indicator evaluations/);
});

test("BE-5 indicator filter narrows the table to one row", async () => {
  const page = await signedIn();
  page.get("indicator").value = "chlorophyll";
  await page.click("be5");
  const rendered = text(page.get("be5-result"));
  assert.match(rendered, /chlorophyll/);
  assert.doesNotMatch(rendered, /water_extent/);
});

test("BE-4 renders the observations it returns and labels the write summary it does not", async () => {
  const page = await signedIn();
  await page.click("be4");
  const rendered = text(page.get("be4-result"));
  assert.match(rendered, /ndti, ndci, ndwi/);
  assert.match(rendered, /2024-01-13/);
  assert.match(rendered, /25500 samples/);
  assert.match(rendered, /Write summary Not returned by BE-4/);
});

test("no panel renders undefined, NaN, or an unstringified object", async () => {
  const page = await signedIn();
  for (const action of ["be4", "be5", "be6", "fs5"]) {
    await page.click(action);
    const rendered = page.get(`${action}-result`).innerHTML;
    assert.ok(rendered.length > 0, `${action} rendered nothing`);
    for (const bad of ["undefined", "NaN", "[object Object]"]) assert.ok(!rendered.includes(bad), `${action} rendered ${bad}`);
  }
});

test("FS-5 exposes per-stage evidence alongside the source payload it reads", async () => {
  const page = await signedIn();
  await page.click("fs5");
  const rendered = page.get("fs5-result").innerHTML;
  assert.match(rendered, /<th>Stage<\/th><th>Status<\/th><th>Detail<\/th><th>Evidence<\/th>/);
  assert.equal((rendered.match(/technicalDetails\./g) ?? []).length, 7, "every evidence-bearing stage names its payload");
  assert.match(rendered, /3 observation\(s\) · ndti, ndci, ndwi/);
  assert.match(rendered, /already present 1 · chlorophyll-v1-moderate\/moderate/);
});

test("an undeployed endpoint reads as ENDPOINT NOT DEPLOYED, not a failed assertion", async () => {
  const page = await signedIn({ "/api/be6": UNDEPLOYED, "/api/fs5/run": UNDEPLOYED });
  await page.click("be6");
  assert.match(text(page.get("be6-result")), /ENDPOINT NOT DEPLOYED/);
  await page.click("fs5");
  const rendered = text(page.get("fs5-result"));
  assert.match(rendered, /ENDPOINT NOT DEPLOYED/);
  assert.doesNotMatch(rendered, /\bFAIL\b/);
});
