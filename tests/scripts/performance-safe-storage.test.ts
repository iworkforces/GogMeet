import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it, expect } from "vitest";
import { fakePackagedApp, perfTestFolder, runHarness } from "../helpers/perf-script.js";
import { exitCodeForOutcome } from "../../scripts/performance/helpers/stats.mjs";
import {
  classifyStorageFailure,
  assertNeverUnlinksOnTemporary,
  parseSafeStorageTrace,
  evaluateSafeStorageRetained,
  judgeStorageOperations,
} from "../../scripts/performance/measure-safe-storage.mjs";

const OPERATIONS = ["auth-save", "auth-load", "cache-save", "cache-load"] as const;
type Durations = Record<(typeof OPERATIONS)[number], number[]>;

const times = (count: number, ms: number): number[] => Array.from({ length: count }, () => ms);

function durations(changes: Partial<Durations> = {}): Durations {
  return {
    "auth-save": times(10, 4),
    "auth-load": times(10, 1),
    "cache-save": times(10, 3),
    "cache-load": times(10, 2),
    ...changes,
  };
}

const storageRow = (durationMs: number, phase?: string): string =>
  JSON.stringify({
    version: 1,
    operation: "safe-storage",
    outcome: "ok",
    startMs: 0,
    durationMs,
    platform: "win32",
    arch: "x64",
    powerMode: "unknown",
    phase,
  });

const CLOSING_ROW = JSON.stringify({
  version: 1,
  operation: "probe-terminal",
  outcome: "ok",
  startMs: 0,
  durationMs: 0,
  acceptedRows: 40,
  droppedRows: 0,
  acceptedBytes: 1,
  droppedBytes: 0,
});

function trace(byOperation: Durations, ...extraRows: string[]): string {
  const rows = Object.entries(byOperation).flatMap(([phase, values]) =>
    values.map((ms) => storageRow(ms, phase)),
  );
  return [...rows, ...extraRows, CLOSING_ROW].join("\n");
}

describe("perf:safe-storage", () => {
  it("temporary unavailability never unlinks ciphertext", () => {
    const r = classifyStorageFailure({
      fileExists: true,
      encryptionAvailable: false,
      decryptThrows: false,
      payloadValid: true,
    });
    expect(assertNeverUnlinksOnTemporary(r)).toBe(true);
    expect(r.preservedCiphertext).toBe(true);
  });

  it("keeps the samples of the four operations apart", () => {
    expect(parseSafeStorageTrace(trace(durations()))).toEqual({ ok: true, durations: durations() });
  });

  describe("rejects a trace", () => {
    const combined = times(10, 12).map((ms) => storageRow(ms));

    it.each([
      ...OPERATIONS.map((name) => [
        `without ${name}`,
        `missing-storage-operation:${name}`,
        trace(durations({ [name]: [] })),
      ]),
      [
        "without two operations",
        "missing-storage-operation:cache-save,cache-load",
        trace(durations({ "cache-save": [], "cache-load": [] })),
      ],
      [
        "with nine samples of one operation",
        "insufficient-cycles:cache-load",
        trace(durations({ "cache-load": times(9, 2) })),
      ],
      ["with one row per cycle", "combined-storage-trace", [...combined, CLOSING_ROW].join("\n")],
      ["with a single combined row", "combined-storage-trace", trace(durations(), storageRow(12))],
      [
        "with an unknown operation",
        "unknown-storage-operation",
        trace(durations(), storageRow(12, "sync-save")),
      ],
    ])("%s: %s", (_case, reason, text) => {
      const outcome = parseSafeStorageTrace(text);
      expect(outcome).toMatchObject({ ok: false, reason });
      expect(exitCodeForOutcome(outcome)).toBe(1);
    });
  });

  it.each([
    ["p95-below-10ms", times(10, 9.99), false],
    ["slow-cycle-count", [...times(6, 9.6), ...times(4, 10.4)], false],
    ["thresholds-met", [...times(5, 9.6), ...times(5, 10.4)], true],
    ["cv", [10, 11, 12, 13, 14, 15, 16, 17, 18, 19], false],
  ])("decides on one operation: %s", (reason, samples, ok) => {
    expect(evaluateSafeStorageRetained(samples)).toMatchObject({ ok, reason });
  });

  it("names the one slow operation among three fast ones", () => {
    const { outcome, operations } = judgeStorageOperations(
      durations({ "cache-save": times(10, 40) }),
    );
    expect(outcome).toMatchObject({ ok: true, reason: "thresholds-met:cache-save" });
    expect(operations["cache-save"]).toMatchObject({ status: "retained", p50: 40, p95: 40, cv: 0 });
    for (const name of ["auth-save", "auth-load", "cache-load"]) {
      expect(operations[name]).toMatchObject({ status: "rejected", reason: "p95-below-10ms" });
    }
  });

  it("names every operation that met the limits", () => {
    const slow = times(10, 20);
    const { outcome } = judgeStorageOperations(
      durations({ "auth-load": slow, "cache-load": slow }),
    );
    expect(outcome).toMatchObject({ ok: true, reason: "thresholds-met:auth-load,cache-load" });
  });

  it("does not add up quick operations to a slow cycle", () => {
    const quick = times(10, 9);
    const { outcome } = judgeStorageOperations({
      "auth-save": quick,
      "auth-load": quick,
      "cache-save": quick,
      "cache-load": quick,
    });
    expect(outcome).toMatchObject({ ok: false, reason: "no-operation-meets-threshold" });
    expect(exitCodeForOutcome(outcome)).toBe(0);
  });

  it("is blocked without a packaged app", () => {
    const result = runHarness("measure-safe-storage.mjs");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      experiment: "safe-storage",
      status: "blocked",
      productChange: "none",
      nativeExecuted: false,
    });
  });
});

