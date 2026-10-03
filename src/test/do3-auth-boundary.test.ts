/**
 * DO-3 internal-job HTTP boundary tests (audit F-05).
 *
 * `_shared/security.ts` tests only prove the comparison helper. These tests
 * exercise the request-handler wiring every privileged entrypoint uses —
 * method guard, secret extraction, authorization and delegation — and prove
 * the privileged handler is never reached for a missing, wrong or
 * misconfigured secret.
 *
 * The three Edge `index.ts` entrypoints call `Deno.serve` at import time and
 * pull in Deno-only modules, so they cannot be imported under Node. Their
 * wiring is asserted from source instead: each one must delegate to
 * `createInternalJobRequestHandler` and must not run its own authorization.
 */

import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createInternalJobRequestHandler,
  jsonResponse,
} from "../../supabase/functions/_shared/internal-job-boundary";
import { INTERNAL_JOB_SECRET_HEADER } from "../../supabase/functions/_shared/security";

const SECRET = "test-internal-job-secret-value";

interface RecordedCall {
  method: string;
  internalJobSecret: string;
}

function buildBoundary(options: {
  label?: string;
  corsHeaders?: Record<string, string>;
  serverSecret?: string | undefined;
  responseStatus?: number;
  responseBody?: unknown;
} = {}) {
  const calls: RecordedCall[] = [];
  const handler = createInternalJobRequestHandler({
    label: options.label ?? "[TEST]",
    corsHeaders: options.corsHeaders ?? {},
    readServerSecret: () => options.serverSecret,
    handle: async (req, context) => {
      calls.push({ method: req.method, internalJobSecret: context.internalJobSecret });
      return new Response(JSON.stringify(options.responseBody ?? { ok: true }), {
        status: options.responseStatus ?? 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  return { handler, calls };
}

function request(method = "POST", headers: Record<string, string> = {}) {
  return new Request("https://example.test/functions/v1/scheduled-ingestion", {
    method,
    headers,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("internal-job boundary: method handling", () => {
  it("answers a preflight without invoking the privileged handler", async () => {
    const { handler, calls } = buildBoundary({ serverSecret: SECRET });
    const response = await handler(request("OPTIONS"));
    expect(response.status).toBe(204);
    expect(calls).toHaveLength(0);
  });

  it("rejects a non-POST method without invoking the privileged handler", async () => {
    const { handler, calls } = buildBoundary({ serverSecret: SECRET });
    const response = await handler(request("GET", { [INTERNAL_JOB_SECRET_HEADER]: SECRET }));
    expect(response.status).toBe(405);
    expect(calls).toHaveLength(0);
  });
});

describe("internal-job boundary: fail-closed authorization", () => {
  const warn = () => vi.spyOn(console, "warn").mockImplementation(() => {});

  it("rejects a request with no secret and does not run privileged work", async () => {
    warn();
    const { handler, calls } = buildBoundary({ serverSecret: SECRET });
    const response = await handler(request());
    const body = (await response.json()) as { errorCode?: string };

    expect(response.status).toBe(401);
    expect(body.errorCode).toBe("unauthorized");
    expect(calls).toHaveLength(0);
  });

  it("rejects a wrong secret and does not run privileged work", async () => {
    warn();
    const { handler, calls } = buildBoundary({ serverSecret: SECRET });
    const response = await handler(
      request("POST", { [INTERNAL_JOB_SECRET_HEADER]: "not-the-secret" }),
    );

    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("fails closed with 500 when the server secret is not configured", async () => {
    warn();
    const { handler, calls } = buildBoundary({ serverSecret: undefined });
    const response = await handler(request("POST", { [INTERNAL_JOB_SECRET_HEADER]: SECRET }));
    const body = (await response.json()) as { errorCode?: string };

    expect(response.status).toBe(500);
    expect(body.errorCode).toBe("configuration");
    expect(calls).toHaveLength(0);
  });

  it("treats a whitespace-only server secret as unconfigured", async () => {
    warn();
    const { handler, calls } = buildBoundary({ serverSecret: "   " });
    const response = await handler(request("POST", { [INTERNAL_JOB_SECRET_HEADER]: SECRET }));
    expect(response.status).toBe(500);
    expect(calls).toHaveLength(0);
  });

  it("never echoes the submitted or configured secret in a rejection", async () => {
    warn();
    const { handler } = buildBoundary({ serverSecret: SECRET });
    const response = await handler(
      request("POST", { [INTERNAL_JOB_SECRET_HEADER]: "leaked-value" }),
    );
    const serialized = JSON.stringify(await response.json());
    expect(serialized).not.toContain("leaked-value");
    expect(serialized).not.toContain(SECRET);
  });
});

describe("internal-job boundary: authorized request", () => {
  it("runs the privileged handler and returns its response", async () => {
    const { handler, calls } = buildBoundary({
      serverSecret: SECRET,
      responseStatus: 200,
      responseBody: { status: "success" },
    });

    const response = await handler(
      request("POST", { [INTERNAL_JOB_SECRET_HEADER]: SECRET }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "success" });
    expect(calls).toEqual([{ method: "POST", internalJobSecret: SECRET }]);
  });

  it("accepts the secret from a bearer Authorization header", async () => {
    const { handler, calls } = buildBoundary({ serverSecret: SECRET });
    const response = await handler(request("POST", { authorization: `Bearer ${SECRET}` }));
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("propagates the privileged handler's own failure status", async () => {
    const { handler } = buildBoundary({
      serverSecret: SECRET,
      responseStatus: 502,
      responseBody: { status: "failed" },
    });
    const response = await handler(request("POST", { [INTERNAL_JOB_SECRET_HEADER]: SECRET }));
    expect(response.status).toBe(502);
  });
});

describe("internal-job boundary: per-entrypoint configuration", () => {
  const boundaries = [
    { name: "copernicus-data (BE-4)", label: "[BE-4]", cors: false },
    { name: "baseline-alerts (BE-5)", label: "[BE-5]", cors: false },
    { name: "scheduled-ingestion (DO-3)", label: "[DO-3]", cors: false },
  ];

  it.each(boundaries)("$name protects its privileged handler", async ({ label, cors }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const corsHeaders = cors ? { "Access-Control-Allow-Origin": "*" } : {};
    const { handler, calls } = buildBoundary({ label, corsHeaders, serverSecret: SECRET });

    const missing = await handler(request("POST"));
    const wrong = await handler(
      request("POST", { [INTERNAL_JOB_SECRET_HEADER]: "wrong" }),
    );
    const unconfigured = await buildBoundary({
      label,
      corsHeaders,
      serverSecret: undefined,
    }).handler(request("POST", { [INTERNAL_JOB_SECRET_HEADER]: SECRET }));
    const valid = await handler(
      request("POST", { [INTERNAL_JOB_SECRET_HEADER]: SECRET }),
    );

    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unconfigured.status).toBe(500);
    expect(valid.status).toBe(200);
    // Only the authorized request reached the privileged handler.
    expect(calls).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(3);
  });
});

describe("Edge entrypoint wiring", () => {
  const entrypoints = [
    "supabase/functions/copernicus-data/index.ts",
    "supabase/functions/baseline-alerts/index.ts",
    "supabase/functions/scheduled-ingestion/index.ts",
  ];

  function readSource(relativePath: string): string {
    return readFileSync(new URL(`../../${relativePath}`, import.meta.url), "utf8");
  }

  it.each(entrypoints)("%s delegates authorization to the shared boundary", (relativePath) => {
    const source = readSource(relativePath);
    expect(source).toContain("createInternalJobRequestHandler");
    expect(source).toContain("Deno.serve");
    // Authorization must exist in exactly one place, not per entrypoint.
    expect(source).not.toContain("authorizeInternalJob(");
  });

  it.each([
    "supabase/functions/copernicus-data/index.ts",
    "supabase/functions/baseline-alerts/index.ts",
    "supabase/functions/scheduled-ingestion/index.ts",
  ])("sends no CORS headers from internal server-to-server entrypoint %s", (path) => {
    const source = readSource(path);
    expect(source).not.toContain("Access-Control-Allow-Origin");
    expect(source).toContain("createInternalJobRequestHandler");
  });

  it("keeps BE-4/BE-5 available to the scheduled internal HTTP caller without browser CORS", () => {
    const invoker = readSource("supabase/functions/scheduled-ingestion/edge-invoker.ts");
    expect(invoker).toContain("method: \"POST\"");
    expect(invoker).toContain("apikey: options.gatewayKey");
    expect(invoker).toContain("INTERNAL_JOB_SECRET_HEADER");
    expect(invoker).toContain("BE4_FUNCTION_NAME");
    expect(invoker).toContain("BE5_FUNCTION_NAME");
    for (const path of [
      "supabase/functions/copernicus-data/index.ts",
      "supabase/functions/baseline-alerts/index.ts",
    ]) {
      expect(readSource(path)).toContain("boundaryHeaders");
    }
  });

  it("notifies and redacts an unexpected boundary exception instead of echoing it", () => {
    const source = readSource("supabase/functions/scheduled-ingestion/index.ts");
    // The exception must reach the notifier and the response must be redacted.
    expect(source).toContain("reportUnexpectedBoundaryFailure");
    expect(source).toContain("redactSecrets(");
    // The raw error message must never be returned as-is.
    expect(source).not.toMatch(/error:\s*error\.message/);
  });

  it("omits CORS headers when the boundary is configured without them", () => {
    const response = jsonResponse({}, { ok: true });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(response.headers.get("Content-Type")).toBe("application/json");
  });

  it("retains OPTIONS no-work behavior without CORS headers", async () => {
    const { handler, calls } = buildBoundary({ serverSecret: SECRET, corsHeaders: {} });
    const response = await handler(request("OPTIONS"));
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("can remain callable server-to-server without advertising browser CORS", async () => {
    const { handler } = buildBoundary({ serverSecret: SECRET, corsHeaders: {} });
    const response = await handler(request("POST", { [INTERNAL_JOB_SECRET_HEADER]: SECRET }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("supports required headers from an explicitly configured boundary", () => {
    const response = jsonResponse({ "Access-Control-Allow-Origin": "*" }, { ok: true });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });
});
