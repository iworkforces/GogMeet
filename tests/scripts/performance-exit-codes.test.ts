import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  FAKE_APP,
  PERF_TRACES,
  fakePackagedApp,
  perfTestFolder,
  runHarness,
} from "../helpers/perf-script.js";
import { runProbe } from "../../scripts/performance/helpers/packaged-probe.mjs";
import {
  blocked,
  exitCodeForOutcome,
  protocolFailure,
  receiptOutcome,
} from "../../scripts/performance/helpers/stats.mjs";
import {
  evaluateAlertRetained,
  parseAlertTrace,
} from "../../scripts/performance/measure-alert.mjs";
import {
  evaluateSafeStorageRetained,
  parseSafeStorageTrace,
} from "../../scripts/performance/measure-safe-storage.mjs";
import { evaluateRetained, parseStartupTrace } from "../../scripts/performance/measure-startup.mjs";
import { evaluateTrayRetained, parseTrayTrace } from "../../scripts/performance/measure-tray.mjs";

type Mode = "startup" | "tray" | "alert" | "safe-storage";

const PARSERS = {
  startup: parseStartupTrace,
  tray: parseTrayTrace,
  alert: parseAlertTrace,
  "safe-storage": parseSafeStorageTrace,
};

function traceLines(mode: Mode): string[] {
  return readFileSync(join(PERF_TRACES, `${mode}.jsonl`), "utf8")
    .trimEnd()
    .split("\n");
}

function without(mode: Mode, text: string): string {
  return traceLines(mode)
    .filter((line) => !line.includes(text))
    .join("\n");
}

function withoutFirst(mode: Mode, text: string): string {
  const lines = traceLines(mode);
  return lines
    .toSpliced(
      lines.findIndex((line) => line.includes(text)),
      1,
    )
    .join("\n");
}

function withPhase(phase: string, change: Record<string, unknown>): string {
  return traceLines("startup")
    .map((line) =>
      line.includes(`"phase":"${phase}"`)
        ? JSON.stringify({ ...JSON.parse(line), ...change })
        : line,
    )
    .join("\n");
}

/** Traces that a launched probe can leave and that hold no complete measurement. */
const UNUSABLE_TRACES: readonly (readonly [Mode, string, string])[] = [
  ["startup", "missing-terminal", without("startup", "probe-terminal")],
  ["startup", "malformed-jsonl", `${traceLines("startup").join("\n")}\n{"version":1,`],
  ["startup", "missing-executed-phase:first-poll", without("startup", "first-poll")],
  [
    "startup",
    "suppressed-phase-measured:updater",
    withPhase("updater", { outcome: "ok", durationMs: 3 }),
  ],
  ["startup", "failed-startup-phase:tray", withPhase("tray", { outcome: "error" })],
  ["tray", "missing-terminal", without("tray", "probe-terminal")],
  ["tray", "malformed-jsonl", "null"],
  ["tray", "no-tray-signals", without("tray", "tray-request")],
  ["tray", "unanswered-tray-request", without("tray", "tray-rebuild")],
  ["alert", "missing-terminal", without("alert", "probe-terminal")],
  ["alert", "malformed-jsonl", "[1"],
  ["alert", "no-alert-rows", without("alert", "alert-lifecycle")],
  ["alert", "missing-alert-sequence", without("alert", '"count":2')],
  ["alert", "insufficient-alert-samples:reuse", withoutFirst("alert", '"count":1')],
  ["safe-storage", "missing-terminal", without("safe-storage", "probe-terminal")],
  ["safe-storage", "malformed-jsonl", "{"],
  ["safe-storage", "insufficient-cycles:auth-save", withoutFirst("safe-storage", "auth-save")],
];

