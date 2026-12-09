import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@permitgraph/evaluator": fileURLToPath(new URL("../packages/evaluator/src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["test/**/*.e2e.test.ts"],
    environment: "node",
    // Starts PostgreSQL migrations, the seed, the built API and `next start` once for the run.
    globalSetup: ["src/servers.ts"],
    // One walkthrough, in order: later steps use what earlier ones created.
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
