import { describe, expect, it } from "vitest";
import {
  canRunLiveDevTestWrites,
  projectRefFromSupabaseUrl,
} from "../../supabase/functions/_shared/security";

describe("live dev/test write guard", () => {
  const url = "https://abcdefghijklmnopqrst.supabase.co";

  it("requires the acknowledgement and an exact hosted project-ref match", () => {
    expect(canRunLiveDevTestWrites({
      BE_TEST_EXPECTED_PROJECT_REF: "abcdefghijklmnopqrst",
      ALLOW_LIVE_DEV_TEST_WRITES: "true",
    }, url)).toBe(true);
  });

  it("fails closed for missing acknowledgement, missing expected ref, or a mismatch", () => {
    expect(canRunLiveDevTestWrites({ BE_TEST_EXPECTED_PROJECT_REF: "abcdefghijklmnopqrst" }, url)).toBe(false);
    expect(canRunLiveDevTestWrites({ ALLOW_LIVE_DEV_TEST_WRITES: "true" }, url)).toBe(false);
    expect(canRunLiveDevTestWrites({
      BE_TEST_EXPECTED_PROJECT_REF: "zzzzzzzzzzzzzzzzzzzz",
      ALLOW_LIVE_DEV_TEST_WRITES: "true",
    }, url)).toBe(false);
  });

  it("accepts only a standard Supabase project URL", () => {
    expect(projectRefFromSupabaseUrl(url)).toBe("abcdefghijklmnopqrst");
    expect(projectRefFromSupabaseUrl("https://example.test")).toBeNull();
    expect(projectRefFromSupabaseUrl(undefined)).toBeNull();
  });
});
