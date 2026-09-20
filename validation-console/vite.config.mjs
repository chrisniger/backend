import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root: `${directory}public`,
  build: { outDir: `${directory}dist`, emptyOutDir: true },
});