/** GOGMEET_APP_PATH names one executable, which cannot be a script on Windows. */
describe.skipIf(process.platform === "win32")("perf:safe-storage with a stand-in app", () => {
  function measure(text: string, nodeArgs: string[]) {
    const traces = perfTestFolder();
    writeFileSync(join(traces, "safe-storage.jsonl"), text);
    const run = runHarness("measure-safe-storage.mjs", {
      nodeArgs,
      env: { GOGMEET_APP_PATH: fakePackagedApp(), FAKE_PROBE_TRACES: traces },
    });
    return { status: run.status, receipt: JSON.parse(run.receiptText) };
  }

  /** Only the harness believes this; the stand-in app is a process of the real system. */
  function asWindows(): string[] {
    const module = join(perfTestFolder(), "as-windows.mjs");
    writeFileSync(module, 'Object.defineProperty(process, "platform", { value: "win32" });\n');
    return ["--import", pathToFileURL(module).href];
  }

  it("stays blocked on this system, whatever the app would report", () => {
    const { status, receipt } = measure(trace(durations({ "auth-save": times(10, 40) })), []);
    expect(status).toBe(0);
    expect(receipt).toMatchObject({
      status: "blocked",
      reason: "native-runner-unavailable",
      productChange: "none",
    });
  });

  it("writes a result for each operation into the receipt", () => {
    const authLoad = [20, 20, 20, 20, 20, 20, 20, 20, 20, 22];
    const { status, receipt } = measure(trace(durations({ "auth-load": authLoad })), asWindows());
    expect(status).toBe(0);
    expect(receipt).toMatchObject({
      status: "retained",
      reason: "thresholds-met:auth-load",
      productChange: "none",
      nativeExecuted: true,
    });
    expect(Object.keys(receipt.operations)).toEqual([...OPERATIONS]);
    expect(receipt.operations["auth-load"]).toEqual({
      sampleCount: 10,
      p50: 20,
      p95: 22,
      cv: expect.closeTo(0.0313, 4),
      status: "retained",
      reason: "thresholds-met",
    });
    expect(receipt.operations["auth-save"]).toEqual({
      sampleCount: 10,
      p50: 4,
      p95: 4,
      cv: 0,
      status: "rejected",
      reason: "p95-below-10ms",
    });
  });

  it("fails on a combined trace instead of judging it", () => {
    const old = [...times(10, 40).map((ms) => storageRow(ms)), CLOSING_ROW].join("\n");
    const { status, receipt } = measure(old, asWindows());
    expect(status).toBe(1);
    expect(receipt).toMatchObject({ status: "rejected", reason: "combined-storage-trace" });
    expect(receipt).not.toHaveProperty("operations");
  });
});
