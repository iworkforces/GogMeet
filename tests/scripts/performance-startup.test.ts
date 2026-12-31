import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { perfTestFolder, runHarness, runPerfScript } from "../helpers/perf-script.js";
import { PERF_TRACE_FILENAME } from "../../scripts/performance/helpers/packaged-probe.mjs";
import {
  STARTUP_PHASES,
  EXECUTED_STARTUP_PHASES,
  NOT_EXERCISED_STARTUP_PHASES,
  syntheticPhaseDurations,
  evaluateRetained,
  parseStartupTrace,
  summarizeStartupSamples,
} from "../../scripts/performance/measure-startup.mjs";

describe("perf:startup", () => {
  it("declares executed vs not-exercised phase partitions", () => {
    expect(EXECUTED_STARTUP_PHASES).toEqual(
      expect.arrayContaining([
        "process-start",
        "electron-ready",
        "tray",
        "scheduler",
        "first-poll",
      ]),
    );
    expect(NOT_EXERCISED_STARTUP_PHASES).toEqual(
      expect.arrayContaining(["helper-spawn", "helper-query", "helper-parse", "updater"]),
    );
    expect(STARTUP_PHASES.length).toBe(
      EXECUTED_STARTUP_PHASES.length + NOT_EXERCISED_STARTUP_PHASES.length,
    );
  });

  it("synthetic durations exist for docs only and must not be native success", () => {
    const d = syntheticPhaseDurations();
    for (const phase of STARTUP_PHASES) {
      expect(typeof d[phase]).toBe("number");
    }
    // Native retention must not treat synthetic map as evidence of measurement.
    expect(evaluateRetained(d, 100, 0.5).ok).toBe(false);
  });

  it("retained evaluator requires phase share, absolute ms, and low CV", () => {
    expect(evaluateRetained({ a: 40 }, 100, 0.05).ok).toBe(false);
    expect(evaluateRetained({ a: 60 }, 100, 0.05).ok).toBe(true);
    expect(evaluateRetained({ a: 60 }, 100, 0.2).ok).toBe(false);
  });

  it("parseStartupTrace requires terminal and executed phases; rejects measured suppressed", () => {
    const bad = parseStartupTrace(`{"operation":"synthetic","outcome":"ok"}\n`);
    expect(bad.ok).toBe(false);

    const rows = [];
    for (const phase of EXECUTED_STARTUP_PHASES) {
      rows.push(
        JSON.stringify({
          version: 1,
          operation: "startup-phase",
          phase,
          outcome: "ok",
          startMs: 0,
          durationMs: 3,
        }),
      );
    }
    for (const phase of NOT_EXERCISED_STARTUP_PHASES) {
      rows.push(
        JSON.stringify({
          version: 1,
          operation: "startup-phase",
          phase,
          outcome: "not-exercised",
          startMs: 0,
          durationMs: 0,
        }),
      );
    }
    rows.push(
      JSON.stringify({
        version: 1,
        operation: "probe-terminal",
        outcome: "ok",
        startMs: 0,
        durationMs: 0,
        acceptedRows: 1,
        droppedRows: 0,
        acceptedBytes: 1,
        droppedBytes: 0,
      }),
    );
    const ok = parseStartupTrace(rows.join("\n"));
    expect(ok.ok).toBe(true);

    const measuredHelper = parseStartupTrace(
      [
        ...rows.slice(0, -1),
        JSON.stringify({
          version: 1,
          operation: "startup-phase",
          phase: "helper-spawn",
          outcome: "ok",
          startMs: 0,
          durationMs: 9,
        }),
        rows[rows.length - 1],
      ].join("\n"),
    );
    expect(measuredHelper.ok).toBe(false);
  });

  /** One launch: every executed phase at `start`, `duration`, in the given order, plus the zero rows. */
  function launchTrace(phases: readonly (readonly [string, number, number])[]): string {
    const row = (fields: Record<string, unknown>): string =>
      JSON.stringify({ version: 1, outcome: "ok", startMs: 0, durationMs: 0, ...fields });
    return [
      ...phases.map(([phase, startMs, durationMs]) =>
        row({ operation: "startup-phase", phase, startMs, durationMs }),
      ),
      ...NOT_EXERCISED_STARTUP_PHASES.map((phase) =>
        row({ operation: "startup-phase", phase, outcome: "not-exercised" }),
      ),
      row({
        operation: "probe-terminal",
        acceptedRows: 21,
        droppedRows: 0,
        acceptedBytes: 1,
        droppedBytes: 0,
      }),
    ].join("\n");
  }

  /** Eleven phases of 10 ms, one after another from 500 ms, with single phases replaced. */
  function phasesFrom500(
    changes: Record<string, readonly [number, number]> = {},
  ): (readonly [string, number, number])[] {
    return EXECUTED_STARTUP_PHASES.map((phase, i) => {
      const [startMs, durationMs] = changes[phase] ?? [500 + i * 10, 10];
      return [phase, startMs, durationMs] as const;
    });
  }

  it.each([
    ["phases in a row, ignoring the zero start of phases not exercised", phasesFrom500(), 110],
    ["overlapping phases", phasesFrom500({ "first-poll": [585, 20] }), 105],
    ["a gap between phases", phasesFrom500({ "first-poll": [900, 10] }), 410],
    ["phases listed out of order", phasesFrom500().reverse(), 110],
  ])("measures the total from the first start to the last end: %s", (_case, phases, total) => {
    const parsed = parseStartupTrace(launchTrace(phases));
    expect(parsed.ok).toBe(true);
    expect(parsed.totalMs).toBe(total);
  });

  it("keeps phase durations as recorded", () => {
    const parsed = parseStartupTrace(launchTrace(phasesFrom500({ watcher: [590, 25] })));
    expect(parsed.phases.watcher).toBe(25);
    expect(parsed.phases.tray).toBe(10);
  });

  it("gives the same statistics whatever the order of the samples", () => {
    const samples = [31.5, 12.25, 97.5, 45.75, 28.5, 63.25, 19.75, 54.5, 41.5, 36.25].map((ms) =>
      parseStartupTrace(launchTrace(phasesFrom500({ "first-poll": [600, ms] }))),
    );
    const shuffled = [7, 2, 9, 0, 5, 3, 8, 1, 6, 4].map((i) => samples[i]);

    const summary = summarizeStartupSamples(samples);
    expect(summarizeStartupSamples(shuffled)).toEqual(summary);
    expect(summary.phases["first-poll"]).toMatchObject({ p50: 36.25, p95: 97.5 });
    expect(summary.total).toMatchObject({ p50: 136.25, p95: 197.5 });
  });

  it("judges a phase by the elapsed total, where the sum of overlapping phases would hide it", () => {
    // Ten phases of 70 ms while a poll of 500 ms runs: they sum to 1200 ms but take 700 ms.
    const phases = EXECUTED_STARTUP_PHASES.map((phase, i) =>
      phase === "first-poll" ? ([phase, 0, 500] as const) : ([phase, i * 70, 70] as const),
    );
    const { total, phases: stats } = summarizeStartupSamples(
      Array.from({ length: 10 }, () => parseStartupTrace(launchTrace(phases))),
    );
    expect(total.p95).toBe(700);
    const trayOnly = { tray: stats.tray.p95 };
    expect(evaluateRetained(trayOnly, 1200, 0).ok).toBe(false);
    expect(evaluateRetained(trayOnly, total.p95, 0)).toMatchObject({ ok: true, reason: "tray" });
  });

  it("rejects a launch with a failed phase and names the phase", () => {
    const lines = launchTrace(phasesFrom500()).split("\n");
    const failed = lines.map((line) => {
      const row = JSON.parse(line);
      return row.phase === "scheduler" ? JSON.stringify({ ...row, outcome: "error" }) : line;
    });
    expect(parseStartupTrace(failed.join("\n"))).toMatchObject({
      ok: false,
      reason: "failed-startup-phase:scheduler",
    });
  });

  /** GOGMEET_APP_PATH names one executable, which cannot be a script on Windows. */
  describe.skipIf(process.platform === "win32")("an app that exits with an error", () => {
    /** Measure an app that leaves `trace`, if any, and then exits with 1. */
    function measureCrash(trace: string | null, outputDir = join(perfTestFolder(), "out")) {
      const folder = perfTestFolder();
      const app = join(folder, "GogMeet");
      const written = join(folder, "trace.jsonl");
      if (trace !== null) writeFileSync(written, trace);
      const copy = `cp '${written}' "\${arg#--user-data-dir=}/${PERF_TRACE_FILENAME}"`;
      const save = `for arg; do case "$arg" in --user-data-dir=*) ${copy};; esac; done\n`;
      writeFileSync(app, `#!/bin/sh\n${trace === null ? "" : save}exit 1\n`, { mode: 0o755 });
      const run = runPerfScript("measure-startup.mjs", {
        args: ["--output-dir", outputDir],
        env: { GOGMEET_APP_PATH: app },
      });
      expect(run.status).toBe(1);
      return JSON.parse(run.stdout).find((r: { nativeExecuted: boolean }) => r.nativeExecuted);
    }

    const failedTray = launchTrace([["app-graph", 500, 10]]).replace(
      /$/,
      `\n${JSON.stringify({ operation: "startup-phase", phase: "tray", outcome: "error" })}`,
    );

    it("is reported by the phase that its trace calls failed", () => {
      expect(measureCrash(failedTray)).toMatchObject({
        status: "rejected",
        reason: "failed-startup-phase:tray",
      });
    });

    it.each([
      ["no trace", null],
      ["a trace without a failed phase", launchTrace(phasesFrom500())],
    ])("is a crash when it leaves %s", (_case, trace) => {
      expect(measureCrash(trace)).toMatchObject({ status: "rejected", reason: "crash" });
    });

    it("is not explained by the trace of an earlier run", () => {
      const outputDir = join(perfTestFolder(), "out");
      measureCrash(failedTray, outputDir);
      expect(measureCrash(null, outputDir)).toMatchObject({ reason: "crash" });
    });
  });

  it("perf:startup exits 0 with blocked receipts when no packaged binary", () => {
    const result = runHarness("measure-startup.mjs");
    expect(result.status).toBe(0);
    const receipts = JSON.parse(result.stdout);
    expect(Array.isArray(receipts)).toBe(true);
    expect(receipts.length).toBeGreaterThanOrEqual(2);
    for (const r of receipts) {
      expect(r.experiment).toBe("startup-lifecycle");
      expect(["blocked", "rejected", "retained"]).toContain(r.status);
      expect(r.productChange).toBe("none");
      expect(r.probeProfile).toBe("safe-lifecycle");
      if (r.status === "blocked") {
        expect(r.nativeExecuted).toBe(false);
      }
    }
  });
});
