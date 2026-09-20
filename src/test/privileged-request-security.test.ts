import { describe, expect, it } from "vitest";
import { parseIngestionRequest } from "../../supabase/functions/copernicus-data/request-validation";
import { parseAlertRunRequest } from "../../supabase/functions/baseline-alerts/request-validation";
import {
  INTERNAL_JOB_SECRET_HEADER,
  isAuthorizedInternalRequest,
  readBoundedJson,
} from "../../supabase/functions/_shared/security";

describe("privileged request guards", () => {
  it("rejects an absent or incorrect internal secret", () => {
    expect(isAuthorizedInternalRequest(new Request("https://local.test"), "server-secret")).toBe(false);
    expect(isAuthorizedInternalRequest(new Request("https://local.test", { headers: { [INTERNAL_JOB_SECRET_HEADER]: "wrong-secret" } }), "server-secret")).toBe(false);
  });

  it("accepts the configured internal secret", () => {
    expect(isAuthorizedInternalRequest(new Request("https://local.test", { headers: { [INTERNAL_JOB_SECRET_HEADER]: "server-secret" } }), "server-secret")).toBe(true);
  });

  it("rejects oversized request bodies", async () => {
    await expect(readBoundedJson(new Request("https://local.test", { method: "POST", body: "x".repeat(32) }), 16)).rejects.toThrow("too large");
  });

  it("enforces the BE-4 configured region, source, range, and aggregation", () => {
    const now = new Date("2026-01-31T00:00:00Z");
    expect(() => parseIngestionRequest({ regionKey: "other" }, now)).toThrow("configured Phase 1 scope");
    expect(() => parseIngestionRequest({ sourceKey: "other" }, now)).toThrow("configured Phase 1 scope");
    expect(() => parseIngestionRequest({ fromDate: "2026-01-01", toDate: "2026-02-01" }, now)).toThrow("must not exceed");
    expect(() => parseIngestionRequest({ aggregationInterval: "P1M" }, now)).toThrow("aggregationInterval");
    expect(() => parseIngestionRequest([], now)).toThrow("JSON object");
    expect(parseIngestionRequest({ fromDate: "2026-01-01", toDate: "2026-01-31", aggregationInterval: "P1D" }, now)).toMatchObject({ regionKey: "vembanad", sourceKey: "sentinel-2-l2a" });
  });

  it("enforces BE-5 scope and UUID-shaped explicit observation ids", () => {
    expect(() => parseAlertRunRequest({ regionKey: "other" })).toThrow("configured Phase 1 scope");
    expect(() => parseAlertRunRequest({ sourceKey: "other" })).toThrow("configured Phase 1 scope");
    expect(() => parseAlertRunRequest({ observationIds: { chlorophyll: "not-a-uuid" } })).toThrow("must be a UUID");
    expect(() => parseAlertRunRequest([])).toThrow("JSON object");
    expect(parseAlertRunRequest({ observationIds: { chlorophyll: "00000000-0000-4000-8000-000000000001" } }).observationIds?.chlorophyll).toBe("00000000-0000-4000-8000-000000000001");
  });
});
