import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

const SCRIPT_DIR = join(import.meta.dirname, "../../scripts/performance");

/** What a child needs to start at all. Everything else in the developer's shell stays out. */
const INHERITED_ENV = ["PATH", "PATHEXT", "SystemRoot"] as const;

export interface PerfScriptOptions {
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
  /** Defaults to the temporary folder, so a default output path cannot reach real receipts. */
  readonly cwd?: string;
  /** Options for node itself, e.g. `--import` of a fake transport. */
  readonly nodeArgs?: readonly string[];
}

export interface PerfScriptRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Temporary folder for one test, removed when the test ends however it ends. */
export function perfTestFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), "gogmeet-perf-test-"));
  onTestFinished(() => {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return folder;
}

/** Run a file of `scripts/performance/` as a real child with a small fixed environment. */
export function runPerfScript(script: string, options: PerfScriptOptions = {}): PerfScriptRun {
  const root = perfTestFolder();
  const childTmp = join(root, "tmp");
  mkdirSync(childTmp);
  const env: Record<string, string> = { HOME: root, USERPROFILE: root };
  for (const name of INHERITED_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, { TMPDIR: childTmp, TMP: childTmp, TEMP: childTmp }, options.env);

  const result = spawnSync(
    process.execPath,
    [...(options.nodeArgs ?? []), join(SCRIPT_DIR, script), ...(options.args ?? [])],
    {
      cwd: options.cwd ?? root,
      encoding: "utf8",
      env,
      input: options.input ?? "",
      killSignal: "SIGKILL",
      timeout: 60_000,
    },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Run a measurement harness into its own output folder. */
export function runHarness(
  script: string,
  options: PerfScriptOptions = {},
): PerfScriptRun & { readonly outputDir: string; readonly receiptText: string } {
  const outputDir = join(perfTestFolder(), "out");
  const run = runPerfScript(script, {
    ...options,
    args: ["--output-dir", outputDir, ...(options.args ?? [])],
  });
  return { ...run, outputDir, receiptText: readFileSync(join(outputDir, "receipt.json"), "utf8") };
}

/** Stand-in for the packaged app; `FAKE_PROBE` says how it behaves. */
export const FAKE_APP: string = join(import.meta.dirname, "fake-probe-app.mjs");

/**
 * One trace per probe mode. Startup, tray and alert are what the packaged macOS app wrote; the
 * storage probe needs Windows, so its trace has the same shape and made-up durations.
 */
export const PERF_TRACES: string = join(import.meta.dirname, "../scripts/fixtures/perf-trace");

/** Single executable for `GOGMEET_APP_PATH`, which takes no arguments. Not for Windows. */
export function fakePackagedApp(): string {
  const path = join(perfTestFolder(), "GogMeet");
  writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_APP}' "$@"\n`, {
    mode: 0o755,
  });
  return path;
}
