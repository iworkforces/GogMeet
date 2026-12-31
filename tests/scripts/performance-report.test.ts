import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { EXECUTED_STARTUP_PHASES } from "../../scripts/performance/measure-startup.mjs";
import { PERF_TRACES, runPerfScript } from "../helpers/perf-script.js";

describe("perf:report", () => {
  it("produces synthetic summary with p50/p95/min/max/sampleCount", () => {
    const result = runPerfScript("report.mjs", { args: ["--fixture", "synthetic"] });
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.version).toBe(1);
    expect(report.operations.synthetic.sampleCount).toBe(30);
    expect(typeof report.operations.synthetic.p50).toBe("number");
    expect(typeof report.operations.synthetic.p95).toBe("number");
    expect(typeof report.operations.synthetic.min).toBe("number");
    expect(typeof report.operations.synthetic.max).toBe("number");
  });

  it("exits nonzero on forbidden values in stdin JSONL", () => {
    const result = runPerfScript("report.mjs", {
      input: `${JSON.stringify({
        version: 1,
        operation: "synthetic",
        outcome: "ok",
        startMs: 1,
        durationMs: 1,
        token: "secret-should-not-appear",
      })}\n`,
    });
    expect(result.status).not.toBe(0);
  });

  it("exits nonzero on empty stdin", () => {
    const result = runPerfScript("report.mjs", { input: "" });
    expect(result.status).not.toBe(0);
  });
});

