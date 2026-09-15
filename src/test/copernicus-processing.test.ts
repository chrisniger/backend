import { describe, expect, it } from "vitest";
import {
  calculateNDCI,
  calculateNDTI,
  calculateNDWI,
  evaluateDataAvailability,
  extractPhase1Indicators,
  InvalidProviderResponseError,
  InvalidSatelliteValueError,
  validateStatsResponse,
} from "../../supabase/functions/copernicus-data/processing";
import {
  buildStatsPayload,
  COPERNICUS_STATS_URL,
  COPERNICUS_TOKEN_URL,
  CopernicusProviderError,
  fetchStats,
  getAccessToken,
} from "../../supabase/functions/copernicus-data/client";
import {
  createCopernicusIngestionProvider,
  runIngestion,
  safeIngestionLog,
} from "../../supabase/functions/copernicus-data/ingestion";
import type { IngestionRequest, IngestionResult } from "../../supabase/functions/copernicus-data/domain";
import {
  PersistenceNotConfiguredError,
  type IngestionPersistenceAdapter,
  type PersistenceRunHandle,
} from "../../supabase/functions/copernicus-data/persistence";

const usableResponse = {
  data: [
    {
      interval: { from: "2026-09-01T00:00:00Z", to: "2026-09-02T00:00:00Z" },
      outputs: {
        default: {
          bands: {
            B0: { stats: { mean: 0.2, sampleCount: 10 } },
            B1: { stats: { mean: 0.1, sampleCount: 10 } },
            B2: { stats: { mean: 0.4, sampleCount: 10 } },
            B3: { stats: { mean: 2000, sampleCount: 10 } },
            B4: { stats: { mean: 1.2, sampleCount: 10 } },
            B5: { stats: { mean: 0.8, sampleCount: 10 } },
          },
        },
      },
    },
  ],
};

