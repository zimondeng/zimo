import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/evals/**/*.live.eval.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    testTimeout: 480_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    reporters: ["vitest-evals/reporter"],
  },
});
