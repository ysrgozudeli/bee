import { defineConfig } from "vitest/config";

/** Runs against your real models (Ollama / LAN). `npm run test:it` */
export default defineConfig({
  test: {
    include: ["test/integration/**/*.test.ts"],
    testTimeout: 600_000,
    hookTimeout: 60_000,
  },
});