const noPixelResponse = {
  data: [
    {
      interval: { from: "2026-09-01T00:00:00Z", to: "2026-09-02T00:00:00Z" },
      outputs: {
        default: {
          bands: {
            B0: { stats: { mean: 0, sampleCount: 0 } },
            B1: { stats: { mean: 0, sampleCount: 0 } },
            B2: { stats: { mean: 0, sampleCount: 0 } },
            B3: { stats: { mean: 0, sampleCount: 0 } },
            B4: { stats: { mean: 0, sampleCount: 0 } },
            B5: { stats: { mean: 0, sampleCount: 0 } },
          },
        },
      },
    },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("BE-4 Sentinel-2 processing", () => {
  it("calculates NDTI, NDCI, and NDWI using the existing formulas", () => {
    expect(calculateNDTI(0.6, 0.2)).toBeCloseTo(0.5);
    expect(calculateNDCI(0.5, 0.3)).toBeCloseTo(0.25);
    expect(calculateNDWI(0.6, 0.2)).toBeCloseTo(0.5);
  });

  it("rejects non-finite calculation inputs", () => {
    expect(() => calculateNDTI(Number.NaN, 0.2)).toThrow(InvalidSatelliteValueError);
    expect(() => calculateNDCI(0.5, Number.POSITIVE_INFINITY)).toThrow(InvalidSatelliteValueError);
    expect(() => calculateNDWI(0.6, Number.NaN)).toThrow(InvalidSatelliteValueError);
  });

  it("validates and extracts the Phase 1 indicators from a provider entry", () => {
    const response = validateStatsResponse(usableResponse);
    const availability = evaluateDataAvailability(response);

    expect(availability.usable).toBe(true);
    expect(extractPhase1Indicators(availability.entries[0])).toEqual({
      ndti: 0.2,
      ndci: 0.1,
      ndwi: 0.4,
      waterFraction: 0.8,
    });
  });

  it("classifies a successful response with no usable pixels without assigning a database status", () => {
    const response = validateStatsResponse(noPixelResponse);
    expect(evaluateDataAvailability(response)).toEqual({
      usable: false,
      reason: "no_usable_pixels",
      entries: [],
    });
  });

  it("rejects provider responses missing required statistics", () => {
    expect(() => validateStatsResponse({ data: [{ outputs: {} }] })).toThrow(InvalidProviderResponseError);
  });
});

function ingestionRequest(): IngestionRequest {
  return {
    // Confirmed BE-2 seeded region id.
    regionKey: "vembanad",
    sourceKey: "sentinel-2-l2a",
    bbox: [76.3, 9.48, 76.45, 9.65],
    fromDate: "2026-09-01",
    toDate: "2026-09-02",
    aggregationInterval: "P1D",
    maxCloudCoverage: 30,
  };
}

class MockPersistenceAdapter implements IngestionPersistenceAdapter {
  readonly completed: IngestionResult[] = [];
  readonly saved: Array<{ run: PersistenceRunHandle; count: number }> = [];

  async beginRun(): Promise<PersistenceRunHandle> {
    return { opaqueId: "test-run" };
  }

  async saveObservations(
    run: PersistenceRunHandle,
    observations: readonly unknown[],
  ) {
    this.saved.push({ run, count: observations.length });
    return { recordsCreated: observations.length, duplicatesSkipped: 0, unresolvedIndicators: [] };
  }

  async completeRun(run: PersistenceRunHandle, result: IngestionResult) {
    expect(run.opaqueId).toBe("test-run");
    this.completed.push(result);
  }
}

describe("BE-4 Copernicus client", () => {
  it("builds the existing Sentinel-2 Statistics request without schema dependencies", () => {
    const payload = buildStatsPayload({
      bbox: [76.3, 9.48, 76.45, 9.65],
      fromDate: "2026-09-01",
      toDate: "2026-09-02",
      aggregationInterval: "P1D",
    });

    expect(payload.input.data[0].type).toBe("sentinel-2-l2a");
    expect(payload.input.data[0].dataFilter.maxCloudCoverage).toBe(30);
    expect(payload.aggregation.aggregationInterval.of).toBe("P1D");
  });

  it("gets an access token from a mocked authentication response", async () => {
    const fetcher: typeof fetch = async (input) => {
      expect(input).toBe(COPERNICUS_TOKEN_URL);
      return jsonResponse({ access_token: "test-token" });
    };

    await expect(getAccessToken("client-id", "client-secret", { fetcher })).resolves.toBe("test-token");
  });

  it("does not expose provider credentials in authentication errors", async () => {
    const fetcher: typeof fetch = async () => jsonResponse({ error: "invalid_client" }, 401);

    await expect(getAccessToken("client-id", "client-secret", { fetcher })).rejects.toMatchObject({
      code: "authentication",
      status: 401,
    });
  });

  it("validates a mocked Statistics API response", async () => {
    const fetcher: typeof fetch = async (input, init) => {
      expect(input).toBe(COPERNICUS_STATS_URL);
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-token");
      return jsonResponse(usableResponse);
    };

    const result = await fetchStats("test-token", { test: true }, { fetcher });
    expect(result.data).toHaveLength(1);
  });

  it("returns a typed provider error for invalid Statistics JSON", async () => {
    const fetcher: typeof fetch = async () => new Response("not-json", { status: 200 });

    await expect(fetchStats("test-token", {}, { fetcher })).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("uses mocked authentication and Statistics responses at the provider boundary", async () => {
    const requests: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      requests.push(String(input));
      return String(input) === COPERNICUS_TOKEN_URL
        ? jsonResponse({ access_token: "test-token" })
        : jsonResponse(usableResponse);
    };

    const provider = createCopernicusIngestionProvider({
      clientId: "client-id",
      clientSecret: "client-secret",
      fetcher,
    });
    const result = await provider.fetchStatistics(ingestionRequest());

    expect(result.response).toEqual(usableResponse);
    expect(requests).toEqual([COPERNICUS_TOKEN_URL, COPERNICUS_STATS_URL]);
  });
});

describe("BE-4 schema-independent ingestion", () => {
  it("processes usable provider data and hands three Phase 1 observations to the adapter", async () => {
    const persistence = new MockPersistenceAdapter();
    const provider = { fetchStatistics: async () => ({ response: usableResponse }) };

    const result = await runIngestion(ingestionRequest(), provider, persistence);

    expect(result.status).toBe("success");
    expect(result.recordsProcessed).toBe(3);
    expect(result.observations.map((observation) => observation.indicator)).toEqual(["ndti", "ndci", "ndwi"]);
    expect(persistence.saved).toEqual([{ run: { opaqueId: "test-run" }, count: 3 }]);
    expect(persistence.completed[0]).toMatchObject({ status: "success", recordsProcessed: 3 });
    expect(result).toMatchObject({ unresolvedIndicators: [] });
  });

  it("completes a no-data result without passing fabricated observations to persistence", async () => {
    const persistence = new MockPersistenceAdapter();
    const provider = { fetchStatistics: async () => ({ response: noPixelResponse }) };

    const result = await runIngestion(ingestionRequest(), provider, persistence);

    expect(result).toMatchObject({ status: "no_data", noDataReason: "no_usable_pixels" });
    expect(persistence.saved).toHaveLength(0);
    expect(persistence.completed[0]).toMatchObject({ status: "no_data", observations: [] });
  });

  it("classifies provider failures and completes the run with a safe error category", async () => {
    const persistence = new MockPersistenceAdapter();
    const provider = {
      fetchStatistics: async () => {
        throw new CopernicusProviderError("authentication", "Copernicus authentication failed");
      },
    };

    const result = await runIngestion(ingestionRequest(), provider, persistence);

    expect(result).toMatchObject({
      status: "failed",
      failure: { category: "authentication" },
    });
    expect(persistence.completed[0]).toMatchObject({ status: "failed" });
  });

  it("does not use a persistence adapter before the confirmed schema is available", async () => {
    const adapter = new (class extends MockPersistenceAdapter {
      async beginRun(): Promise<PersistenceRunHandle> {
        throw new PersistenceNotConfiguredError();
      }
    })();
    const provider = {
      fetchStatistics: async () => ({ response: usableResponse }),
    };

    const result = await runIngestion(ingestionRequest(), provider, adapter);

    expect(result).toMatchObject({
      status: "failed",
      failure: { category: "persistence" },
    });
  });

  it("redacts credentials from provider failure messages", async () => {
    const persistence = new MockPersistenceAdapter();
    const provider = {
      fetchStatistics: async () => {
        throw new Error("Bearer secret-token client_secret=secret-value");
      },
    };

    const result = await runIngestion(ingestionRequest(), provider, persistence);

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.failure.message).not.toContain("secret-token");
      expect(result.failure.message).not.toContain("secret-value");
    }
  });

  it("exposes only non-secret fields in the structured ingestion log", () => {
    const log = safeIngestionLog({
      status: "failed",
      request: ingestionRequest(),
      observations: [],
      recordsProcessed: 0,
      failure: { category: "authentication", message: "token must not appear" },
    });

    expect(log).toEqual(expect.objectContaining({
      status: "failed",
      regionKey: "vembanad",
      errorCategory: "authentication",
    }));
    expect(JSON.stringify(log)).not.toContain("token must not appear");
  });
});
