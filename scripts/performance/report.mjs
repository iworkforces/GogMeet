#!/usr/bin/env node
/**
 * Aggregate opt-in perf trace JSONL into p50/p95/min/max/sampleCount.
 * Usage: bun run perf:report -- --fixture synthetic
 *        bun run perf:report -- --stdin < traces.jsonl
 *        bun run perf:report -- --stdin --table < traces.jsonl
 */
import { createInterface } from "node:readline";
import { stdin as input } from "node:process";
import { summarizeDurations } from "./helpers/stats.mjs";

const OPERATIONS = new Set([
  "google-http",
  "swift-helper",
  "calendar-poll",
  "scheduler-plan",
  "tray-rebuild",
  "tray-request",
  "startup-phase",
  "probe-terminal",
  "alert-lifecycle",
  "safe-storage",
  "build-package",
  "synthetic",
]);

const STARTUP_PHASES = new Set([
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

/** Operations whose rows name their phase. The name becomes part of a group's name. */
const PHASES = {
  "startup-phase": STARTUP_PHASES,
  "safe-storage": new Set(["auth-save", "auth-load", "cache-save", "cache-load"]),
  "tray-request": new Set(["signal", "forced"]),
};

const FORBIDDEN = /token|authorization|email|password|secret|title|description|meet\.google|pkce|verifier/i;

function validateRow(row) {
  if (row === null || typeof row !== "object") return "not-object";
  if (row.version !== 1) return "bad-version";
  if (!OPERATIONS.has(row.operation)) return "unknown-operation";
  const outcomes = new Set(["ok", "error", "not-exercised", "dropped"]);
  if (!outcomes.has(row.outcome)) return "bad-outcome";
  if (!Number.isFinite(row.startMs) || !Number.isFinite(row.durationMs)) return "non-finite";
  if (row.durationMs < 0) return "negative-duration";
  // Becomes part of a group's name, so it must never carry text.
  if (row.count !== undefined && !Number.isFinite(row.count)) return "bad-count";
  const phases = PHASES[row.operation];
  if (phases ? !phases.has(row.phase) : row.phase !== undefined) return "bad-phase";
  if (row.operation === "probe-terminal") {
    for (const k of ["acceptedRows", "droppedRows", "acceptedBytes", "droppedBytes"]) {
      if (!Number.isFinite(row[k]) || row[k] < 0) return "bad-terminal-meta";
    }
  }
  const text = JSON.stringify(row);
  if (FORBIDDEN.test(text)) return "forbidden-value";
  for (const key of Object.keys(row)) {
    if (FORBIDDEN.test(key)) return "forbidden-key";
  }
  return null;
}

async function readRowsFromStdin() {
  const rows = [];
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      console.error("[perf:report] malformed JSONL line");
      process.exit(1);
    }
    const err = validateRow(parsed);
    if (err) {
      console.error(`[perf:report] invalid row: ${err}`);
      process.exit(1);
    }
    rows.push(parsed);
  }
  return rows;
}

function syntheticRows() {
  const now = Date.now();
  return Array.from({ length: 30 }, (_, i) => ({
    version: 1,
    operation: "synthetic",
    outcome: "ok",
    startMs: now + i,
    durationMs: 10 + (i % 7),
    platform: process.platform,
    arch: process.arch,
    powerMode: "unknown",
  }));
}

/** Phases, storage operations, menu sizes and alert sequences are different measurements and get a group each. */
function groupOf(row) {
  if (row.phase !== undefined) return `${row.operation}/${row.phase}`;
  const perCount = row.operation === "tray-rebuild" || row.operation === "alert-lifecycle";
  return perCount && row.count !== undefined ? `${row.operation}/${row.count}` : row.operation;
}

/** Why a row is no measurement, or null if it is one. */
function exclusionOf(row) {
  if (row.operation === "probe-terminal") return "closing";
  if (row.outcome === "not-exercised") return "notExercised";
  if (row.outcome === "dropped") return "dropped";
  // Says what the tray probe asked for. The rebuild that answers it has its own row.
  if (row.operation === "tray-request") return "trayRequest";
  const skipped = row.operation === "tray-rebuild" && row.count === 0 && row.durationMs === 0;
  return skipped ? "skippedRebuild" : null;
}

/** Rows are written when an operation ends, so neither their order nor their start times matter. */
function buildReport(rows) {
  const groups = new Map();
  const excludedRows = {
    closing: 0,
    notExercised: 0,
    skippedRebuild: 0,
    trayRequest: 0,
    dropped: 0,
  };
  let droppedRows = 0;
  for (const row of rows) {
    const exclusion = exclusionOf(row);
    if (exclusion !== null) {
      excludedRows[exclusion] += 1;
      if (exclusion === "closing") droppedRows += row.droppedRows;
      continue;
    }
    const name = groupOf(row);
    const group = groups.get(name) ?? { durations: [], errorCount: 0 };
    groups.set(name, group);
    if (row.outcome === "error") group.errorCount += 1;
    else group.durations.push(row.durationMs);
  }

  const operations = {};
  for (const [name, { durations, errorCount }] of groups) {
    const summary = summarizeDurations(durations);
    const cv = summary.coefficientOfVariation;
    operations[name] = { ...summary, errorCount, varianceInvalid: cv !== null && cv >= 0.1 };
  }
  return { version: 1, operations, excludedRows, droppedRows };
}

/** Markdown for a review. */
function formatTable({ operations, excludedRows, droppedRows }) {
  const cell = (value) => (value === null ? "-" : value.toFixed(2));
  const excluded = Object.entries(excludedRows).map(([kind, count]) => `${kind} ${count}`);
  return [
    "| Operation | Samples | Errors | min | p50 | p95 | max | CV |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...Object.entries(operations).map(
      ([name, o]) =>
        `| ${name} | ${o.sampleCount} | ${o.errorCount} | ${[o.min, o.p50, o.p95, o.max, o.coefficientOfVariation].map(cell).join(" | ")} |`,
    ),
    "",
    `Times in ms. Excluded rows: ${excluded.join(", ")}. Rows dropped by the trace: ${droppedRows}.`,
  ].join("\n");
}

async function main() {
  const args = process.argv.slice(2);
  const fixtureIdx = args.indexOf("--fixture");
  const rows =
    fixtureIdx >= 0 && args[fixtureIdx + 1] === "synthetic"
      ? syntheticRows()
      : await readRowsFromStdin();

  const report = buildReport(rows);
  if (Object.keys(report.operations).length === 0) {
    console.error("[perf:report] no samples");
    process.exit(1);
  }

  const text = args.includes("--table") ? formatTable(report) : JSON.stringify(report, null, 2);
  process.stdout.write(`${text}\n`);
}

main().catch((err) => {
  console.error("[perf:report]", err instanceof Error ? err.message : err);
  process.exit(1);
});
