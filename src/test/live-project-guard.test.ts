import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  APPROVED_DEV_TEST_PROJECT_REF,
  assertApprovedDevTestTarget,
  extractSupabaseProjectRef,
  isLiveWriteOptedIn,
} from "./live-project-guard";

const urlFor = (ref: string) => `https://${ref}.supabase.co`;

describe("guarded live-suite project target", () => {
  it("accepts only an explicit matching approved dev/test ref", () => {
    expect(assertApprovedDevTestTarget({
      url: urlFor(APPROVED_DEV_TEST_PROJECT_REF),
      expectedProjectRef: APPROVED_DEV_TEST_PROJECT_REF,
      suiteName: "test suite",
    })).toBe(APPROVED_DEV_TEST_PROJECT_REF);
  });

  it("rejects a missing expected project ref", () => {
    expect(() => assertApprovedDevTestTarget({
      url: urlFor(APPROVED_DEV_TEST_PROJECT_REF),
      expectedProjectRef: undefined,
      suiteName: "test suite",
    })).toThrow(/explicit expected dev\/test project ref/);
  });

  it("rejects an expected ref that is not the approved dev/test project", () => {
    expect(() => assertApprovedDevTestTarget({
      url: urlFor("aaaaaaaaaaaaaaaaaaaa"),
      expectedProjectRef: "aaaaaaaaaaaaaaaaaaaa",
      suiteName: "test suite",
    })).toThrow(/not the approved dev\/test project/);
  });

  it("rejects a URL pointing to another project", () => {
    expect(() => assertApprovedDevTestTarget({
      url: urlFor("aaaaaaaaaaaaaaaaaaaa"),
      expectedProjectRef: APPROVED_DEV_TEST_PROJECT_REF,
      suiteName: "test suite",
    })).toThrow(/does not match/);
  });

  it("rejects malformed and non-canonical project URLs", () => {
    expect(extractSupabaseProjectRef("not a URL")).toBeNull();
    expect(extractSupabaseProjectRef("http://wgbdrverontxeqnaspcn.supabase.co")).toBeNull();
    expect(() => assertApprovedDevTestTarget({
      url: "https://supabase.example.test",
      expectedProjectRef: APPROVED_DEV_TEST_PROJECT_REF,
      suiteName: "test suite",
    })).toThrow(/malformed/);
  });

  it("does not opt in when the live-write flag is missing or malformed", () => {
    expect(isLiveWriteOptedIn(undefined)).toBe(false);
    expect(isLiveWriteOptedIn("true")).toBe(false);
    expect(isLiveWriteOptedIn("1")).toBe(true);
  });

  it.each([
    ["src/test/copernicus-live-preflight.test.ts", "BE4_LIVE_PREFLIGHT", "BE4_LIVE_EXPECTED_PROJECT_REF"],
    ["src/test/be5-live-integration.test.ts", "BE5_LIVE_INTEGRATION", "BE5_LIVE_EXPECTED_PROJECT_REF"],
  ])("checks %s target before privileged client construction", (path, flag, expectedRef) => {
    const source = readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
    expect(source).toContain(flag);
    expect(source).toContain(expectedRef);
    expect(source).toContain("assertApprovedDevTestTarget");
    expect(source.indexOf("assertApprovedDevTestTarget")).toBeLessThan(source.indexOf("createClient("));
  });
});
