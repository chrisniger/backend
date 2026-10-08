/**
 * Copernicus Data Space client utilities for BE-4.
 *
 * This module owns provider authentication and HTTP behavior only. It has no
 * Supabase or database dependency, so it can be tested with mocked fetch calls.
 */

import { redactBoundaryMessage } from "../_shared/redaction.ts";
import {
  EVALSCRIPT,
  InvalidProviderResponseError,
  type ProcessApiResponse,
  validateStatsResponse,
} from "./processing.ts";

export const COPERNICUS_TOKEN_URL =
  "https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token";
export const COPERNICUS_STATS_URL = "https://sh.dataspace.copernicus.eu/api/v1/statistics";
export const DEFAULT_MAX_CLOUD_COVERAGE = 30;
export const DEFAULT_TIMEOUT_MS = 30_000;

export class CopernicusProviderError extends Error {
  readonly code: "configuration" | "authentication" | "http" | "timeout" | "invalid_response";
  readonly status?: number;

  constructor(
    code: CopernicusProviderError["code"],
    message: string,
    status?: number,
  ) {
    super(message);
    this.name = "CopernicusProviderError";
    this.code = code;
    this.status = status;
  }
}

export interface StatsRequestOptions {
  bbox: readonly [number, number, number, number];
  fromDate: string;
  toDate: string;
  aggregationInterval: string;
  maxCloudCoverage?: number;
}

export interface CopernicusClientOptions {
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

export function buildStatsPayload({
  bbox,
  fromDate,
  toDate,
  aggregationInterval,
  maxCloudCoverage = DEFAULT_MAX_CLOUD_COVERAGE,
}: StatsRequestOptions) {
  return {
    input: {
      bounds: {
        bbox,
        properties: { crs: "http://www.opengis.net/def/crs/EPSG/0/4326" },
      },
      data: [
        {
          type: "sentinel-2-l2a",
          dataFilter: {
            timeRange: {
              from: `${fromDate}T00:00:00Z`,
              to: `${toDate}T23:59:59Z`,
            },
            maxCloudCoverage,
          },
        },
      ],
    },
    aggregation: {
      timeRange: {
        from: `${fromDate}T00:00:00Z`,
        to: `${toDate}T23:59:59Z`,
      },
      aggregationInterval: { of: aggregationInterval },
      evalscript: EVALSCRIPT,
      resx: 0.001,
      resy: 0.001,
    },
    calculations: {
      default: {
        statistics: { default: { percentiles: { k: [50] } } },
      },
    },
  };
}

function safeProviderMessage(message: string): string {
  return redactBoundaryMessage(message);
}

async function fetchWithTimeout(
  fetcher: typeof fetch,
  // Derived from `fetch` rather than hard-coded to the DOM-only `RequestInfo`
  // alias, so the module typechecks unchanged in both the browser/DOM graph and
  // the backend Node/Deno graphs, which declare different web-standard globals.
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetcher(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new CopernicusProviderError("timeout", "Copernicus request timed out");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function getAccessToken(
  clientId: string,
  clientSecret: string,
  options: CopernicusClientOptions = {},
): Promise<string> {
  if (!clientId || !clientSecret) {
    throw new CopernicusProviderError("configuration", "Copernicus credentials are not configured");
  }

  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetcher,
      COPERNICUS_TOKEN_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: clientId,
          client_secret: clientSecret,
        }),
      },
      timeoutMs,
    );
  } catch (error) {
    if (error instanceof CopernicusProviderError) throw error;
    throw new CopernicusProviderError("authentication", "Copernicus authentication request failed");
  }

  if (!response.ok) {
    throw new CopernicusProviderError(
      "authentication",
      `Copernicus authentication failed with HTTP ${response.status}`,
      response.status,
    );
  }

  const data = await response.json() as { access_token?: unknown };
  if (typeof data.access_token !== "string" || data.access_token.length === 0) {
    throw new CopernicusProviderError("authentication", "Copernicus authentication response did not contain an access token");
  }

  return data.access_token;
}

/** Payload sizes and status of one Statistics attempt, for BE-10 usage records. */
export interface StatsFetchMetrics {
  requestBytes: number;
  responseBytes: number;
  httpStatus: number;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * Issues the Statistics request and reports the payload sizes alongside the
 * validated response.
 *
 * BE-10 logs request/response bytes as a cost proxy because the API does not
 * expose a per-call cost. The body is read as text once so its length is known
 * before it is parsed; a 2XX with an unreadable or invalid body is reported as
 * `invalid_response`, which the budget guard treats as a possibly-billable
 * outcome rather than a free one.
 */
export async function fetchStatsWithMetrics(
  token: string,
  payload: object,
  options: CopernicusClientOptions = {},
): Promise<{ response: ProcessApiResponse; metrics: StatsFetchMetrics }> {
  if (!token) {
    throw new CopernicusProviderError("configuration", "Copernicus access token is required");
  }

  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const requestBody = JSON.stringify(payload);

  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetcher,
      COPERNICUS_STATS_URL,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: requestBody,
      },
      timeoutMs,
    );
  } catch (error) {
    if (error instanceof CopernicusProviderError) throw error;
    throw new CopernicusProviderError("http", "Copernicus Statistics request failed");
  }

  if (!response.ok) {
    throw new CopernicusProviderError(
      "http",
      `Copernicus Statistics request failed with HTTP ${response.status}`,
      response.status,
    );
  }

  let raw: string;
  try {
    raw = await response.text();
  } catch {
    throw new CopernicusProviderError("invalid_response", "Copernicus Statistics response could not be read");
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new CopernicusProviderError("invalid_response", "Copernicus Statistics response was not valid JSON");
  }

  try {
    const validated = validateStatsResponse(body);
    return {
      response: validated,
      metrics: {
        requestBytes: byteLength(requestBody),
        responseBytes: byteLength(raw),
        httpStatus: response.status,
      },
    };
  } catch (error) {
    if (error instanceof InvalidProviderResponseError) {
      throw new CopernicusProviderError("invalid_response", safeProviderMessage(error.message));
    }
    throw error;
  }
}

/** Validated Statistics response only; retained for the existing BE-4 callers. */
export async function fetchStats(
  token: string,
  payload: object,
  options: CopernicusClientOptions = {},
): Promise<ProcessApiResponse> {
  return (await fetchStatsWithMetrics(token, payload, options)).response;
}

export function logProviderError(error: unknown): void {
  if (error instanceof CopernicusProviderError) {
    console.error("[Copernicus] provider request failed", {
      category: error.code,
      message: safeProviderMessage(error.message),
    });
    return;
  }

  console.error("[Copernicus] unexpected provider error");
}