describe("perf:report on probe traces", () => {
  interface Report {
    readonly operations: Record<
      string,
      { sampleCount: number; errorCount: number; p50: number | null; p95: number | null }
    >;
    readonly excludedRows: Record<string, number>;
    readonly droppedRows: number;
  }

  function reportOn(input: string, ...args: string[]) {
    return runPerfScript("report.mjs", { args: ["--stdin", ...args], input });
  }

  function report(input: string): Report {
    const result = reportOn(input);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout);
  }

  const trace = (mode: string): string => readFileSync(join(PERF_TRACES, `${mode}.jsonl`), "utf8");

  const row = (fields: Record<string, unknown>): string =>
    `${JSON.stringify({
      version: 1,
      operation: "synthetic",
      outcome: "ok",
      startMs: 0,
      durationMs: 5,
      ...fields,
    })}\n`;

  it("groups a startup trace by phase and leaves out what was not measured", () => {
    const { operations, excludedRows, droppedRows } = report(trace("startup"));
    expect(Object.keys(operations)).toEqual([
      ...EXECUTED_STARTUP_PHASES.filter((phase) => phase !== "first-poll").map(
        (phase) => `startup-phase/${phase}`,
      ),
      "tray-rebuild/0",
      "startup-phase/first-poll",
    ]);
    expect(operations["startup-phase/tray"]).toMatchObject({
      sampleCount: 1,
      errorCount: 0,
      p50: 5.3683750000000146,
    });
    expect(excludedRows).toEqual({
      closing: 1,
      notExercised: 10,
      skippedRebuild: 0,
      trayRequest: 0,
      dropped: 0,
    });
    expect(droppedRows).toBe(0);
  });

  it("groups a tray trace by menu size", () => {
    const { operations, excludedRows } = report(trace("tray"));
    const samples = Object.entries(operations).map(([name, group]) => [name, group.sampleCount]);
    expect(samples).toEqual([
      ["startup-phase/process-start", 1],
      ["startup-phase/electron-ready", 1],
      ["tray-rebuild/0", 1],
      ["tray-rebuild/20", 40],
      ["tray-rebuild/200", 40],
      ["tray-rebuild/1000", 40],
    ]);
    expect(excludedRows).toMatchObject({ closing: 1, skippedRebuild: 60, trayRequest: 210 });
  });

  it("groups an alert trace by sequence", () => {
    const { operations } = report(trace("alert"));
    const samples = Object.entries(operations).map(([name, group]) => [name, group.sampleCount]);
    expect(samples).toEqual([
      ["startup-phase/process-start", 1],
      ["startup-phase/electron-ready", 1],
      ["alert-lifecycle/1", 20],
      ["alert-lifecycle/2", 20],
    ]);
  });

  it("groups a storage trace by operation", () => {
    const { operations } = report(trace("safe-storage"));
    expect(Object.keys(operations)).toEqual([
      "safe-storage/auth-save",
      "safe-storage/auth-load",
      "safe-storage/cache-save",
      "safe-storage/cache-load",
    ]);
    for (const group of Object.values(operations)) expect(group.sampleCount).toBe(10);
  });

  it("keeps one group for any other operation", () => {
    expect(Object.keys(report(row({}) + row({})).operations)).toEqual(["synthetic"]);
  });

  it("accepts the traces of several launches in one input", () => {
    const { operations, excludedRows } = report(trace("startup") + trace("startup"));
    expect(operations["startup-phase/first-poll"]?.sampleCount).toBe(2);
    expect(excludedRows["closing"]).toBe(2);
  });

  it("states the rows that the traces themselves dropped", () => {
    const closing = (droppedRows: number): string =>
      row({
        operation: "probe-terminal",
        durationMs: 0,
        acceptedRows: 1,
        droppedRows,
        acceptedBytes: 1,
        droppedBytes: droppedRows * 100,
      });
    expect(report(row({}) + closing(3) + row({}) + closing(4)).droppedRows).toBe(7);
  });

  it("counts errors apart and keeps them out of the latency", () => {
    const { operations } = report(
      row({ durationMs: 5 }) +
        row({ outcome: "error", errorClass: "timeout", durationMs: 15_000 }) +
        row({ operation: "calendar-poll", outcome: "error", durationMs: 9 }),
    );
    expect(operations["synthetic"]).toMatchObject({ sampleCount: 1, errorCount: 1, p95: 5 });
    expect(operations["calendar-poll"]).toMatchObject({
      sampleCount: 0,
      errorCount: 1,
      p50: null,
      p95: null,
    });
  });

  it("prints a table that can be pasted into a review", () => {
    const result = reportOn(trace("alert"), "--table");
    expect(result.status).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("| Operation | Samples | Errors | min | p50 | p95 | max | CV |");
    expect(lines).toContainEqual(
      expect.stringMatching(/^\| alert-lifecycle\/1 \| 20 \| 0 \| (\d+\.\d\d \| ){4}0\.\d\d \|$/),
    );
    expect(result.stdout).toContain("Excluded rows: closing 1, notExercised 0");
  });

  it.each([
    ["malformed JSON", "{\n"],
    ["a row that is no object", "null\n"],
    ["an unknown version", row({ version: 2 })],
    ["an unknown operation", row({ operation: "made-up" })],
    ["an unknown outcome", row({ outcome: "fine" })],
    ["an unknown phase", row({ operation: "startup-phase", phase: "made-up" })],
    ["a missing phase", row({ operation: "startup-phase" })],
    ["a storage row for a whole cycle", row({ operation: "safe-storage" })],
    ["a phase where none belongs", row({ phase: "Standup" })],
    ["a tray request of unknown kind", row({ operation: "tray-request", phase: "Standup" })],
    ["a negative duration", row({ durationMs: -1 })],
    ["a missing start", row({ startMs: null })],
    ["a count that is no number", row({ operation: "tray-rebuild", count: "Standup" })],
    ["a forbidden key", row({ accessToken: 1 })],
    ["a forbidden value", row({ platform: "https://meet.google.com/abc" })],
    ["nothing but a closing row", trace("tray").trimEnd().split("\n").at(-1) ?? ""],
  ])("still ends with an error on %s", (_case, input) => {
    const result = reportOn(row({}).repeat(input.includes("probe-terminal") ? 0 : 1) + input);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("[perf:report]");
    expect(result.stderr).not.toMatch(/meet\.google|accessToken|Standup/);
  });
});
