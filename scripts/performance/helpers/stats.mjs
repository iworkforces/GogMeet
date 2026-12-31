/** Shared stats helpers for measurement scripts. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export function coefficientOfVariation(values) {
  if (values.length < 2) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  if (mean === 0) return null;
  const variance = values.reduce((acc, d) => acc + (d - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance) / mean;
}

export function summarizeDurations(durations) {
  const sorted = [...durations].sort((a, b) => a - b);
  return {
    sampleCount: sorted.length,
    min: sorted[0] ?? null,
    max: sorted[sorted.length - 1] ?? null,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    // Of the sorted values, so that rounding does not depend on the order of the samples.
    coefficientOfVariation: coefficientOfVariation(sorted),
  };
}

/** `--output-dir <dir>`, or the harness's own folder under `.omo/evidence/`. */
export function resolveOutputDir(argv, defaultFolder) {
  const flag = argv.lastIndexOf("--output-dir");
  const requested = flag === -1 ? undefined : argv[flag + 1];
  return requested ? requested : join(process.cwd(), ".omo/evidence", defaultFolder);
}

export function writeReceiptJson(evidenceDir, receipt) {
  mkdirSync(evidenceDir, { recursive: true });
  const body = `${JSON.stringify(receipt, null, 2)}\n`;
  writeFileSync(join(evidenceDir, "receipt.json"), body);
  process.stdout.write(body);
}

/**
 * How a measurement ended. Whoever creates a reason also gives it its kind, so a new reason
 * cannot count as a success because nobody added its text to a list:
 * - `blocked`: nothing was launched, a prerequisite is missing
 * - `retained` / `threshold`: a complete measurement, kept or rejected by a limit
 * - `failure`: the probe was launched and left no usable measurement
 */
export const blocked = (reason) => ({ ok: false, kind: "blocked", reason });
export const retained = (reason) => ({ ok: true, kind: "retained", reason });
export const rejectedByThreshold = (reason) => ({ ok: false, kind: "threshold", reason });
export const protocolFailure = (reason) => ({ ok: false, kind: "failure", reason });

const SUCCESSFUL_KINDS = new Set(["blocked", "retained", "threshold"]);

/** Exit code for all packaged harnesses. Anything unclassified is a failure. */
export function exitCodeForOutcome(outcome) {
  return SUCCESSFUL_KINDS.has(outcome?.kind) ? 0 : 1;
}

/** The part of a receipt that says how the measurement ended. */
export function receiptOutcome({ kind, reason }) {
  return {
    status: kind === "blocked" || kind === "retained" ? kind : "rejected",
    reason,
    nativeExecuted: kind !== "blocked",
  };
}

/** Write the receipt before anything else: it is what explains a failure. Returns the exit code. */
export function writeOutcomeReceipt(evidenceDir, experiment, outcome, fields) {
  writeReceiptJson(evidenceDir, {
    experiment,
    productChange: "none",
    ...receiptOutcome(outcome),
    ...fields,
  });
  return exitCodeForOutcome(outcome);
}
