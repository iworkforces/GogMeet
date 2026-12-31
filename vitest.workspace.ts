import { defineConfig } from "vitest/config";

/**
 * Two platform-edge modules stay out of the coverage report (documented
 * exceptions: each has a dedicated suite; residual branches need real EventKit /
 * child_process timing). Track re-inclusion under coverage-platform-edge.
 */
const PLATFORM_EDGE_EXCLUDES = [
  "src/main/swift/calendar-watch-sidecar.ts",
  "src/main/calendar/providers/darwin-eventkit.ts",
] as const;

export default defineConfig({
  test: {
    passWithNoTests: true,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "html"],
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/*.d.ts",
        "src/**/*.css",
        "src/**/*.swift",
        "src/**/*.html",
        ...PLATFORM_EDGE_EXCLUDES,
      ],
      // Vitest reads coverage options from the root only, so every floor lives
      // here. The first four cover all files; each pattern is checked on its own.
      thresholds: {
        lines: 90,
        statements: 90,
        functions: 90,
        branches: 80,
        "src/main/**/*.ts": { lines: 90, statements: 90, functions: 90, branches: 80 },
        "src/main/application/**/*.ts": { lines: 80, statements: 80, functions: 80, branches: 70 },
        "src/shared/**/*.ts": { lines: 90, statements: 90, functions: 80, branches: 80 },
        // Just below the coverage of the day they were set. Other suites run domain code
        // too, so a lower floor would not notice when the domain loses a test file.
        "src/domain/**/*.ts": { lines: 97, statements: 97, functions: 96, branches: 96 },
        "src/renderer/**/*.ts": { lines: 97, statements: 95, functions: 97, branches: 90 },
      },
    },
    projects: [
      {
        test: {
          name: "main",
          environment: "node",
          include: ["tests/main/**/*.test.ts"],
          setupFiles: ["./tests/setup.main.ts"],
        },
      },
      {
        test: {
          name: "renderer",
          environment: "jsdom",
          include: ["tests/renderer/**/*.test.ts"],
          setupFiles: ["./tests/setup.as.ts"],
        },
      },
      {
        test: {
          name: "vertical",
          environment: "jsdom",
          include: ["tests/vertical/**/*.test.ts"],
          setupFiles: ["./tests/setup.as.ts"],
        },
      },
      {
        test: {
          name: "application",
          environment: "node",
          include: ["tests/application/**/*.test.ts"],
          setupFiles: ["./tests/setup.as.ts"],
        },
      },
      {
        test: {
          name: "domain",
          environment: "node",
          include: ["tests/domain/**/*.test.ts"],
          setupFiles: ["./tests/setup.as.ts"],
        },
      },
      {
        test: {
          name: "shared",
          environment: "node",
          include: ["tests/shared/**/*.test.ts"],
          setupFiles: ["./tests/setup.as.ts"],
        },
      },
      {
        test: {
          name: "scripts",
          environment: "node",
          include: ["tests/scripts/**/*.test.ts"],
          setupFiles: ["./tests/setup.as.ts"],
        },
      },
    ],
  },
});
