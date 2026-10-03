/**
 * Shared internal-job HTTP boundary.
 *
 * Every privileged Edge entrypoint (`copernicus-data`, `baseline-alerts`,
 * `scheduled-ingestion`) must apply the identical, fail-closed internal-job
 * check before any credential is read or any privileged work runs. Keeping the
 * method guard, secret extraction and authorization in one place means the
 * three entrypoints cannot drift, and it makes the request→response wiring
 * itself testable in Node (audit F-05), without importing a Deno entrypoint.
 *
 * Runtime-neutral on purpose: it takes a `Request`, a secret reader and a
 * handler callback, and never touches `Deno`, a Supabase client or a table.
 */

import { authorizeInternalJob, extractInternalJobSecret } from "./security.ts";

/** Context handed to the authorized handler. */
export interface InternalJobContext {
  /**
   * The validated server-side internal-job secret. Authorization has already
   * proven it to be non-empty, so a handler may use it to sign downstream job
   * calls without re-reading the environment.
   */
  internalJobSecret: string;
}

export interface InternalJobBoundaryOptions {
  /** Log prefix for rejections, e.g. `"[BE-4]"`. */
  label: string;
  /**
   * Response headers added to every JSON response. Pass `{}` for a
   * server-to-server boundary that no browser is allowed to call.
   */
  corsHeaders: Record<string, string>;
  /** Reads the deployed secret. `undefined`/blank fails closed (`500`). */
  readServerSecret: () => string | undefined;
  /** Runs the privileged work once the request is authorized. */
  handle: (req: Request, context: InternalJobContext) => Promise<Response>;
}

/** JSON response carrying the boundary's headers. */
export function jsonResponse(
  corsHeaders: Record<string, string>,
  body: unknown,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/**
 * Builds the request handler for a privileged entrypoint.
 *
 * Order of checks, which is the security-relevant part:
 *
 * 1. `OPTIONS` short-circuits (no work, no auth);
 * 2. any non-`POST` method is rejected `405`;
 * 3. the presented secret is authorized against the configured one before the
 *    handler is ever invoked, so a rejected request cannot consume Copernicus
 *    quota or write to the database. Internal BE-4/BE-5/DO-3 callers need no
 *    browser CORS permission; OPTIONS remains a no-work runtime preflight.
 */
export function createInternalJobRequestHandler(
  options: InternalJobBoundaryOptions,
): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: options.corsHeaders });
    }

    if (req.method !== "POST") {
      return jsonResponse(options.corsHeaders, { error: "Method not allowed" }, 405);
    }

    const configuredSecret = options.readServerSecret();

    // Explicit `=== false` comparison: this project typechecks without
    // `strictNullChecks`, where truthiness narrowing on a boolean-literal
    // discriminant is not applied.
    const auth = authorizeInternalJob(
      extractInternalJobSecret(req.headers),
      configuredSecret,
    );
    if (auth.authorized === false) {
      console.warn(`${options.label} rejected internal-job request`, {
        errorCode: auth.errorCode,
      });
      return jsonResponse(
        options.corsHeaders,
        { error: auth.message, errorCode: auth.errorCode },
        auth.status,
      );
    }

    // Non-empty: authorization above fails closed when it is unset.
    return options.handle(req, { internalJobSecret: (configuredSecret ?? "").trim() });
  };
}
