#!/usr/bin/env node
/**
 * Packaged Windows safeStorage measurement via real token/cache adapters.
 *
 * Usage: bun run perf:safe-storage -- --output-dir <dir>
 * Optional: GOGMEET_APP_PATH=/path/to/packaged/binary (Windows x64 host only for native)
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

/** One store call each, named as in `PERF_TRACE_STORAGE_PHASES` of the app. */
const STORAGE_OPERATIONS = ["auth-save", "auth-load", "cache-save", "cache-load"];
const MIN_CYCLES = 10;

export function classifyStorageFailure(opts) {
  const { fileExists, encryptionAvailable, decryptThrows, payloadValid } = opts;
  if (!fileExists) return { reason: "missing", preservedCiphertext: false, unlink: false };
  if (!encryptionAvailable) {
    return { reason: "secure-storage-unavailable", preservedCiphertext: true, unlink: false };
  }
  if (decryptThrows) return { reason: "decrypt", preservedCiphertext: true, unlink: false };
  if (!payloadValid) return { reason: "malformed", preservedCiphertext: true, unlink: false };
  return { reason: "ok", preservedCiphertext: true, unlink: false };
}

export function assertNeverUnlinksOnTemporary(result) {
  return result.unlink === false && result.preservedCiphertext === true;
}

/** Durations by operation. A row that covers several store calls says nothing about any of them. */
export function parseSafeStorageTrace(jsonlText) {
  const trace = readTraceRows(jsonlText);
  if (!trace.ok) return trace;
  const durations = Object.fromEntries(STORAGE_OPERATIONS.map((name) => [name, []]));
  for (const { operation, phase, durationMs } of trace.rows) {
    if (operation !== "safe-storage") continue;
    if (phase === undefined) return protocolFailure("combined-storage-trace");
    if (!STORAGE_OPERATIONS.includes(phase)) return protocolFailure("unknown-storage-operation");
    if (Number.isFinite(durationMs)) durations[phase].push(durationMs);
  }
  const withFewerThan = (count) =>
    STORAGE_OPERATIONS.filter((name) => durations[name].length < count).join(",");
  const missing = withFewerThan(1);
  if (missing) return protocolFailure(`missing-storage-operation:${missing}`);
  const short = withFewerThan(MIN_CYCLES);
  if (short) return protocolFailure(`insufficient-cycles:${short}`);
  return { ok: true, durations };
}

/** The limits for the samples of one operation. */
export function evaluateSafeStorageRetained(durations) {
  const { p95, coefficientOfVariation: cv } = summarizeDurations(durations);
  const slow = durations.filter((d) => d >= 10).length;
  if ((p95 ?? 0) < 10) return rejectedByThreshold("p95-below-10ms");
  if (slow < 5) return rejectedByThreshold("slow-cycle-count");
  if (typeof cv === "number" && cv >= 0.1) return rejectedByThreshold("cv");
  return retained("thresholds-met");
}

/** Judge each operation by itself. The outcome names those that met the limits. */
export function judgeStorageOperations(durations) {
  const operations = {};
  const met = [];
  for (const name of STORAGE_OPERATIONS) {
    const { sampleCount, p50, p95, coefficientOfVariation: cv } = summarizeDurations(
      durations[name],
    );
    const outcome = evaluateSafeStorageRetained(durations[name]);
    if (outcome.ok) met.push(name);
    const { status, reason } = receiptOutcome(outcome);
    operations[name] = { sampleCount, p50, p95, cv, status, reason };
  }
  const outcome =
    met.length > 0
      ? retained(`thresholds-met:${met.join(",")}`)
      : rejectedByThreshold("no-operation-meets-threshold");
  return { outcome, operations };
}

async function main() {
  const outputDir = resolveOutputDir(
    process.argv.slice(2),
    "gogmeet-performance-stability-hardening/task-10-safe-storage",
  );
  const appPath = process.env["GOGMEET_APP_PATH"];
  const hostPlatform = process.platform;
  const hostArch = process.arch;
  const artifactArch = process.env["GOGMEET_ARTIFACT_ARCH"] ?? hostArch;
  const conclude = (outcome, details) =>
    writeOutcomeReceipt(outputDir, "safe-storage", outcome, {
      hostPlatform,
      hostArch,
      artifactArch,
      ...details,
    });

  // Characterization: temporary unavailability never unlinks.
  const temporaryCases = [
    classifyStorageFailure({
      fileExists: true,
      encryptionAvailable: false,
      decryptThrows: false,
      payloadValid: true,
    }),
    classifyStorageFailure({
      fileExists: true,
      encryptionAvailable: true,
      decryptThrows: true,
      payloadValid: true,
    }),
  ];
  if (!temporaryCases.every(assertNeverUnlinksOnTemporary)) {
    return conclude(protocolFailure("unlink-on-temporary"), { nativeExecuted: false });
  }

  if (hostPlatform !== "win32") {
    return conclude(blocked("native-runner-unavailable"), { detail: "Windows-only native probe" });
  }

  // Cross-built arm64 on x64 host is blocked.
  if (artifactArch !== hostArch) {
    return conclude(blocked("native-runner-unavailable"), { detail: "host/artifact arch mismatch" });
  }

  if (!appPath || !existsSync(appPath)) return conclude(blocked("native-runner-unavailable"));

  const parsed = await runProbe({
    electronPath: appPath,
    mode: "safe-storage",
    outputDir,
    timeoutMs: 90_000,
    parse: parseSafeStorageTrace,
  });
  if (!parsed.ok) return conclude(parsed);

  const { outcome, operations } = judgeStorageOperations(parsed.durations);
  return conclude(outcome, { operations });
}

if (isMainScript(import.meta.url)) {
  main()
    .then((code) => process.exit(typeof code === "number" ? code : 0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
