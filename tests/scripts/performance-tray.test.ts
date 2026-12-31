import { describe, it, expect } from "vitest";
import { PERF_TRACES, fakePackagedApp, runHarness } from "../helpers/perf-script.js";
import {
  simulatePollRebuilds,
  timeSyntheticBuild,
  parseTrayTrace,
  judgeTraySizes,
  evaluateTrayRetained,
  TRAY_SIZES,
} from "../../scripts/performance/measure-tray.mjs";

describe("perf:tray", () => {
  it("keeps synthetic dual-rebuild helper for reference only", () => {
    const rebuilds = simulatePollRebuilds([20]);
    expect(rebuilds).toHaveLength(2);
    expect(TRAY_SIZES).toEqual([20, 200, 1000]);
  });

  it("synthetic build helper remains deterministic for docs", () => {
    for (const n of [20, 200, 1000]) {
      const d = timeSyntheticBuild(n, 5);
      expect(d).toHaveLength(5);
    }
  });

  type Row = Record<string, unknown>;
  const ask = (phase: "signal" | "forced", size: number): Row => ({
    operation: "tray-request",
    phase,
    count: size,
    durationMs: 0,
  });
  const built = (size: number, durationMs = 5): Row => ({
    operation: "tray-rebuild",
    count: size,
    durationMs,
  });
  const skip: Row = { operation: "tray-rebuild", count: 0, durationMs: 0 };

  function traceOf(...rows: Row[]): string {
    return [...rows, { operation: "probe-terminal", durationMs: 0 }]
      .map((row) => JSON.stringify({ version: 1, outcome: "ok", startMs: 0, ...row }))
      .join("\n");
  }

  const times = (count: number, rows: Row[]): Row[] =>
    Array.from({ length: count }, () => rows).flat();

  /** Signals that end as given, then ten forced rebuilds. */
  function requests(
    size: number,
    ends: { merged: number; skipped: number; installed: number },
    forcedMs = 5,
  ): Row[] {
    return [
      ...times(ends.merged, [ask("signal", size)]),
      ...times(ends.skipped, [ask("signal", size), skip]),
      ...times(ends.installed, [ask("signal", size), built(size, 90)]),
      ...times(10, [ask("forced", size), built(size, forcedMs)]),
    ];
  }

  function judge(trace: string) {
    const parsed = parseTrayTrace(trace);
    if (!parsed.ok) throw new Error(parsed.reason);
    return judgeTraySizes(parsed.sizes);
  }

  it("keeps a trace with a high skip rate, one size at a time", () => {
    const ends = { merged: 4, skipped: 6, installed: 2 };
    const { outcome, details } = judge(
      traceOf(
        built(0),
        ...requests(20, ends, 0.5),
        ...requests(200, ends, 3),
        ...requests(1000, ends, 12),
      ),
    );
    expect(outcome).toMatchObject({ kind: "retained", reason: "thresholds-met:200,1000" });
    expect(details).toMatchObject({
      signalsSent: 36,
      merged: 12,
      skipped: 18,
      installed: 6,
      duplicatePairRate: 0.75,
    });
    const observed = { signalsSent: 12, ...ends, duplicatePairRate: 0.75, sampleCount: 10, cv: 0 };
    expect(details.sizes).toEqual({
      // The forced rebuilds alone give the time. Those after a signal took 90 ms.
      20: { ...observed, p50: 0.5, p95: 0.5, status: "rejected", reason: "p95-saving" },
      200: { ...observed, p50: 3, p95: 3, status: "retained", reason: "thresholds-met" },
      1000: { ...observed, p50: 12, p95: 12, status: "retained", reason: "thresholds-met" },
    });
  });

  it("rejects a trace with a low skip rate, however many signals merged", () => {
    const ends = { merged: 20, skipped: 1, installed: 3 };
    const { outcome, details } = judge(
      traceOf(...TRAY_SIZES.flatMap((size) => requests(size, ends))),
    );
    expect(outcome).toMatchObject({ kind: "threshold", reason: "no-size-meets-thresholds" });
    expect(details).toMatchObject({ signalsSent: 72, merged: 60, skipped: 3, installed: 9 });
    expect(details.duplicatePairRate).toBe(0.25);
    for (const size of Object.values(details.sizes)) {
      expect(size).toMatchObject({ status: "rejected", reason: "duplicate-pair-rate" });
    }
  });

  it.each([
    ["with forced rebuilds only", "no-tray-signals", { merged: 0, skipped: 0, installed: 0 }],
    ["whose signals nobody marked", "no-tray-signals", null],
  ])("states no skip rate for a trace %s", (_case, reason, ends) => {
    const rows = TRAY_SIZES.flatMap((size) => (ends ? requests(size, ends) : [built(size), skip]));
    expect(parseTrayTrace(traceOf(...rows))).toEqual({ ok: false, kind: "failure", reason });
  });

  const rowsFor = (...sizes: number[]): Row[] =>
    sizes.flatMap((size) => requests(size, { merged: 1, skipped: 1, installed: 1 }));
  const complete = rowsFor(...TRAY_SIZES);

  it.each([
    ["missing-terminal", traceOf(...complete).replace(/\n.*$/, "")],
    ["incomplete-tray-size:1000", traceOf(...rowsFor(20, 200))],
    [
      "incomplete-tray-size:20,200",
      traceOf(
        ...TRAY_SIZES.flatMap((size) =>
          size === 1000
            ? requests(size, { merged: 0, skipped: 1, installed: 0 })
            : [ask("signal", size), built(size)],
        ),
      ),
    ],
    ["unanswered-tray-request", traceOf(...complete, ask("signal", 20))],
    ["unrequested-tray-rebuild", traceOf(...complete, built(1000))],
    ["tray-size-mismatch", traceOf(...complete, ask("signal", 20), built(200))],
    ["tray-size-mismatch", traceOf(...complete, ask("forced", 20), skip)],
    ["unknown-tray-size", traceOf(...complete, ask("signal", 7), built(7))],
  ])("refuses numbers that do not add up: %s", (reason, trace) => {
    expect(parseTrayTrace(trace)).toEqual({ ok: false, kind: "failure", reason });
  });

  it.skipIf(process.platform === "win32")("states in the receipt where the signals went", () => {
    const { status, receiptText } = runHarness("measure-tray.mjs", {
      env: { GOGMEET_APP_PATH: fakePackagedApp(), FAKE_PROBE_TRACES: PERF_TRACES },
    });
    expect(status).toBe(0);
    const receipt = JSON.parse(receiptText);
    expect(receipt).toMatchObject({
      productChange: "none",
      status: "retained",
      reason: "thresholds-met:200,1000",
      signalsSent: 120,
      merged: 30,
      skipped: 60,
      installed: 30,
    });
    expect(Object.keys(receipt.sizes)).toEqual(["20", "200", "1000"]);
    for (const size of Object.values(receipt.sizes)) {
      expect(size).toMatchObject({ signalsSent: 40, merged: 10, skipped: 20, installed: 10 });
    }
  });

  it("retained evaluator enforces plan thresholds without inventing coalesce rate", () => {
    expect(
      evaluateTrayRetained({
        duplicatePairRate: 0.6,
        projectedReduction: 0.3,
        p95SavingMs: 2,
        cv: 0.05,
      }).ok,
    ).toBe(true);
    // Observed skip rate 0 must not pass (no Math.max floor).
    expect(
      evaluateTrayRetained({
        duplicatePairRate: 0,
        projectedReduction: 0,
        p95SavingMs: 2,
        cv: 0.05,
      }).ok,
    ).toBe(false);
    expect(
      evaluateTrayRetained({
        duplicatePairRate: 0.1,
        projectedReduction: 0.3,
        p95SavingMs: 2,
        cv: 0.05,
      }).ok,
    ).toBe(false);
  });

  it("perf:tray exits 0 with blocked receipt without packaged binary", () => {
    const result = runHarness("measure-tray.mjs");
    expect(result.status).toBe(0);
    const receipt = JSON.parse(result.stdout);
    expect(receipt.experiment).toBe("tray-menu-rebuild");
    expect(receipt.status).toBe("blocked");
    expect(receipt.productChange).toBe("none");
    expect(receipt.nativeExecuted).toBe(false);
  });
});
