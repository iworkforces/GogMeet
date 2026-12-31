import { defineConfig } from "vitest/config";

/**
 * Isolated bench config — not part of vitest.workspace.ts so normal CI / coverage
 * never runs microbenchmarks as product gates.
 */
export default defineConfig({
  test: {
    // `vitest bench` turns benchmarks on and selects files by this list, not by `test.include`.
    benchmark: { include: ["tests/bench/**/*.bench.ts"] },
    environment: "node",
    // Vitest picks a reporter without the result table when it detects an agent's shell.
    reporters: ["default"],
  },
});
