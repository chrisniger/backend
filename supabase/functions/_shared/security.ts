/**
 * DO-3 internal-job authentication.
 *
 * The scheduled ingestion job must call the privileged BE-4/BE-5 boundaries
 * without being reachable as a public endpoint. This module is the single
 * place that decides whether a request carries the approved internal-job
 * secret, so BE-4 and BE-5 cannot disagree about the rule.
 *
 * Scope and terminology follow `docs/docs/DO-3_SCHEDULED_INGESTION.md` §3.2 and
 * the Validation Console contract (`docs/validation.md` §5): the secret lives
 * in `BLUE_SENTINEL_INTERNAL_JOB_SECRET`, stays server-side, and is checked
 * before any privileged work. Only `copernicus-data` and `baseline-alerts`
 * require it; the read-only `dashboard-api` deliberately does not.
 *
 * The module is runtime-neutral: it takes plain strings and a minimal header
 * reader rather than `Deno.env` or a concrete `Headers` implementation, so the
 * decision logic is unit-testable without the Edge runtime.
 */

/** Environment variable holding the approved internal-job secret. */
export const INTERNAL_JOB_SECRET_ENV = "BLUE_SENTINEL_INTERNAL_JOB_SECRET";

/**
 * Dedicated header the scheduler should use.
 *
 * A dedicated header keeps the secret separate from `Authorization`, which a
 * gateway or proxy may use for JWT/apikey verification. `Authorization: Bearer`
 * is still accepted for a direct scheduler call, because either transport ends
 * at the same constant-time comparison.
 */
export const INTERNAL_JOB_SECRET_HEADER = "x-blue-sentinel-job-secret";

export type InternalJobAuthErrorCode = "unauthorized" | "configuration";

export interface InternalJobAuthSuccess {
  readonly authorized: true;
}

export interface InternalJobAuthFailure {
  readonly authorized: false;
  /** `401` for a missing/invalid secret; `500` when the server secret is unset. */
  readonly status: 401 | 500;
  readonly errorCode: InternalJobAuthErrorCode;
  readonly message: string;
}

export type InternalJobAuthResult = InternalJobAuthSuccess | InternalJobAuthFailure;

/** Minimal header accessor, satisfied by the runtime `Headers` object. */
export interface HeaderReader {
  get(name: string): string | null;
}

/**
 * Compares two strings without leaking their contents through comparison
 * timing. The length is compared first but is not a secret: the job secret is
 * high-entropy, and an attacker learning its length does not help.
 */
export function constantTimeEquals(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);

  let mismatch = aBytes.length ^ bBytes.length;
  const length = Math.max(aBytes.length, bBytes.length);
  for (let index = 0; index < length; index += 1) {
    mismatch |= (aBytes[index] ?? 0) ^ (bBytes[index] ?? 0);
  }

  return mismatch === 0;
}

/**
 * Reads the presented secret from a request's headers.
 *
 * The dedicated header wins when both are present, so a gateway's JWT in
 * `Authorization` cannot mask the job secret. Blank values are treated as
 * absent rather than as an empty secret.
 */
export function extractInternalJobSecret(headers: HeaderReader): string | null {
  const direct = headers.get(INTERNAL_JOB_SECRET_HEADER);
  if (direct !== null && direct.trim().length > 0) return direct.trim();

  const authorization = headers.get("authorization");
  if (authorization === null) return null;

  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  if (match === null) return null;

  const value = match[1].trim();
  return value.length > 0 ? value : null;
}

/**
 * Decides whether a request may perform privileged internal work.
 *
 * Fail-closed in both directions:
 *
 * - an unset server secret is a configuration failure (`500`), never an
 *   implicit "auth disabled", so a misconfigured deployment cannot expose the
 *   ingestion boundary;
 * - a missing or wrong presented secret is `401`.
 *
 * The message is deliberately generic and never echoes the submitted value.
 */
export function authorizeInternalJob(
  providedSecret: string | null,
  expectedSecret: string | undefined,
): InternalJobAuthResult {
  const expected = expectedSecret?.trim();
  if (expected === undefined || expected.length === 0) {
    return {
      authorized: false,
      status: 500,
      errorCode: "configuration",
      message: "Internal job authentication is not configured",
    };
  }

  if (providedSecret === null) {
    return {
      authorized: false,
      status: 401,
      errorCode: "unauthorized",
      message: "Internal job authentication is required",
    };
  }

  if (!constantTimeEquals(providedSecret, expected)) {
    return {
      authorized: false,
      status: 401,
      errorCode: "unauthorized",
      message: "Invalid internal job authentication",
    };
  }

  return { authorized: true };
}
