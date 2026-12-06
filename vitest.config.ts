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
    // Integration tests each bootstrap a temp SQLite DB via `prisma migrate
    // deploy` (~5s on Windows), so allow generous headroom.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Integration tests each get their own SQLite file; keep them serial by default.
    fileParallelism: false,
  },
});