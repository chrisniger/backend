/**
 * BE-4 request parsing and boundary limits (audit F-12).
 *
 * BE-4 is reachable as a manual endpoint, so the documented date-span limit
 * must be enforced server-side rather than trusted to the caller. These tests
 * pin the accepted shape and the defense-in-depth bound, and keep it aligned
 * with the widest approved DO-3 window.
 */

import { describe, expect, it } from "vitest";

import {
  BE4_DEFAULT_LOOKBACK_DAYS,
  BE4_DEFAULT_MAX_CLOUD_COVERAGE,
  BE4_DEFAULT_PROCESSING_VERSION,
  BE4_APPROVED_PROCESSING_VERSIONS,
  BE4_APPROVED_AGGREGATION_INTERVAL,
  BE4_MAX_SPAN_DAYS,
  BE4_REGION_KEY,
  BE4_SOURCE_KEY,
  dateSpanDays,
  defaultIngestionRequest,
  isoDate,
  parseIngestionRequest,
} from "../../supabase/functions/copernicus-data/request";
import { VEMBANAD_BBOX } from "../../supabase/functions/copernicus-data/processing";
import { SCHEDULED_MAX_LOOKBACK_DAYS } from "../../supabase/functions/scheduled-ingestion/schedule";

const NOW = new Date("2026-09-29T02:30:00.000Z");

describe("BE-4 default request", () => {
  it("uses the confirmed seeded region, source and approved bounding box", () => {
    const request = defaultIngestionRequest(NOW);
    expect(request.regionKey).toBe(BE4_REGION_KEY);
    expect(request.sourceKey).toBe(BE4_SOURCE_KEY);
    expect(request.bbox).toBe(VEMBANAD_BBOX);
    expect(request.aggregationInterval).toBe("P1D");
    expect(request.maxCloudCoverage).toBe(BE4_DEFAULT_MAX_CLOUD_COVERAGE);
  });

  it("spans the documented default window and is accepted by the parser", () => {
    const request = defaultIngestionRequest(NOW);
    expect(request.toDate).toBe("2026-09-29");
    expect(request.fromDate).toBe("2026-08-30");
    expect(dateSpanDays(request.fromDate, request.toDate)).toBe(BE4_MAX_SPAN_DAYS);
    // The shipped manual default must never be rejected by the boundary bound.
    expect(() => parseIngestionRequest({}, NOW)).not.toThrow();
  });

  it("keeps the server bound aligned with the widest approved scheduled window", () => {
    expect(BE4_MAX_SPAN_DAYS).toBe(SCHEDULED_MAX_LOOKBACK_DAYS);
    expect(BE4_DEFAULT_LOOKBACK_DAYS).toBeLessThanOrEqual(BE4_MAX_SPAN_DAYS);
  });

  it("formats an instant as a UTC calendar date", () => {
    expect(isoDate(new Date("2026-09-29T23:59:59.999Z"))).toBe("2026-09-29");
    expect(isoDate(new Date("2026-09-30T00:00:00.000Z"))).toBe("2026-09-30");
  });
});

