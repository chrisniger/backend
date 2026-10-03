const AUTHORIZATION_HEADER = /Authorization\s*:\s*[^\r\n]*/gi;
const BEARER_TOKEN = /Bearer\s+[^\s,;"']+/gi;
const SECRET_ASSIGNMENT =
  /((?:SUPABASE_SERVICE_ROLE_KEY|COPERNICUS_CLIENT_SECRET|BLUE_SENTINEL_INTERNAL_JOB_SECRET|CLIENT_SECRET|SERVICE_ROLE|INTERNAL_JOB_SECRET|ACCESS_TOKEN|APIKEY)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&,;"']*)/gi;

/** Remove common credential-shaped substrings and bound an untrusted message. */
export function redactBoundaryMessage(message: string): string {
  return message
    .replace(AUTHORIZATION_HEADER, "[redacted authorization header]")
    .replace(BEARER_TOKEN, "Bearer [redacted]")
    .replace(SECRET_ASSIGNMENT, "$1[redacted]")
    .slice(0, 500);
}

/** Safe boundary diagnostic: retain only a simple error category and redacted text. */
export function safeBoundaryError(error: unknown): { category: string; message: string } {
  if (!(error instanceof Error)) return { category: "UnknownError", message: "Request failed" };
  const safeNames = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "URIError", "EvalError"]);
  const category = safeNames.has(error.name) ? error.name : "Error";
  return { category, message: redactBoundaryMessage(error.message || "Request failed") };
}
