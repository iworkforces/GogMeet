#!/usr/bin/env node
/**
 * Run every packaged probe of this system, each in its own process, then check all receipts.
 * A failed probe does not stop the next one; the run fails at the end with a list.
 *
 * Usage: GOGMEET_APP_PATH=<packaged binary> node scripts/performance/run-native-lab.mjs --output-dir <dir>
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isMainScript } from "../entrypoint.mjs";
import { resolveOutputDir } from "./helpers/stats.mjs";

const PROBES = {
  darwin: [{ name: "startup" }, { name: "tray" }, { name: "alert" }],
  win32: [
    { name: "startup" },
    { name: "tray" },
    { name: "alert" },
    { name: "safe-storage" },
    {
      // An arm64 package cannot run on an x64 machine, and the receipt has to say so.
      name: "safe-storage-arm64-blocked",
      harness: "safe-storage",
      env: { GOGMEET_ARTIFACT_ARCH: "arm64" },
      expectBlocked: process.arch !== "arm64",
    },
  ],
};

/**
 * Everything that is wrong with one probe's result; empty if it can be trusted.
 * @param {object} result
 * @param {{ name: string, expectBlocked?: boolean }} result.probe
 * @param {number | null} result.exitCode
 * @param {string | null} result.receiptText - null if the file is missing
 * @param {string} result.platform - of this machine
 * @returns {string[]}
 */
export function checkProbe({ probe, exitCode, receiptText, platform }) {
  let entries = [];
  const problems = [];
  if (receiptText === null) {
    problems.push("no receipt");
  } else {
    try {
      entries = [JSON.parse(receiptText)].flat();
    } catch {
      problems.push("unreadable receipt");
    }
  }

  if (entries.some((entry) => entry.productChange !== "none")) {
    problems.push("productChange is not none");
  }
  // The startup receipt has an entry per system; the others are blocked here by design.
  const own = entries.filter((entry) => (entry.artifactPlatform ?? platform) === platform);
  for (const { status, reason } of own) {
    if (probe.expectBlocked && status !== "blocked") {
      problems.push(`expected blocked, got ${status}`);
    } else if (!probe.expectBlocked && status === "blocked") {
      problems.push(`unexpected blocked: ${reason}`);
    }
  }
  if (exitCode !== 0) {
    const reasons = own.map((entry) => entry.reason).join(", ");
    problems.unshift(`exit code ${exitCode}${reasons && `: ${reasons}`}`);
  }
  const measured = own.some((entry) => entry.nativeExecuted === true);
  if (problems.length === 0 && !probe.expectBlocked && !measured) {
    problems.push("nothing was measured natively");
  }
  return problems;
}

function main() {
  const outputDir = resolveOutputDir(process.argv.slice(2), "local/native-lab");
  const probes = PROBES[process.platform];
  if (probes === undefined) throw new Error(`no packaged probes for ${process.platform}`);

  const lines = ["### Native probes", ""];
  let failed = false;
  for (const probe of probes) {
    const probeDir = join(outputDir, probe.name);
    const { status: exitCode } = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, `measure-${probe.harness ?? probe.name}.mjs`),
        "--output-dir",
        probeDir,
      ],
      { env: { ...process.env, ...probe.env }, stdio: ["ignore", "inherit", "inherit"] },
    );
    const receipt = join(probeDir, "receipt.json");
    const problems = checkProbe({
      probe,
      exitCode,
      receiptText: existsSync(receipt) ? readFileSync(receipt, "utf8") : null,
      platform: process.platform,
    });
    if (problems.length > 0) failed = true;
    lines.push(
      problems.length > 0 ? `- FAILED ${probe.name}: ${problems.join("; ")}` : `- ok ${probe.name}`,
    );
  }

  const summary = `${lines.join("\n")}\n`;
  process.stdout.write(summary);
  const summaryFile = process.env["GITHUB_STEP_SUMMARY"];
  if (summaryFile) appendFileSync(summaryFile, summary);
  process.exitCode = failed ? 1 : 0;
}

if (isMainScript(import.meta.url)) main();
