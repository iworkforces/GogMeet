import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PERF_TRACES,
  fakePackagedApp,
  perfTestFolder,
  runPerfScript,
} from "../helpers/perf-script.js";
import { checkProbe } from "../../scripts/performance/run-native-lab.mjs";

const MAC = "darwin";
const receipt = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  status: "rejected",
  reason: "cv",
  productChange: "none",
  nativeExecuted: true,
  ...fields,
});
const blocked = (fields: Record<string, unknown> = {}): Record<string, unknown> =>
  receipt({
    status: "blocked",
    reason: "native-runner-unavailable",
    nativeExecuted: false,
    ...fields,
  });

describe("native lab receipt check", () => {
  const check = (content: unknown, exitCode = 0, probe = {}): string[] =>
    checkProbe({
      probe: { name: "tray", ...probe },
      exitCode,
      receiptText: content === undefined ? null : JSON.stringify(content),
      platform: MAC,
    });

  it.each([
    ["kept", receipt({ status: "retained", reason: "thresholds-met" })],
    ["rejected by a threshold", receipt()],
    [
      "startup, whose entry for the other system is blocked",
      [receipt({ artifactPlatform: "darwin" }), blocked({ artifactPlatform: "win32" })],
    ],
  ])("accepts a native measurement: %s", (_case, content) => {
    expect(check(content)).toEqual([]);
  });

  it("names a missing or unreadable receipt", () => {
    expect(check(undefined)).toEqual(["no receipt"]);
    expect(
      checkProbe({ probe: { name: "tray" }, exitCode: 0, receiptText: "{", platform: MAC }),
    ).toEqual(["unreadable receipt"]);
  });

  it("rejects any product change", () => {
    expect(check(receipt({ productChange: "tray" }))).toEqual(["productChange is not none"]);
    expect(check(receipt({ productChange: undefined }))).toEqual(["productChange is not none"]);
  });

  it.each([
    ["a single receipt", blocked()],
    ["the entry of this system", [blocked({ artifactPlatform: "darwin" })]],
  ])("rejects an unexpected blocked: %s", (_case, content) => {
    expect(check(content)).toEqual(["unexpected blocked: native-runner-unavailable"]);
  });

  it("rejects receipts without any native measurement", () => {
    expect(check(receipt({ nativeExecuted: false }))).toEqual(["nothing was measured natively"]);
    expect(check([blocked({ artifactPlatform: "win32" })])).toEqual([
      "nothing was measured natively",
    ]);
  });

  it("gives the reason of a failed probe", () => {
    expect(check(receipt({ reason: "missing-terminal" }), 1)).toEqual([
      "exit code 1: missing-terminal",
    ]);
    expect(check(undefined, 1)).toEqual(["exit code 1", "no receipt"]);
  });

  it("expects the arm64 storage check on x64 to be blocked and nothing else", () => {
    const arm64 = { expectBlocked: true };
    expect(check(blocked(), 0, arm64)).toEqual([]);
    expect(check(receipt(), 0, arm64)).toEqual(["expected blocked, got rejected"]);
    expect(check(receipt({ status: "retained" }), 0, arm64)).toEqual([
      "expected blocked, got retained",
    ]);
  });
});

/** The lab knows the probes of macOS and Windows; a stand-in app needs a POSIX system. */
describe.skipIf(process.platform !== "darwin")("native lab run", () => {
  function runLab(traces: string, env: Record<string, string> = {}) {
    const folder = perfTestFolder();
    const summaryFile = join(folder, "summary.md");
    const out = join(folder, "out");
    const run = runPerfScript("run-native-lab.mjs", {
      args: ["--output-dir", out],
      env: {
        GOGMEET_APP_PATH: fakePackagedApp(),
        FAKE_PROBE_TRACES: traces,
        GITHUB_STEP_SUMMARY: summaryFile,
        ...env,
      },
    });
    const receiptOf = (probe: string): { nativeExecuted?: boolean; reason?: string } =>
      [JSON.parse(readFileSync(join(out, probe, "receipt.json"), "utf8"))].flat()[0];
    return { run, receiptOf, summary: readFileSync(summaryFile, "utf8") };
  }

  it("still measures tray and alert after a failed startup probe, and fails at the end", () => {
    const traces = perfTestFolder();
    for (const mode of ["tray", "alert"]) {
      copyFileSync(join(PERF_TRACES, `${mode}.jsonl`), join(traces, `${mode}.jsonl`));
    }
    const { run, receiptOf, summary } = runLab(traces);
    expect(run.status).toBe(1);
    expect(receiptOf("startup")).toMatchObject({ status: "rejected", reason: "crash" });
    expect(receiptOf("tray").nativeExecuted).toBe(true);
    expect(receiptOf("alert").nativeExecuted).toBe(true);
    expect(summary).toContain("startup: exit code 1: crash");
    expect(summary).not.toMatch(/(tray|alert): exit code/);
    expect(run.stdout).toContain(summary);
  });

  it("succeeds when every probe left a native receipt", () => {
    const { run, summary } = runLab(PERF_TRACES);
    expect(run.status).toBe(0);
    for (const probe of ["startup", "tray", "alert"]) expect(summary).toContain(`- ok ${probe}`);
  });

  it("fails without an app instead of reporting blocked probes as a success", () => {
    const { run, summary } = runLab(PERF_TRACES, { GOGMEET_APP_PATH: "" });
    expect(run.status).toBe(1);
    expect(summary).toContain("unexpected blocked: native-runner-unavailable");
  });
});

/** `bash` from a plain Windows environment can be WSL, which sees other paths than the runner. */
describe.skipIf(process.platform === "win32").each([
  ["native-macos", "Resolve app binary", "dist/mac-arm64/GogMeet.app/Contents/MacOS/GogMeet"],
  ["native-windows", "Resolve Windows binary", "dist/win-unpacked/GogMeet.exe"],
])("%s: the app after a successful package step", (job, step, binary) => {
  function resolveApp(cwd: string) {
    const workflow = readFileSync(
      new URL("../../.github/workflows/measurement.yml", import.meta.url),
      "utf8",
    );
    const steps = workflow.split(`\n  ${job}:\n`)[1]?.split(/^      - name: /m) ?? [];
    const script = steps
      .find((text) => text.startsWith(`${step}\n`))
      ?.match(/^        run: \|\n((?: {10}.*\n|\n)*)/m)?.[1]
      ?.replace(/^ {10}/gm, "");
    if (script === undefined) throw new Error(`no step ${step} in ${job}`);
    const output = join(cwd, "github-output");
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", script], {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env["PATH"], GITHUB_OUTPUT: "github-output" },
    });
    return { result, output: readFileSync(output, "utf8") };
  }

  it("fails the job with a message when it is missing", () => {
    const { result, output } = resolveApp(perfTestFolder());
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("::error::");
    expect(output).toBe("");
  });

  it("is handed to the probes when it is there", () => {
    const cwd = perfTestFolder();
    mkdirSync(join(cwd, binary, ".."), { recursive: true });
    writeFileSync(join(cwd, binary), "#!/bin/sh\n");
    chmodSync(join(cwd, binary), 0o755);
    const { result, output } = resolveApp(cwd);
    expect(result.status).toBe(0);
    expect(output).toBe(`bin=${binary}\n`);
  });
});