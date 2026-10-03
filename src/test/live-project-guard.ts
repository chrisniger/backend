/** Approved non-production Supabase target used by guarded live suites. */
export const APPROVED_DEV_TEST_PROJECT_REF = "wgbdrverontxeqnaspcn";

/** Live suites remain skipped unless the exact opt-in value is present. */
export function isLiveWriteOptedIn(value: string | undefined): boolean {
  return value === "1";
}

/** Parse only the canonical `<project-ref>.supabase.co` project URL form. */
export function extractSupabaseProjectRef(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") return null;
    const parts = parsed.hostname.toLowerCase().split(".");
    if (parts.length !== 3 || parts[1] !== "supabase" || parts[2] !== "co") return null;
    return /^[a-z0-9]{20}$/.test(parts[0] ?? "") ? parts[0] : null;
  } catch {
    return null;
  }
}

/**
 * Fail closed unless the explicit expected ref, approved dev/test ref and URL
 * host all match exactly. Call before constructing any privileged client.
 */
export function assertApprovedDevTestTarget(options: {
  url: string | undefined;
  expectedProjectRef: string | undefined;
  suiteName: string;
  approvedProjectRef?: string;
}): string {
  const approved = options.approvedProjectRef ?? APPROVED_DEV_TEST_PROJECT_REF;
  const expected = options.expectedProjectRef?.trim();
  if (!expected) throw new Error(`${options.suiteName} requires an explicit expected dev/test project ref`);
  if (expected !== approved) throw new Error(`${options.suiteName} expected project ref is not the approved dev/test project`);
  const actual = extractSupabaseProjectRef(options.url);
  if (!actual) throw new Error(`${options.suiteName} Supabase URL is malformed or not a canonical project URL`);
  if (actual !== expected) throw new Error(`${options.suiteName} refuses a Supabase project ref that does not match the expected dev/test ref`);
  return actual;
}
