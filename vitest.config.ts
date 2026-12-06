import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@core": r("./src/core"),
      "@infra": r("./src/infra"),
      "@supervisor": r("./src/supervisor"),
      "@": r("."),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Integration tests each get their own SQLite file; keep them serial by default.
    fileParallelism: false,
  },
});