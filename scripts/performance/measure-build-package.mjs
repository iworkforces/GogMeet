#!/usr/bin/env node
/**
 * Clean build / package / artifact baselines (measurement only).
 * Builds only with GOGMEET_PERF_RUN_BUILD=1; without it there is nothing to report.
 * A complete run ends rejected with reason baseline-only: it never supports a product change.
 * Usage: bun run perf:build-package -- --output-dir <dir>
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { isMainScript } from "../entrypoint.mjs";
import { resolveOutputDir, summarizeDurations, writeReceiptJson } from "./helpers/stats.mjs";

const TARGETS = [
  { platform: "darwin", arch: "arm64" },
  { platform: "darwin", arch: "x64" },
  { platform: "win32", arch: "x64" },
  { platform: "win32", arch: "arm64" },
];

const PACKAGE_SCRIPTS = { darwin: "package:mac:dir", win32: "package:win:dir" };

const CLEAN_BUILDS = 5;

export function inventoryDir(dir) {
  if (!existsSync(dir)) return { fileCount: 0, totalBytes: 0, files: [] };
  const files = [];
  let totalBytes = 0;
  function walk(d) {
    let names;
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const p = join(d, name);
      let st;
      try {
        // The link itself: a macOS framework reaches the same files through several links.
        st = lstatSync(p);
      } catch {
        // Race — skip.
        continue;
      }
      if (st.isDirectory()) walk(p);
      else {
        files.push(p);
        totalBytes += st.size;
      }
    }
  }
  walk(dir);
  return { fileCount: files.length, totalBytes, files: files.slice(0, 20) };
}

/** Delete a generated folder, but only one that really lies inside the repository. */
export function removeGenerated(root, path) {
  // The parent's real path: a link on the way could lead anywhere, a link at the end only goes itself.
  const real = join(realpathSync(dirname(path)), basename(path));
  const inside = relative(realpathSync(root), real);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new Error(`Refusing to delete path outside the repository: ${path}`);
  }
  rmSync(real, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

function buildReceipts(host, measured) {
  return TARGETS.map((target) => {
    const own =
      measured !== null && target.platform === host.platform && target.arch === host.arch;
    const builds = own ? measured.builds : [];
    return {
      version: 1,
      experiment: "build-package-baseline",
      status: own ? "rejected" : "blocked",
      reason: own
        ? measured.reason
        : measured === null
          ? "requires-GOGMEET_PERF_RUN_BUILD=1"
          : "not-running-on-target-host",
      platform: target.platform,
      arch: target.arch,
      cleanBuildSamples: builds,
      cleanBuildStats:
        builds.length === CLEAN_BUILDS
          ? summarizeDurations(builds.map((sample) => sample.durationMs))
          : null,
      packageSamples: own ? measured.packages : [],
      note: "baseline-only receipts can never be retained for product optimization",
      productChange: "none",
    };
  });
}

/**
 * Time five clean builds and one directory package.
 * @param {object} opts
 * @param {string} opts.root - repository
 * @param {string} opts.platform - of this machine; results belong to it alone
 * @param {string} opts.arch
 * @param {(args: string[]) => number | null} opts.run - runs `bun` with these arguments, returns the exit code
 */
export function measureBuildPackage({ root, platform, arch, run }) {
  const measured = { builds: [], packages: [], reason: "baseline-only" };
  const conclude = () => ({
    receipts: buildReceipts({ platform, arch }, measured),
    exitCode: measured.reason === "baseline-only" ? 0 : 1,
  });
  if (!TARGETS.some((target) => target.platform === platform && target.arch === arch)) {
    return conclude();
  }

  /** Null if the command failed or left nothing: then there is no work whose time we could report. */
  const time = (args, output) => {
    const start = performance.now();
    const status = run(args);
    const durationMs = performance.now() - start;
    const { fileCount, totalBytes } = inventoryDir(output);
    return status === 0 && fileCount > 0 ? { durationMs, fileCount, totalBytes } : null;
  };

  const lib = join(root, "lib");
  for (let i = 0; i < CLEAN_BUILDS; i++) {
    removeGenerated(root, lib);
    const sample = time(["run", "build"], lib);
    if (sample === null) {
      measured.reason = "build-failed";
      return conclude();
    }
    measured.builds.push(sample);
  }

  // A folder of its own under the ignored `dist/`, so that no existing package is touched.
  mkdirSync(join(root, "dist"), { recursive: true });
  const packageDir = mkdtempSync(join(root, "dist", "perf-package-"));
  try {
    const output = `--config.directories.output=dist/${basename(packageDir)}`;
    const sample = time(["run", PACKAGE_SCRIPTS[platform], output], packageDir);
    if (sample === null) measured.reason = "package-failed";
    else measured.packages.push(sample);
  } finally {
    removeGenerated(root, packageDir);
  }
  return conclude();
}

function main() {
  const evidenceDir = resolveOutputDir(
    process.argv.slice(2),
    "gogmeet-performance/task-15-build-package-measurement",
  );
  const host = { platform: process.platform, arch: process.arch };
  const root = process.cwd();
  const { receipts, exitCode } =
    process.env["GOGMEET_PERF_RUN_BUILD"] === "1"
      ? measureBuildPackage({
          ...host,
          root,
          // stdout belongs to the receipt, so the commands write to stderr.
          run: (args) => spawnSync("bun", args, { cwd: root, stdio: ["ignore", 2, 2] }).status,
        })
      : { receipts: buildReceipts(host, null), exitCode: 0 };

  writeReceiptJson(evidenceDir, receipts);
  process.exit(exitCode);
}

if (isMainScript(import.meta.url)) main();
