/*
 * Backend ESLint configuration.
 *
 * Backend-only: there is no React, no JSX, and no browser code in this
 * repository. Runtime globals come from Node for the test/tooling pass; the
 * Deno global used by the Edge entrypoints is declared in
 * `types/deno.d.ts` and is intentionally not treated as a lint error.
 */
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules", "coverage"] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ["**/*.ts"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.node,
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": "off",
    },
  },
);
