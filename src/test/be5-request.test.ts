import { describe, expect, it } from "vitest";
import { parseAlertRunRequest } from "../../supabase/functions/baseline-alerts/request";

const NOW = new Date("2026-10-02T02:30:00.000Z");

describe("BE-5 privileged request scope", () => {
  it("accepts the approved Vembanad / Sentinel-2 Phase 1 scope", () => {
    expect(parseAlertRunRequest({
      regionKey: "vembanad",
      sourceKey: "sentinel-2-l2a",
      evaluatedAt: "2026-10-01T12:00:00Z",
    }, NOW)).toMatchObject({
      regionKey: "vembanad",
      sourceKey: "sentinel-2-l2a",
      evaluatedAt: "2026-10-01T12:00:00.000Z",
    });
  });

  it("uses the approved scope for existing internal callers that omit scope", () => {
    expect(parseAlertRunRequest({}, NOW)).toMatchObject({
      regionKey: "vembanad",
      sourceKey: "sentinel-2-l2a",
      evaluatedAt: NOW.toISOString(),
    });
  });

  it("rejects unsupported region and source without echoing caller values", () => {
    expect(() => parseAlertRunRequest({ regionKey: "attacker-controlled" }, NOW)).toThrow(/regionKey is not supported/);
    expect(() => parseAlertRunRequest({ sourceKey: "attacker-controlled" }, NOW)).toThrow(/sourceKey is not supported/);
    try {
      parseAlertRunRequest({ regionKey: "attacker-controlled" }, NOW);
      throw new Error("expected unsupported region to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain("attacker-controlled");
    }
  });

  it("rejects invalid evaluatedAt and unsupported observation selectors", () => {
    expect(() => parseAlertRunRequest({ evaluatedAt: "not-a-date" }, NOW)).toThrow(/ISO-8601/);
    expect(() => parseAlertRunRequest({ observationIds: { unknown: "row-id" } }, NOW)).toThrow(/unsupported indicator/);
  });
});
