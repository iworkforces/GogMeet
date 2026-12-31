import { describe, it, expect } from "vitest";
import { runHarness } from "../helpers/perf-script.js";
import {
  MIN_ALERT_SAMPLES,
  syntheticAlertPayload,
  timeVariant,
  parseAlertTrace,
  evaluateAlertRetained,
} from "../../scripts/performance/measure-alert.mjs";

describe("perf:alert", () => {
  it("synthetic helpers remain for reference only", () => {
    expect(syntheticAlertPayload(1).marker).toContain("syn-");
    expect(timeVariant("hide-reuse", 3)).toHaveLength(3);
  });

  const SAMPLES = MIN_ALERT_SAMPLES;
  const KEPT = 1;
  const NEW = 2;

  /** Trace with one row per duration, closed the way the app closes it. */
  function traceOf(...sequences: { count: number; durations: number[] }[]): string {
    const rows = sequences.flatMap(({ count, durations }) =>
      durations.map((durationMs) => ({ operation: "alert-lifecycle", durationMs, count })),
    );
    return [...rows, { operation: "probe-terminal", durationMs: 0 }]
      .map((row) => JSON.stringify({ version: 1, outcome: "ok", startMs: 0, ...row }))
      .join("\n");
  }

  const samples = (count: number, durationMs: number): number[] =>
    Array.from({ length: count }, () => durationMs);

  it("parseAlertTrace splits hide-reuse vs destroy-between markers", () => {
    const reuse = samples(SAMPLES, 10);
    const destroyBetween = samples(SAMPLES, 40);
    expect(
      parseAlertTrace(
        traceOf({ count: KEPT, durations: reuse }, { count: NEW, durations: destroyBetween }),
      ),
    ).toEqual({ ok: true, reuse, destroyBetween });
  });

  it.each([
    ["no-alert-rows", 0, 0],
    ["missing-alert-sequence", SAMPLES, 0],
    ["missing-alert-sequence", 0, SAMPLES],
    ["insufficient-alert-samples:reuse", SAMPLES - 1, SAMPLES],
    ["insufficient-alert-samples:destroy-between", SAMPLES, SAMPLES - 1],
  ])("parseAlertTrace refuses a trace: %s with %i and %i samples", (reason, kept, opened) => {
    const trace = traceOf(
      { count: KEPT, durations: samples(kept, 10) },
      { count: NEW, durations: samples(opened, 40) },
    );
    expect(parseAlertTrace(trace)).toEqual({ ok: false, kind: "failure", reason });
  });

  it("parseAlertTrace counts no row of an unknown sequence as a sample", () => {
    const trace = traceOf(
      { count: KEPT, durations: samples(SAMPLES - 1, 10) },
      { count: 0, durations: [10] },
      { count: NEW, durations: samples(SAMPLES, 40) },
    );
    expect(parseAlertTrace(trace)).toMatchObject({ reason: "insufficient-alert-samples:reuse" });
  });

  it.each([
    ["20 percent and more than 25 ms", 160, 200, 0.05, "thresholds-met"],
    ["less than 20 percent", 161, 200, 0.05, "p50-improvement"],
    ["25 ms and more than 20 percent", 25, 50, 0.05, "thresholds-met"],
    ["less than 25 ms", 26, 50, 0.05, "p50-improvement"],
    ["a variation of 0.1", 10, 50, 0.1, "cv"],
  ])("compares the medians: %s", (_case, reuse, destroyBetween, cv, reason) => {
    const outcome = evaluateAlertRetained({ p50: reuse, cv }, { p50: destroyBetween, cv: 0.5 });
    expect(outcome).toMatchObject({ ok: reason === "thresholds-met", reason });
  });

  it("retained requires meaningful p50 improvement", () => {
    expect(
      evaluateAlertRetained(
        { p50: 10, p95: 12, cv: 0.05, sampleCount: 30 },
        { p50: 50, p95: 60, cv: 0.05, sampleCount: 30 },
      ).ok,
    ).toBe(true);
    expect(
      evaluateAlertRetained(
        { p50: 40, p95: 45, cv: 0.05, sampleCount: 30 },
        { p50: 50, p95: 60, cv: 0.05, sampleCount: 30 },
      ).ok,
    ).toBe(false);
  });

  it("perf:alert exits 0 with blocked receipt without packaged binary", () => {
    const result = runHarness("measure-alert.mjs");
    expect(result.status).toBe(0);
    const receipt = JSON.parse(result.stdout);
    expect(receipt.experiment).toBe("alert-lifecycle");
    expect(receipt.status).toBe("blocked");
    expect(receipt.productChange).toBe("none");
  });
});
