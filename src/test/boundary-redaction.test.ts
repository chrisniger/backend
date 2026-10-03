import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { redactBoundaryMessage, safeBoundaryError } from "../../supabase/functions/_shared/redaction";

const secretShapedMessages = [
  "SUPABASE_SERVICE_ROLE_KEY=service-role-value",
  "COPERNICUS_CLIENT_SECRET=copernicus-secret-value",
  "BLUE_SENTINEL_INTERNAL_JOB_SECRET=internal-job-value",
  "Authorization: Bearer bearer-token-value",
  "apikey=api-key-value",
  "SUPABASE_SERVICE_ROLE_KEY=",
];

describe("privileged boundary redaction", () => {
  it("removes all named credential forms", () => {
    const redacted = redactBoundaryMessage(secretShapedMessages.join("\n"));
    for (const value of [
      "service-role-value",
      "copernicus-secret-value",
      "internal-job-value",
      "Authorization:",
      "bearer-token-value",
      "api-key-value",
    ]) expect(redacted).not.toContain(value);
    expect(redacted).toContain("[redacted authorization header]");
    expect(redacted).toContain("SUPABASE_SERVICE_ROLE_KEY=[redacted]");
    expect(redacted).toContain("COPERNICUS_CLIENT_SECRET=[redacted]");
    expect(redacted).toContain("BLUE_SENTINEL_INTERNAL_JOB_SECRET=[redacted]");
    expect(redacted).toContain("apikey=[redacted]");
    expect(redacted).toContain("SUPABASE_SERVICE_ROLE_KEY=[redacted]");
  });

  it("returns only a safe category and sanitized, bounded message", () => {
    const result = safeBoundaryError(new Error(secretShapedMessages.join("\n")));
    expect(result.category).toBe("Error");
    expect(result.message.length).toBeLessThanOrEqual(500);
    expect(result.message).not.toContain("service-role-value");
    expect(result.message).not.toContain("copernicus-secret-value");
    expect(result.message).not.toContain("internal-job-value");
    expect(result.message).not.toContain("Authorization:");
    expect(result.message).not.toContain("api-key-value");
  });

  it.each([
    "supabase/functions/copernicus-data/index.ts",
    "supabase/functions/baseline-alerts/index.ts",
  ])("routes %s logs and catch responses through redaction", (file) => {
    const source = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
    expect(source).toContain("safeBoundaryError(error)");
    expect(source).toContain("console.error");
    expect(source).toMatch(/jsonResponse\(boundaryHeaders,\s*\{\s*error: safeError\.message/);
    expect(source).not.toMatch(/console\.(?:error|warn).*error\.message/);
  });
});
