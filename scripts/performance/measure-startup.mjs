#!/usr/bin/env node
/**
 * Packaged startup lifecycle measurement (safe probe profile).
 * Synthetic phase maps are never accepted as native success.
 *
 * Usage: bun run perf:startup -- --output-dir <dir>
 * Optional: GOGMEET_APP_PATH=/path/to/packaged/binary
 */
import { join } from "node:path";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { isMainScript } from "../entrypoint.mjs";
import {
  blocked,
  exitCodeForOutcome,
  protocolFailure,
  receiptOutcome,
  rejectedByThreshold,
  resolveOutputDir,
  retained,
  summarizeDurations,
  writeReceiptJson,
} from "./helpers/stats.mjs";
import { PERF_TRACE_FILENAME, readTraceRows, runProbe } from "./helpers/packaged-probe.mjs";

const SAMPLE_COUNT = 10;

/** Phases that must be measured (executed) in the safe packaged profile. */
export const EXECUTED_STARTUP_PHASES = Object.freeze([
  "process-start",
  "electron-ready",
  "window-create-load",
  "app-graph",
  "warmup-dispatch",
  "ipc-register",
  "settings-permission",
  "tray",
  "scheduler",
  "watcher",
  "first-poll",
]);

/** Finite not-exercised set for the safe profile (must not contribute to totals). */
export const NOT_EXERCISED_STARTUP_PHASES = Object.freeze([
  "updater",
  "helper-spawn",
  "helper-query",
  "helper-parse",
  "power-events",
  "global-shortcuts",
  "notification-permission",
  "auto-launch",
  "oauth",
  "shell-egress",
]);

/** Full phase vocabulary (executed ∪ not-exercised). */
export const STARTUP_PHASES = Object.freeze([
  ...EXECUTED_STARTUP_PHASES,
  ...NOT_EXERCISED_STARTUP_PHASES,
]);

/** @deprecated Synthetic maps must not drive native retention decisions. */
export function syntheticPhaseDurations() {
  const base = 8;
  return Object.fromEntries(STARTUP_PHASES.map((phase, i) => [phase, base + (i % 5) * 3]));
}

export function evaluateRetained(phaseMs, totalP95, totalCv) {
  if (typeof totalCv === "number" && totalCv >= 0.1) return rejectedByThreshold("cv-too-high");
  for (const [phase, ms] of Object.entries(phaseMs)) {
    if (NOT_EXERCISED_STARTUP_PHASES.includes(phase)) continue;
    if (ms >= 50 && totalP95 > 0 && ms / totalP95 >= 0.1) return retained(phase);
  }
  return rejectedByThreshold("no-phase-meets-threshold");
}

/** The first phase that failed, as the reason why the launch cannot be used. */
function failedPhase(rows) {
  const row = rows.find((r) => r.operation === "startup-phase" && r.outcome === "error");
  return row && protocolFailure(`failed-startup-phase:${row.phase}`);
}

/**
 * Parse a probe JSONL into executed phase durations and the time the launch took.
 * Rejects synthetic-only receipts for native classification.
 */
export function parseStartupTrace(jsonlText) {
  const trace = readTraceRows(jsonlText);
  if (!trace.ok) return trace;
  const failed = failedPhase(trace.rows);
  if (failed) return failed;
  const phases = {};
  const notExercised = new Set();
  // Phases overlap and leave gaps, so their sum is no time anybody waits.
  let firstStartMs = Infinity;
  let lastEndMs = -Infinity;
  for (const row of trace.rows) {
    if (row.operation !== "startup-phase" || typeof row.phase !== "string") continue;
    if (row.outcome === "not-exercised") {
      notExercised.add(row.phase);
    } else if (
      row.outcome === "ok" &&
      Number.isFinite(row.startMs) &&
      Number.isFinite(row.durationMs)
    ) {
      phases[row.phase] = (phases[row.phase] ?? 0) + row.durationMs;
      firstStartMs = Math.min(firstStartMs, row.startMs);
      lastEndMs = Math.max(lastEndMs, row.startMs + row.durationMs);
    }
  }
  for (const p of EXECUTED_STARTUP_PHASES) {
    if (!(p in phases)) return protocolFailure(`missing-executed-phase:${p}`);
  }
  // Suppressed phases must not appear as measured ok rows in safe profile.
  for (const p of NOT_EXERCISED_STARTUP_PHASES) {
    if (p in phases) return protocolFailure(`suppressed-phase-measured:${p}`);
  }
  return {
    ok: true,
    phases,
    totalMs: lastEndMs - firstStartMs,
    notExercised: [...notExercised],
  };
}

