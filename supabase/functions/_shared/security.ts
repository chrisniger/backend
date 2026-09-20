/** Shared guards for internal Edge Function entry points. */

export const INTERNAL_JOB_SECRET_HEADER = "x-blue-sentinel-internal-job-secret";
export const MAX_REQUEST_BODY_BYTES = 8 * 1024;

/**
 * Checks a server-configured secret without exposing it in errors or logs.
 * Internal write endpoints use this separate credential so a browser Supabase
 * token cannot invoke service-role work.
 */
export function isAuthorizedInternalRequest(request: Request, expectedSecret: string | undefined): boolean {
  if (!expectedSecret) return false;
  const supplied = request.headers.get(INTERNAL_JOB_SECRET_HEADER);
  if (!supplied || supplied.length !== expectedSecret.length) return false;

  let difference = 0;
  for (let index = 0; index < supplied.length; index += 1) {
    difference |= supplied.charCodeAt(index) ^ expectedSecret.charCodeAt(index);
  }
  return difference === 0;
}

/** Reads a small JSON body and rejects oversized or malformed input. */
export async function readBoundedJson(request: Request, maximumBytes = MAX_REQUEST_BODY_BYTES): Promise<unknown> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > maximumBytes)) {
    throw new Error("request body is too large");
  }

  if (!request.body) return {};
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maximumBytes) {
      await reader.cancel();
      throw new Error("request body is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  if (text.trim().length === 0) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("request body must be valid JSON");
  }
}

/** Extracts a Supabase project ref only from the standard hosted project URL. */
export function projectRefFromSupabaseUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const match = /^([a-z0-9]{20})\.supabase\.co$/i.exec(url.hostname);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Prevents opt-in live tests from creating data unless both the target and a
 * deliberate human acknowledgement are supplied by the environment.
 */
export function canRunLiveDevTestWrites(environment: Record<string, string | undefined>, url: string | undefined): boolean {
  const expectedRef = environment.BE_TEST_EXPECTED_PROJECT_REF;
  return environment.ALLOW_LIVE_DEV_TEST_WRITES === "true" &&
    Boolean(expectedRef) &&
    projectRefFromSupabaseUrl(url) === expectedRef;
}
