/*
 * Minimal Deno runtime shim.
 *
 * This declares only the Deno surface the Edge Function entrypoints use, so the
 * Edge graph can be typechecked in `tsconfig.edge.json` without requiring a
 * local Deno/`deno types` install. The authoritative declarations come from the
 * real Deno toolchain (`deno check`); this file is a local stand-in and must
 * stay limited to what the repository actually calls.
 */

/** Deno environment access, backed by the Supabase function secret store. */
declare const Deno: {
  /**
   * Registers the Edge Function request handler. Supabase invokes this at
   * deploy time; the handler owns the whole HTTP contract of the function.
   */
  serve(handler: (request: Request) => Response | Promise<Response>): void;

  /** Reads a server-only environment value. Returns undefined when unset. */
  env: {
    get(name: string): string | undefined;
  };
};