/** Statistics over parsed launches; the order of the launches does not matter. */
export function summarizeStartupSamples(samples) {
  const describe = (values) => {
    const { p50, p95, coefficientOfVariation: cv } = summarizeDurations(values);
    return { p50, p95, cv };
  };
  return {
    total: describe(samples.map((sample) => sample.totalMs)),
    phases: Object.fromEntries(
      EXECUTED_STARTUP_PHASES.map((p) => [p, describe(samples.map((s) => s.phases[p]))]),
    ),
  };
}

/** An app that failed to start exits with an error, and its trace says in which phase. */
function explainCrash(crash, tracePath) {
  if (!existsSync(tracePath)) return crash;
  const trace = readTraceRows(readFileSync(tracePath, "utf8"));
  return (trace.ok && failedPhase(trace.rows)) || crash;
}

/** Launch the app `SAMPLE_COUNT` times; the first launch without a usable trace ends the run. */
async function collectSamples(appPath, outputDir) {
  const samples = [];
  for (let i = 0; i < SAMPLE_COUNT; i++) {
    const sampleDir = join(outputDir, `sample-${i}`);
    const tracePath = join(sampleDir, PERF_TRACE_FILENAME);
    // The trace of an earlier run must not speak for a launch that leaves none.
    rmSync(tracePath, { force: true });
    const parsed = await runProbe({
      electronPath: appPath,
      mode: "startup",
      outputDir: sampleDir,
      timeoutMs: 90_000,
      parse: parseStartupTrace,
    });
    if (!parsed.ok) return parsed.reason === "crash" ? explainCrash(parsed, tracePath) : parsed;
    samples.push(parsed);
  }
  return { ok: true, samples };
}

async function measure(appPath, outputDir) {
  const collected = await collectSamples(appPath, outputDir);
  if (!collected.ok) return { outcome: collected };
  const { total, phases } = summarizeStartupSamples(collected.samples);
  const phaseMsP95 = Object.fromEntries(Object.entries(phases).map(([p, { p95 }]) => [p, p95]));
  return {
    outcome: evaluateRetained(phaseMsP95, total.p95, total.cv ?? 1),
    details: {
      sampleCount: SAMPLE_COUNT,
      total,
      phases,
      notExercised: [...NOT_EXERCISED_STARTUP_PHASES],
    },
  };
}

async function main() {
  const outputDir = resolveOutputDir(
    process.argv.slice(2),
    "gogmeet-performance-stability-hardening/task-7-startup",
  );
  const appPath = process.env["GOGMEET_APP_PATH"];

  const receipts = [];
  const exitCodes = [];
  for (const artifactPlatform of ["darwin", "win32"]) {
    const canRun = process.platform === artifactPlatform && appPath && existsSync(appPath);
    const { outcome, details } = canRun
      ? await measure(appPath, outputDir)
      : {
          outcome: blocked("native-runner-unavailable"),
          // Synthetic maps may appear for documentation only — never nativeExecuted.
          details: { syntheticReferenceOnly: syntheticPhaseDurations() },
        };
    exitCodes.push(exitCodeForOutcome(outcome));
    receipts.push({
      experiment: "startup-lifecycle",
      productChange: "none",
      probeProfile: "safe-lifecycle",
      ...receiptOutcome(outcome),
      hostPlatform: process.platform,
      hostArch: process.arch,
      artifactPlatform,
      artifactArch: process.arch,
      ...details,
    });
  }

  // writeReceiptJson writes receipt.json under evidenceDir and prints JSON once.
  writeReceiptJson(outputDir, receipts);
  return Math.max(...exitCodes);
}

if (isMainScript(import.meta.url)) {
  main()
    .then((code) => process.exit(typeof code === "number" ? code : 0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
