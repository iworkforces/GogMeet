#!/usr/bin/env node
/**
 * Packaged tray rebuild measurement via GOGMEET_PERF_PROBE=tray.
 * Synthetic array timing is never accepted as native success.
 *
 * Usage: bun run perf:tray -- --output-dir <dir>
 * Optional: GOGMEET_APP_PATH=/path/to/packaged/binary
 */
import { existsSync } from "node:fs";
import { isMainScript } from "../entrypoint.mjs";
import {
  blocked,
  protocolFailure,
  receiptOutcome,
  rejectedByThreshold,
  resolveOutputDir,
  retained,
  summarizeDurations,
  writeOutcomeReceipt,
} from "./helpers/stats.mjs";
import { readTraceRows, runProbe } from "./helpers/packaged-probe.mjs";

export const TRAY_SIZES = Object.freeze([20, 200, 1000]);

/** @deprecated Synthetic dual-rebuild map — not native evidence. */
export function simulatePollRebuilds(eventCounts) {
  const rebuilds = [];
  for (const n of eventCounts) {
    rebuilds.push({ source: "meeting-list-updated", eventCount: n, order: rebuilds.length });
    rebuilds.push({ source: "status-or-explicit", eventCount: n, order: rebuilds.length });
  }
  return rebuilds;
}

/** @deprecated Synthetic JSON timing — not native evidence. */
export function timeSyntheticBuild(eventCount, iterations = 30) {
  const durations = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    const template = Array.from({ length: eventCount }, (_, j) => ({
      label: `Meeting ${j}`,
      enabled: true,
      type: "normal",
    }));
    void JSON.stringify(template);
    durations.push(performance.now() - start);
  }
  return durations;
}

/**
 * What became of the probe's requests, by menu size. The tray writes one row per rebuild, and the
 * probe one per request before it, so a rebuild answers every request since the last one. Forced
 * rebuilds cannot be skipped and only give the time a menu takes.
 */
export function parseTrayTrace(jsonlText) {
  const trace = readTraceRows(jsonlText);
  if (!trace.ok) return trace;
  const sizes = Object.fromEntries(
    TRAY_SIZES.map((size) => [
      size,
      { signalsSent: 0, merged: 0, skipped: 0, installed: 0, forcedMs: [] },
    ]),
  );
  let asked = false;
  let waiting = [];
  for (const row of trace.rows) {
    if (row.operation === "tray-request") {
      if (!TRAY_SIZES.includes(row.count)) return protocolFailure("unknown-tray-size");
      asked = true;
      waiting.push(row);
      continue;
    }
    // The tray builds its first menu before the first request.
    if (row.operation !== "tray-rebuild" || !asked) continue;
    if (waiting.length === 0) return protocolFailure("unrequested-tray-rebuild");

    const [{ count: size }] = waiting;
    const signals = waiting.filter((request) => request.phase === "signal").length;
    const forced = signals < waiting.length;
    waiting = [];
    const skipped = !forced && row.count === 0 && row.durationMs === 0;
    if (!skipped && row.count !== size) return protocolFailure("tray-size-mismatch");

    const seen = sizes[size];
    seen.signalsSent += signals;
    if (forced) seen.forcedMs.push(row.durationMs);
    else if (skipped) seen.skipped += 1;
    else seen.installed += 1;
    seen.merged = seen.signalsSent - seen.skipped - seen.installed;
  }
  if (waiting.length > 0) return protocolFailure("unanswered-tray-request");

  const answered = ({ skipped, installed }) => skipped + installed;
  if (!Object.values(sizes).some(answered)) return protocolFailure("no-tray-signals");
  const incomplete = TRAY_SIZES.filter(
    (size) => answered(sizes[size]) === 0 || sizes[size].forcedMs.length === 0,
  );
  if (incomplete.length > 0) return protocolFailure(`incomplete-tray-size:${incomplete.join(",")}`);
  return { ok: true, sizes };
}

export function evaluateTrayRetained({ duplicatePairRate, projectedReduction, p95SavingMs, cv }) {
  if (duplicatePairRate < 0.5) return rejectedByThreshold("duplicate-pair-rate");
  if (projectedReduction < 0.25) return rejectedByThreshold("projected-reduction");
  if (p95SavingMs < 1) return rejectedByThreshold("p95-saving");
  if (typeof cv === "number" && cv >= 0.1) return rejectedByThreshold("cv");
  return retained("thresholds-met");
}

/** Judge each menu size by itself; together, 20 and 1,000 meetings always vary too much. */
export function judgeTraySizes(sizes) {
  const total = { signalsSent: 0, merged: 0, skipped: 0, installed: 0 };
  const judged = {};
  const met = [];
  // Observed skips only — never floor the rate to invent retention.
  const rateOf = ({ skipped, installed }) => skipped / (skipped + installed);
  for (const [size, { forcedMs, ...signals }] of Object.entries(sizes)) {
    for (const name of Object.keys(total)) total[name] += signals[name];
    const duplicatePairRate = rateOf(signals);
    const { sampleCount, p50, p95, coefficientOfVariation: cv } = summarizeDurations(forcedMs);
    // Projected reduction from observed skips; p95Saving uses the p95 of a rebuild as lower bound.
    const outcome = evaluateTrayRetained({
      duplicatePairRate,
      projectedReduction: duplicatePairRate,
      p95SavingMs: p95,
      cv,
    });
    if (outcome.ok) met.push(size);
    const { status, reason } = receiptOutcome(outcome);
    judged[size] = { ...signals, duplicatePairRate, sampleCount, p50, p95, cv, status, reason };
  }
  const outcome =
    met.length > 0
      ? retained(`thresholds-met:${met.join(",")}`)
      : rejectedByThreshold("no-size-meets-thresholds");
  return { outcome, details: { ...total, duplicatePairRate: rateOf(total), sizes: judged } };
}

async function main() {
  const outputDir = resolveOutputDir(
    process.argv.slice(2),
    "gogmeet-performance-stability-hardening/task-8-tray",
  );
  const appPath = process.env["GOGMEET_APP_PATH"];
  const conclude = (outcome, details) =>
    writeOutcomeReceipt(outputDir, "tray-menu-rebuild", outcome, {
      hostPlatform: process.platform,
      hostArch: process.arch,
      artifactArch: process.arch,
      ...details,
    });

  if (!appPath || !existsSync(appPath)) {
    return conclude(blocked("native-runner-unavailable"), {
      // Reference only — not native.
      syntheticReferenceOnly: {
        rebuildsPerSuccessfulPoll: 2,
        sizes: TRAY_SIZES,
      },
    });
  }

  const parsed = await runProbe({
    electronPath: appPath,
    mode: "tray",
    outputDir,
    timeoutMs: 90_000,
    parse: parseTrayTrace,
  });
  if (!parsed.ok) return conclude(parsed);

  const { outcome, details } = judgeTraySizes(parsed.sizes);
  return conclude(outcome, details);
}

if (isMainScript(import.meta.url)) {
  main()
    .then((code) => process.exit(typeof code === "number" ? code : 0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