describe("BE-4 request parsing", () => {
  it("accepts explicit overrides for the caller-visible fields within approved scope", () => {
    const request = parseIngestionRequest(
      {
        regionKey: "vembanad",
        sourceKey: "sentinel-2-l2a",
        fromDate: "2026-09-01",
        toDate: "2026-09-01",
        aggregationInterval: "P1D",
        maxCloudCoverage: 12.5,
        processingVersion: "do-3-scheduled-v1",
      },
      NOW,
    );

    expect(request).toMatchObject({
      regionKey: BE4_REGION_KEY,
      sourceKey: BE4_SOURCE_KEY,
      fromDate: "2026-09-01",
      toDate: "2026-09-01",
      aggregationInterval: BE4_APPROVED_AGGREGATION_INTERVAL,
      maxCloudCoverage: 12.5,
      processingVersion: "do-3-scheduled-v1",
    });
  });

  it("rejects unsupported Phase 1 region/source/aggregation and processing version", () => {
    expect(() => parseIngestionRequest({ regionKey: "other-region" }, NOW)).toThrow(/regionKey/);
    expect(() => parseIngestionRequest({ sourceKey: "other-source" }, NOW)).toThrow(/sourceKey/);
    expect(() => parseIngestionRequest({ aggregationInterval: "P1W" }, NOW)).toThrow(/aggregationInterval/);
    expect(() => parseIngestionRequest({ processingVersion: "unapproved-version" }, NOW)).toThrow(/processingVersion/);
    expect(() => parseIngestionRequest({ processingVersion: 7 }, NOW)).toThrow(/processingVersion/);
  });

  it("allows only the current BE-4 processing version values", () => {
    expect(BE4_APPROVED_PROCESSING_VERSIONS).toContain(BE4_DEFAULT_PROCESSING_VERSION);
    expect(() => parseIngestionRequest({ processingVersion: BE4_DEFAULT_PROCESSING_VERSION }, NOW)).not.toThrow();
  });

  it("rejects explicit null and non-string scope values rather than defaulting them", () => {
    expect(() => parseIngestionRequest({ regionKey: null }, NOW)).toThrow(/regionKey/);
    expect(() => parseIngestionRequest({ sourceKey: 1 }, NOW)).toThrow(/sourceKey/);
  });

  it("ignores a caller-supplied bounding box", () => {
    const request = parseIngestionRequest({ bbox: [0, 0, 1, 1] }, NOW);
    expect(request.bbox).toBe(VEMBANAD_BBOX);
  });

  it("falls back to the defaults for a non-object body", () => {
    expect(parseIngestionRequest(null, NOW)).toEqual(defaultIngestionRequest(NOW));
    expect(parseIngestionRequest("nope", NOW)).toEqual(defaultIngestionRequest(NOW));
  });

  it("accepts a single-day window and the exact maximum span", () => {
    expect(() =>
      parseIngestionRequest({ fromDate: "2026-09-29", toDate: "2026-09-29" }, NOW),
    ).not.toThrow();
    expect(() =>
      parseIngestionRequest({ fromDate: "2026-08-30", toDate: "2026-09-29" }, NOW),
    ).not.toThrow();
  });
});

describe("BE-4 boundary limits", () => {
  it("rejects a window wider than the approved maximum span", () => {
    expect(() =>
      parseIngestionRequest({ fromDate: "2026-08-29", toDate: "2026-09-29" }, NOW),
    ).toThrow(/at most 31 days inclusive/);
  });

  it("rejects a reversed window instead of silently normalising it", () => {
    expect(() =>
      parseIngestionRequest({ fromDate: "2026-09-29", toDate: "2026-09-01" }, NOW),
    ).toThrow(/must not be after/);
  });

  it("rejects malformed dates", () => {
    expect(() => parseIngestionRequest({ fromDate: "29-09-2026" }, NOW)).toThrow(
      /YYYY-MM-DD/,
    );
    expect(() =>
      parseIngestionRequest({ fromDate: "2026-02-31", toDate: "2026-03-01" }, NOW),
    ).toThrow(/not valid calendar dates/);
  });

  it("rejects a cloud-coverage value outside 0-100", () => {
    expect(() => parseIngestionRequest({ maxCloudCoverage: -1 }, NOW)).toThrow(
      /between 0 and 100/,
    );
    expect(() => parseIngestionRequest({ maxCloudCoverage: 101 }, NOW)).toThrow(
      /between 0 and 100/,
    );
    expect(() => parseIngestionRequest({ maxCloudCoverage: Number.NaN }, NOW)).toThrow(
      /between 0 and 100/,
    );
  });
});

describe("dateSpanDays", () => {
  it("counts an inclusive whole-day span", () => {
    expect(dateSpanDays("2026-09-01", "2026-09-01")).toBe(1);
    expect(dateSpanDays("2026-08-30", "2026-09-29")).toBe(31);
    expect(dateSpanDays("2026-09-29", "2026-09-01")).toBe(-27);
  });

  it("returns null for malformed input", () => {
    expect(dateSpanDays("not-a-date", "2026-09-01")).toBeNull();
    expect(dateSpanDays("2026-09-01", "2026-13-01")).toBeNull();
  });
});
