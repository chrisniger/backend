import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    /*
     * Backend tests run in Node. The Supabase Edge entrypoints are not
     * imported by tests and are typechecked separately through
     * `tsconfig.edge.json`, so no jsdom/DOM environment is needed here.
     */
    environment: "node",
    globals: true,
    include: ["src/test/**/*.{test,spec}.ts"],
  },
});
