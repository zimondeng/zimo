import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/evals/**/*.eval.ts"],
    exclude: ["src/evals/**/*.live.eval.ts", "**/node_modules/**", "**/dist/**"],
    testTimeout: 60_000,
    hookTimeout: 30_000,
    reporters: ["vitest-evals/reporter"],
  },
});
