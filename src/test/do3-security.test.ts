/**
 * DO-3 internal-job authentication tests.
 *
 * The privileged BE-4/BE-5 boundaries can only be exercised through the Deno
 * HTTP entrypoint, so the decision logic lives in `_shared/security.ts` and is
 * verified directly here. These tests pin the fail-closed behavior: a missing
 * server secret, a missing presented secret and a wrong secret must each be
 * rejected before any privileged work.
 */

import { describe, expect, it } from "vitest";

import {
  authorizeInternalJob,
  constantTimeEquals,
  extractInternalJobSecret,
  INTERNAL_JOB_SECRET_HEADER,
  type HeaderReader,
  type InternalJobAuthFailure,
  type InternalJobAuthResult,
} from "../../supabase/functions/_shared/security";

const SECRET = "test-internal-job-secret-value";

function headers(entries: Record<string, string>): HeaderReader {
  const map = new Map(
    Object.entries(entries).map(([name, value]) => [name.toLowerCase(), value]),
  );
  return { get: (name) => map.get(name.toLowerCase()) ?? null };
}

/**
 * Asserts a rejection and returns it as a failure result.
 *
 * Uses an explicit `=== false` comparison because this project runs without
 * `strictNullChecks`, where truthiness narrowing on a boolean-literal
 * discriminant is not applied.
 */
function expectRejected(result: InternalJobAuthResult): InternalJobAuthFailure {
  expect(result.authorized).toBe(false);
  if (result.authorized === false) return result;
  throw new Error("expected an internal-job auth rejection");
}

describe("authorizeInternalJob", () => {
  it("fails closed when the server secret is not configured", () => {
    const result = expectRejected(authorizeInternalJob(SECRET, undefined));
    expect(result.status).toBe(500);
    expect(result.errorCode).toBe("configuration");
  });

  it("treats a whitespace-only server secret as unconfigured", () => {
    const result = expectRejected(authorizeInternalJob(SECRET, "   "));
    expect(result.status).toBe(500);
    expect(result.errorCode).toBe("configuration");
  });

  it("rejects a request that presents no secret", () => {
    const result = expectRejected(authorizeInternalJob(null, SECRET));
    expect(result.status).toBe(401);
    expect(result.errorCode).toBe("unauthorized");
  });

  it("rejects a wrong secret", () => {
    const result = expectRejected(authorizeInternalJob("not-the-secret", SECRET));
    expect(result.status).toBe(401);
    expect(result.errorCode).toBe("unauthorized");
  });

  it("accepts the correct secret", () => {
    expect(authorizeInternalJob(SECRET, SECRET)).toEqual({ authorized: true });
  });

  it("tolerates surrounding whitespace in the configured secret", () => {
    expect(authorizeInternalJob(SECRET, `  ${SECRET}  `)).toEqual({ authorized: true });
  });

  it("does not echo the submitted secret in a rejection message", () => {
    const result = expectRejected(authorizeInternalJob("leaked-value", SECRET));
    expect(result.message).not.toContain("leaked-value");
    expect(result.message).not.toContain(SECRET);
  });
});

describe("extractInternalJobSecret", () => {
  it("reads the dedicated internal-job header", () => {
    expect(extractInternalJobSecret(headers({ [INTERNAL_JOB_SECRET_HEADER]: SECRET }))).toBe(SECRET);
  });

  it("falls back to a bearer Authorization header", () => {
    expect(extractInternalJobSecret(headers({ authorization: `Bearer ${SECRET}` }))).toBe(SECRET);
  });

  it("prefers the dedicated header when both are present", () => {
    const reader = headers({
      [INTERNAL_JOB_SECRET_HEADER]: SECRET,
      authorization: "Bearer some-gateway-jwt",
    });
    expect(extractInternalJobSecret(reader)).toBe(SECRET);
  });

  it("ignores a blank dedicated header and falls back to Authorization", () => {
    const reader = headers({
      [INTERNAL_JOB_SECRET_HEADER]: "   ",
      authorization: `Bearer ${SECRET}`,
    });
    expect(extractInternalJobSecret(reader)).toBe(SECRET);
  });

  it("returns null when neither header is present", () => {
    expect(extractInternalJobSecret(headers({}))).toBeNull();
  });

  it("returns null for a non-bearer Authorization header", () => {
    expect(extractInternalJobSecret(headers({ authorization: "Basic abc" }))).toBeNull();
  });

  it("returns null for a blank bearer value", () => {
    expect(extractInternalJobSecret(headers({ authorization: "Bearer   " }))).toBeNull();
  });

  it("trims surrounding whitespace", () => {
    expect(extractInternalJobSecret(headers({ [INTERNAL_JOB_SECRET_HEADER]: `  ${SECRET} ` }))).toBe(
      SECRET,
    );
  });
});

describe("constantTimeEquals", () => {
  it("matches identical strings", () => {
    expect(constantTimeEquals(SECRET, SECRET)).toBe(true);
  });

  it("rejects different strings of equal length", () => {
    expect(constantTimeEquals("aaaaaaaa", "aaaaaaab")).toBe(false);
  });

  it("rejects strings of different length", () => {
    expect(constantTimeEquals("short", "much-longer-value")).toBe(false);
  });

  it("treats two empty strings as equal", () => {
    expect(constantTimeEquals("", "")).toBe(true);
  });
});
