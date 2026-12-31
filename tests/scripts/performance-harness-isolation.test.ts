import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { perfTestFolder, runHarness, runPerfScript } from "../helpers/perf-script.js";

const HARNESSES = [
  ["measure-google-calendar.mjs", "gogmeet-performance/task-10-google-measurement"],
  ["measure-build-package.mjs", "gogmeet-performance/task-15-build-package-measurement"],
  ["measure-startup.mjs", "gogmeet-performance-stability-hardening/task-7-startup"],
  ["measure-tray.mjs", "gogmeet-performance-stability-hardening/task-8-tray"],
  ["measure-alert.mjs", "gogmeet-performance-stability-hardening/task-9-alert"],
  ["measure-safe-storage.mjs", "gogmeet-performance-stability-hardening/task-10-safe-storage"],
] as const;

describe.each(HARNESSES)("%s output folder", (script, defaultFolder) => {
  it("writes its receipt into --output-dir and nowhere else", () => {
    const cwd = perfTestFolder();
    const run = runHarness(script, { cwd });
    expect(run.status).toBe(0);
    expect(run.receiptText).toBe(run.stdout);
    expect(existsSync(join(cwd, ".omo"))).toBe(false);
  });

  it("keeps its default folder when run by hand", () => {
    const cwd = perfTestFolder();
    const run = runPerfScript(script, { cwd });
    expect(run.status).toBe(0);
    const receipt = join(cwd, ".omo/evidence", defaultFolder, "receipt.json");
    expect(readFileSync(receipt, "utf8")).toBe(run.stdout);
  });
});

describe("harness child environment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps the token, the app path and the build switch of the parent out of the child", () => {
    vi.stubEnv("GOGMEET_GOOGLE_BENCH_TOKEN", "fake-parent-token");
    vi.stubEnv("GOGMEET_APP_PATH", process.execPath);
    vi.stubEnv("GOGMEET_PERF_RUN_BUILD", "1");
    const dump = join(perfTestFolder(), "dump-env.mjs");
    writeFileSync(dump, "console.error(JSON.stringify(process.env));\n");

    const run = runHarness("measure-google-calendar.mjs", {
      nodeArgs: ["--import", pathToFileURL(dump).href],
    });

    const childEnv: Record<string, string> = JSON.parse(run.stderr);
    expect(Object.keys(childEnv).filter((name) => name.startsWith("GOGMEET_"))).toEqual([]);
    expect(run.stderr).not.toContain("fake-parent-token");
    expect(JSON.parse(run.receiptText).reason).toBe("missing-bench-credential-env");
  });
});