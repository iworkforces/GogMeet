import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import {
  _resetPerfTraceForTests,
  buildProbeTerminalRecord,
  getPerfTraceDropStats,
  getPerfTraceRecords,
  isPerfTraceEnabled,
  MAX_PERF_TRACE_ROWS,
  MAX_PERF_TRACE_SERIALIZED_BYTES,
  PERF_TRACE_STARTUP_PHASES,
  PERF_TRACE_STORAGE_PHASES,
  PERF_TRACE_TERMINAL_RESERVE_BYTES,
  perfTrace,
  perfTraceRowFits,
  perfTraceToJsonl,
} from "../../src/main/utils/performance-trace.js";

describe("performance-trace", () => {
  const prev = process.env["GOGMEET_PERF_TRACE"];

  beforeEach(() => {
    delete process.env["GOGMEET_PERF_TRACE"];
    _resetPerfTraceForTests();
  });

  afterEach(() => {
    if (prev === undefined) delete process.env["GOGMEET_PERF_TRACE"];
    else process.env["GOGMEET_PERF_TRACE"] = prev;
    _resetPerfTraceForTests();
  });

  it("records nothing when GOGMEET_PERF_TRACE is unset", () => {
    expect(isPerfTraceEnabled()).toBe(false);
    perfTrace({
      operation: "synthetic",
      outcome: "ok",
      startMs: 1,
      durationMs: 2,
    });
    expect(getPerfTraceRecords()).toHaveLength(0);
    expect(perfTraceToJsonl({ includeTerminal: false })).toBe("");
  });

  it("records allowlisted rows when enabled", () => {
    process.env["GOGMEET_PERF_TRACE"] = "1";
    _resetPerfTraceForTests();
    expect(isPerfTraceEnabled()).toBe(true);
    perfTrace({
      operation: "synthetic",
      outcome: "ok",
      startMs: 100,
      durationMs: 12,
      count: 1,
      bytes: 64,
    });
    const rows = getPerfTraceRecords();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      version: 1,
      operation: "synthetic",
      outcome: "ok",
      startMs: 100,
      durationMs: 12,
      count: 1,
      bytes: 64,
    });
    const jsonl = perfTraceToJsonl();
    expect(jsonl).toContain('"operation":"synthetic"');
    expect(jsonl).toContain('"operation":"probe-terminal"');
    expect(jsonl).not.toMatch(/token|authorization|email/i);
  });

  it("rejects non-finite durations", () => {
    process.env["GOGMEET_PERF_TRACE"] = "1";
    _resetPerfTraceForTests();
    perfTrace({
      operation: "synthetic",
      outcome: "ok",
      startMs: 1,
      durationMs: Number.NaN,
    });
    expect(getPerfTraceRecords()).toHaveLength(0);
  });

  it("records error rows with allowlisted errorClass and powerMode", () => {
    process.env["GOGMEET_PERF_TRACE"] = "1";
    _resetPerfTraceForTests();
    perfTrace({
      operation: "google-http",
      outcome: "error",
      errorClass: "timeout",
      startMs: 10,
      durationMs: 5,
      powerMode: "battery",
    });
    expect(getPerfTraceRecords()).toHaveLength(1);
    expect(getPerfTraceRecords()[0]).toMatchObject({
      outcome: "error",
      errorClass: "timeout",
      powerMode: "battery",
    });
  });

  it("requires finite startup-phase enum and rejects unknown phases", () => {
    process.env["GOGMEET_PERF_TRACE"] = "1";
    _resetPerfTraceForTests();
    perfTrace({
      operation: "startup-phase",
      phase: "tray",
      outcome: "ok",
      startMs: 1,
      durationMs: 2,
    });
    expect(getPerfTraceRecords()).toHaveLength(1);
    expect(getPerfTraceRecords()[0]?.phase).toBe("tray");

    perfTrace({
      operation: "startup-phase",
      phase: "not-a-phase" as never,
      outcome: "ok",
      startMs: 1,
      durationMs: 2,
    });
    expect(getPerfTraceRecords()).toHaveLength(1);
    expect(PERF_TRACE_STARTUP_PHASES).toContain("first-poll");
  });

  describe("phases of storage and tray rows", () => {
    beforeEach(() => {
      process.env["GOGMEET_PERF_TRACE"] = "1";
      _resetPerfTraceForTests();
    });

    it("records each of the four store calls under its own name", () => {
      for (const phase of PERF_TRACE_STORAGE_PHASES) {
        perfTrace({ operation: "safe-storage", phase, outcome: "ok", startMs: 1, durationMs: 2 });
      }
      expect(getPerfTraceRecords().map((row) => row.phase)).toEqual([
        "auth-save",
        "auth-load",
        "cache-save",
        "cache-load",
      ]);
      // perf:report refuses rows with such words.
      expect(perfTraceToJsonl()).not.toMatch(/token|authorization|email/i);
    });

    it.each([
      ["safe-storage", "auth-delete"],
      ["safe-storage", "Standup with Ann"],
      ["safe-storage", "tray"],
      ["safe-storage", 1],
      ["safe-storage", undefined],
      ["startup-phase", "auth-save"],
      ["synthetic", "auth-save"],
      ["tray-request", undefined],
      ["tray-request", "tray"],
      ["tray-rebuild", "forced"],
    ])("records nothing for %s with the marker %j", (operation, phase) => {
      perfTrace({ operation, phase, outcome: "ok", startMs: 1, durationMs: 2 } as never);
      expect(getPerfTraceDropStats()).toEqual({
        acceptedRows: 0,
        acceptedBytes: 0,
        droppedRows: 0,
        droppedBytes: 0,
      });
    });
  });

  it("drops rows with unknown operation, unknown errorClass, or negative metrics", () => {
    process.env["GOGMEET_PERF_TRACE"] = "1";
    _resetPerfTraceForTests();
    perfTrace({
      operation: "not-a-real-op" as never,
      outcome: "ok",
      startMs: 1,
      durationMs: 1,
    });
    perfTrace({
      operation: "synthetic",
      outcome: "error",
      errorClass: "not-a-class" as never,
      startMs: 1,
      durationMs: 1,
    });
    perfTrace({
      operation: "synthetic",
      outcome: "ok",
      startMs: 1,
      durationMs: -1,
    });
    perfTrace({
      operation: "synthetic",
      outcome: "ok",
      startMs: 1,
      durationMs: 1,
      count: -1,
    });
    perfTrace({
      operation: "synthetic",
      outcome: "ok",
      startMs: 1,
      durationMs: 1,
      bytes: Number.NaN,
    });
    expect(getPerfTraceRecords()).toHaveLength(0);
  });

  it("rejects forbidden input keys without recording", () => {
    process.env["GOGMEET_PERF_TRACE"] = "1";
    _resetPerfTraceForTests();
    perfTrace({
      operation: "synthetic",
      outcome: "ok",
      startMs: 1,
      durationMs: 1,
      // Runtime key scan should reject accidental secret-shaped bags.
      ...({ token: "x" } as object),
    } as never);
    expect(getPerfTraceRecords()).toHaveLength(0);
  });

  it("enforces row cap with drop-new accounting and terminal reservation", () => {
    process.env["GOGMEET_PERF_TRACE"] = "1";
    _resetPerfTraceForTests();
    for (let i = 0; i < MAX_PERF_TRACE_ROWS + 5; i++) {
      perfTrace({
        operation: "synthetic",
        outcome: "ok",
        startMs: i,
        durationMs: 1,
      });
    }
    expect(getPerfTraceRecords()).toHaveLength(MAX_PERF_TRACE_ROWS);
    const drops = getPerfTraceDropStats();
    expect(drops.droppedRows).toBe(5);
    expect(drops.acceptedRows).toBe(MAX_PERF_TRACE_ROWS);
    const terminal = buildProbeTerminalRecord();
    expect(terminal.operation).toBe("probe-terminal");
    expect(terminal.acceptedRows).toBe(MAX_PERF_TRACE_ROWS);
    expect(terminal.droppedRows).toBe(5);
    const jsonl = perfTraceToJsonl();
    const terminalLines = jsonl.split("\n").filter((l) => l.includes("probe-terminal"));
    expect(terminalLines).toHaveLength(1);
  });

  describe("row and byte limits", () => {
    const reserve = PERF_TRACE_TERMINAL_RESERVE_BYTES;
    const limits = { maxRows: 10, maxBytes: 10_000 };

    it.each([
      ["one byte below", 9_999, true],
      ["exactly at", 10_000, true],
      ["one byte above", 10_001, false],
    ])("decides on a row that ends %s the byte limit", (_where, total, fits) => {
      const rowBytes = 100;
      const bytes = total - reserve - rowBytes;
      expect(perfTraceRowFits({ rows: 0, bytes }, rowBytes, limits)).toBe(fits);
    });

    it.each([
      [8, true],
      [9, true],
      [10, false],
    ])("with %i of 10 rows held, says another row fits: %s", (rows, fits) => {
      expect(perfTraceRowFits({ rows, bytes: 0 }, 100, limits)).toBe(fits);
    });

    it("counts rows and bytes of everything dropped after the row limit", () => {
      process.env["GOGMEET_PERF_TRACE"] = "1";
      for (let i = 0; i < MAX_PERF_TRACE_ROWS; i++) {
        perfTrace({ operation: "synthetic", outcome: "ok", startMs: i, durationMs: 1 });
      }
      const accepted = perfTraceToJsonl({ includeTerminal: false });
      const lastRow = accepted.slice(accepted.lastIndexOf("\n") + 1);

      // Same number of digits as the last accepted row, so the same size.
      for (const startMs of [1021, 1022, 1023]) {
        perfTrace({ operation: "synthetic", outcome: "ok", startMs, durationMs: 1 });
      }

      expect(getPerfTraceDropStats()).toEqual({
        acceptedRows: MAX_PERF_TRACE_ROWS,
        acceptedBytes: Buffer.byteLength(accepted) + 1,
        droppedRows: 3,
        droppedBytes: 3 * (Buffer.byteLength(lastRow) + 1),
      });
      // The oldest rows stay, the new ones go.
      expect(getPerfTraceRecords()[0]?.startMs).toBe(0);
    });

    it("stops at the byte limit and keeps the whole file within it", async () => {
      // Allowlisted rows are too short to reach 1 MiB before the row limit does, so pad every row
      // through the one text field that comes from the platform.
      const arch = Object.getOwnPropertyDescriptor(process, "arch");
      if (arch === undefined) throw new Error("process.arch is missing");
      onTestFinished(() => {
        Object.defineProperty(process, "arch", arch);
        vi.resetModules();
      });
      Object.defineProperty(process, "arch", { ...arch, value: "x".repeat(4000) });
      process.env["GOGMEET_PERF_TRACE"] = "1";
      vi.resetModules();
      const trace = await import("../../src/main/utils/performance-trace.js");

      for (let i = 0; i < 400; i++) {
        trace.perfTrace({ operation: "synthetic", outcome: "ok", startMs: 1000 + i, durationMs: 1 });
      }

      const { acceptedRows, acceptedBytes, droppedRows, droppedBytes } =
        trace.getPerfTraceDropStats();
      const rowBytes = acceptedBytes / acceptedRows;
      expect(acceptedRows + droppedRows).toBe(400);
      expect(droppedRows).toBeGreaterThan(0);
      expect(droppedBytes).toBe(droppedRows * rowBytes);

      const fileBytes = Buffer.byteLength(`${trace.perfTraceToJsonl()}\n`);
      expect(fileBytes).toBeLessThanOrEqual(MAX_PERF_TRACE_SERIALIZED_BYTES);
      expect(fileBytes + rowBytes).toBeGreaterThan(MAX_PERF_TRACE_SERIALIZED_BYTES);
    });

    it("reserves enough room for the longest closing row", () => {
      const longest = {
        ...buildProbeTerminalRecord(),
        acceptedRows: MAX_PERF_TRACE_ROWS,
        acceptedBytes: MAX_PERF_TRACE_SERIALIZED_BYTES,
        droppedRows: Number.MAX_SAFE_INTEGER,
        droppedBytes: Number.MAX_SAFE_INTEGER,
      };
      expect(Buffer.byteLength(`${JSON.stringify(longest)}\n`)).toBeLessThanOrEqual(reserve);
    });
  });

  it("rejects caller-supplied probe-terminal into the data buffer", () => {
    process.env["GOGMEET_PERF_TRACE"] = "1";
    _resetPerfTraceForTests();
    perfTrace({
      operation: "probe-terminal",
      outcome: "ok",
      startMs: 0,
      durationMs: 0,
      acceptedRows: 1,
      droppedRows: 0,
      acceptedBytes: 1,
      droppedBytes: 0,
    });
    expect(getPerfTraceRecords()).toHaveLength(0);
  });
});
