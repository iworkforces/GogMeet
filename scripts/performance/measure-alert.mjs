#!/usr/bin/env node
/**
 * Packaged alert lifecycle measurement via GOGMEET_PERF_PROBE=alert.
 *
 * Usage: bun run perf:alert -- --output-dir <dir>
 * Optional: GOGMEET_APP_PATH=/path/to/packaged/binary
 */
import { existsSync } from "node:fs";
import { isMainScript } from "../entrypoint.mjs";
import {
  blocked,
  protocolFailure,
  rejectedByThreshold,
  resolveOutputDir,
  retained,
  summarizeDurations,
  writeOutcomeReceipt,
} from "./helpers/stats.mjs";
import { readTraceRows, runProbe } from "./helpers/packaged-probe.mjs";

/** Alerts that were shown and dismissed, per sequence. A probe that ended early leaves fewer. */
export const MIN_ALERT_SAMPLES = 20;

export function syntheticAlertPayload(seed) {
  return {
    marker: `syn-${seed}`,
    hasJoin: seed % 2 === 0,
    screenW: 1440,
    screenH: 900,
  };
}

/** @deprecated Array work is never native evidence. */
export function timeVariant(variant, cycles) {
  const durations = [];
  for (let i = 0; i < cycles; i++) {
    const payload = syntheticAlertPayload(i);
    const start = performance.now();
    void JSON.stringify(payload);
    const n = variant === "destroy-recreate" ? 200 : 40;
    const work = new Array(n).fill(0).map((_, j) => j * (i + 1));
    void work.reduce((a, b) => a + b, 0);
    durations.push(performance.now() - start);
  }
  return durations;
}

export function parseAlertTrace(jsonlText) {
  const trace = readTraceRows(jsonlText);
  if (!trace.ok) return trace;
  const durationsOf = (sequence) =>
    trace.rows
      .filter((row) => row.operation === "alert-lifecycle" && row.count === sequence)
      .map((row) => row.durationMs)
      .filter(Number.isFinite);
  const reuse = durationsOf(1);
  const destroyBetween = durationsOf(2);
  if (reuse.length === 0 && destroyBetween.length === 0) return protocolFailure("no-alert-rows");
  // One sequence alone cannot be compared with anything.
  if (reuse.length === 0 || destroyBetween.length === 0) {
    return protocolFailure("missing-alert-sequence");
  }
  if (reuse.length < MIN_ALERT_SAMPLES) return protocolFailure("insufficient-alert-samples:reuse");
  if (destroyBetween.length < MIN_ALERT_SAMPLES) {
    return protocolFailure("insufficient-alert-samples:destroy-between");
  }
  return { ok: true, reuse, destroyBetween };
}

export function evaluateAlertRetained(reuseStats, destroyStats) {
  const p50Improve =
    destroyStats.p50 > 0 ? (destroyStats.p50 - reuseStats.p50) / destroyStats.p50 : 0;
  const p50Abs = destroyStats.p50 - reuseStats.p50;
  if (p50Improve < 0.2 || p50Abs < 25) return rejectedByThreshold("p50-improvement");
  if (reuseStats.cv != null && reuseStats.cv >= 0.1) return rejectedByThreshold("cv");
  return retained("thresholds-met");
}

function stats(durations) {
  const { sampleCount, p50, p95, coefficientOfVariation: cv } = summarizeDurations(durations);
  return { sampleCount, p50, p95, cv };
}

async function main() {
  const outputDir = resolveOutputDir(
    process.argv.slice(2),
    "gogmeet-performance-stability-hardening/task-9-alert",
  );
  const appPath = process.env["GOGMEET_APP_PATH"];
  const conclude = (outcome, details) =>
    writeOutcomeReceipt(outputDir, "alert-lifecycle", outcome, {
      hostPlatform: process.platform,
      hostArch: process.arch,
      artifactArch: process.arch,
      ...details,
    });

  if (!appPath || !existsSync(appPath)) return conclude(blocked("native-runner-unavailable"));

  const parsed = await runProbe({
    electronPath: appPath,
    mode: "alert",
    outputDir,
    timeoutMs: 120_000,
    parse: parseAlertTrace,
  });
  if (!parsed.ok) return conclude(parsed);

  const hideReuse = stats(parsed.reuse);
  const destroyBetween = stats(parsed.destroyBetween);
  return conclude(evaluateAlertRetained(hideReuse, destroyBetween), { hideReuse, destroyBetween });
}

if (isMainScript(import.meta.url)) {
  main()
    .then((code) => process.exit(typeof code === "number" ? code : 0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