describe("exit code of the packaged harnesses", () => {
  it.each(UNUSABLE_TRACES)("%s: %s fails the run", (mode, reason, trace) => {
    const outcome = PARSERS[mode](trace);
    expect(outcome).toMatchObject({ ok: false, reason });
    expect(exitCodeForOutcome(outcome)).toBe(1);
    expect(receiptOutcome(outcome)).toEqual({ status: "rejected", reason, nativeExecuted: true });
  });

  it.each([
    ["cv-too-high", evaluateRetained({ tray: 60 }, 100, 0.2)],
    ["no-phase-meets-threshold", evaluateRetained({ tray: 10 }, 100, 0.01)],
    [
      "duplicate-pair-rate",
      evaluateTrayRetained({
        duplicatePairRate: 0.1,
        projectedReduction: 0.1,
        p95SavingMs: 2,
        cv: 0.01,
      }),
    ],
    ["p50-improvement", evaluateAlertRetained({ p50: 40, cv: 0.01 }, { p50: 50, cv: 0.01 })],
    ["cv", evaluateAlertRetained({ p50: 10, cv: 0.3 }, { p50: 50, cv: 0.01 })],
    ["p95-below-10ms", evaluateSafeStorageRetained(Array.from({ length: 10 }, () => 1))],
  ])("a measurement rejected by the threshold %s is a success", (reason, outcome) => {
    expect(exitCodeForOutcome(outcome)).toBe(0);
    expect(receiptOutcome(outcome)).toEqual({ status: "rejected", reason, nativeExecuted: true });
  });

  it("a kept measurement is a success and says so", () => {
    const outcome = evaluateSafeStorageRetained(Array.from({ length: 10 }, () => 15));
    expect(exitCodeForOutcome(outcome)).toBe(0);
    expect(receiptOutcome(outcome)).toMatchObject({ status: "retained" });
  });

  it("a missing prerequisite is blocked, not failed", () => {
    const outcome = blocked("native-runner-unavailable");
    expect(exitCodeForOutcome(outcome)).toBe(0);
    expect(receiptOutcome(outcome)).toEqual({
      status: "blocked",
      reason: "native-runner-unavailable",
      nativeExecuted: false,
    });
  });

  it.each([
    protocolFailure("made-up-reason"),
    { ok: false, reason: "made-up-reason" },
    { ok: false, kind: "made-up-kind", reason: "cv" },
    undefined,
  ])("an outcome nobody classified is a failure: %j", (outcome) => {
    expect(exitCodeForOutcome(outcome)).toBe(1);
  });

  it.each([
    ["no-trace", "missing-trace"],
    ["fail", "crash"],
    ["refuse", "probe-preflight-refused"],
  ])("a launched probe that ends with %s fails the run", async (behaviour, reason) => {
    const outcome = await runProbe({
      electronPath: process.execPath,
      appArgs: [FAKE_APP],
      mode: "tray",
      outputDir: join(perfTestFolder(), "out"),
      env: { FAKE_PROBE: behaviour, FAKE_PROBE_TRACES: PERF_TRACES },
      parse: () => {
        throw new Error("only a finished probe may be parsed");
      },
    });
    expect(outcome).toMatchObject({ ok: false, reason });
    expect(exitCodeForOutcome(outcome)).toBe(1);
  });
});

/** GOGMEET_APP_PATH names one executable, which cannot be a script on Windows. */
describe.skipIf(process.platform === "win32")("packaged harnesses with a stand-in app", () => {
  function measure(mode: Mode, traces: string, env: Record<string, string> = {}, nodeArgs = [""]) {
    const run = runHarness(`measure-${mode}.mjs`, {
      nodeArgs: nodeArgs.filter((arg) => arg !== ""),
      env: { GOGMEET_APP_PATH: fakePackagedApp(), FAKE_PROBE_TRACES: traces, ...env },
    });
    expect(run.receiptText).toBe(run.stdout);
    const receipts = [JSON.parse(run.receiptText)].flat();
    for (const receipt of receipts) expect(receipt.productChange).toBe("none");
    return { status: run.status, receipt: receipts.find((entry) => entry.nativeExecuted) };
  }

  it.each(UNUSABLE_TRACES.filter(([mode]) => mode !== "safe-storage"))(
    "%s: %s writes the receipt and exits with 1",
    (mode, reason, trace) => {
      const traces = perfTestFolder();
      writeFileSync(join(traces, `${mode}.jsonl`), trace);
      const { status, receipt } = measure(mode, traces);
      expect(status).toBe(1);
      expect(receipt).toMatchObject({ status: "rejected", reason });
    },
  );

  it.each([
    ["startup", "retained", "window-create-load"],
    ["tray", "retained", "thresholds-met:200,1000"],
    ["alert", "rejected", "cv"],
  ] as const)("%s: a complete trace exits with 0", (mode, status, reason) => {
    const run = measure(mode, PERF_TRACES);
    expect(run.status).toBe(0);
    expect(run.receipt).toMatchObject({ status, reason });
  });

  it.each(["startup", "tray", "alert"] as const)("%s: a hung app is a timeout", (mode) => {
    // The harness allows 90 seconds or more; a hundredth of that is enough for an app that never ends.
    const fastTimers = join(perfTestFolder(), "fast-timers.mjs");
    writeFileSync(
      fastTimers,
      "const { setTimeout } = globalThis;\n" +
        "globalThis.setTimeout = (fn, ms) => setTimeout(fn, ms / 100);\n",
    );
    const run = measure(mode, PERF_TRACES, { FAKE_PROBE: "ignore-sigterm" }, [
      "--import",
      pathToFileURL(fastTimers).href,
    ]);
    expect(run.status).toBe(1);
    expect(run.receipt).toMatchObject({ status: "rejected", reason: "timeout" });
  });
});
