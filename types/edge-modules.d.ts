/*
 * Bridge for the Deno-only `npm:` import specifiers.
 *
 * Supabase Edge Functions resolve third-party packages through Deno's `npm:`
 * specifier, which the Node/TypeScript module resolver does not understand.
 * These declarations keep the Edge graph checked against the real runtime
 * surface instead of leaving the entrypoints out of the TypeScript check.
 *
 * `@supabase/supabase-js` is therefore a backend devDependency used for this
 * typecheck; the Edge runtime supplies the implementation at deploy time.
 */

/** Full supabase-js client used by the BE-4 PostgREST store. */
declare module "npm:@supabase/supabase-js@2" {
  export * from "@supabase/supabase-js";
}

/**
 * Standard Supabase Edge Function CORS response headers, provided by the Edge
 * runtime helper and spread into function responses.
 */
declare module "npm:@supabase/supabase-js@2/cors" {
  export const corsHeaders: Record<string, string>;
}
