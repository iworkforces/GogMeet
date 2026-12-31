/**
 * Parent-side launch/cleanup for packaged performance probes.
 * Trusts only script-level --output-dir; product writes fixed JSONL under isolated userData.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  mkdirSync,
  copyFileSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join, basename, resolve } from "node:path";
import { tmpdir } from "node:os";
import { blocked, protocolFailure } from "./stats.mjs";

export const PERF_PROBE_USER_DATA_PREFIX = "gogmeet-perf-probe-";
export const PERF_TRACE_FILENAME = "gogmeet-perf-trace-v1.jsonl";
export const DEFAULT_PROBE_TIMEOUT_MS = 90_000;
/** Time a probe has to quit after its limit before it is killed. */
export const KILL_GRACE_MS = 5_000;

export const PERF_PROBE_MODES = new Set(["startup", "tray", "alert", "safe-storage"]);

/**
 * @param {string} mode
 * @returns {boolean}
 */
export function isValidProbeMode(mode) {
  return PERF_PROBE_MODES.has(mode);
}

/**
 * Create an isolated userData directory under os.tmpdir() with the required prefix.
 * @returns {string}
 */
export function createProbeUserDataDir() {
  return mkdtempSync(join(tmpdir(), PERF_PROBE_USER_DATA_PREFIX));
}

/**
 * Recursively delete a probe userData root. Safe if missing.
 * @param {string} root
 */
export function cleanupProbeUserDataDir(root) {
  if (typeof root !== "string" || root.length === 0) return;
  const resolved = resolve(root);
  const tmp = resolve(tmpdir());
  if (!basename(resolved).startsWith(PERF_PROBE_USER_DATA_PREFIX)) {
    throw new Error(`Refusing to delete non-probe path: ${resolved}`);
  }
  // Separator-safe containment (avoid /tmp matching /tmp-evil).
  const sep = resolved.includes("\\") && !resolved.includes("/") ? "\\" : "/";
  const tmpPrefix = tmp.endsWith(sep) ? tmp : tmp + sep;
  if (resolved !== tmp && !resolved.startsWith(tmpPrefix)) {
    throw new Error(`Refusing to delete path outside tmpdir: ${resolved}`);
  }
  // Helper processes may still be closing files for a moment after the app has gone.
  rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/**
 * End a probe that passed its limit. Windows has no SIGTERM, and a plain kill there leaves
 * Electron's helper processes behind, so the whole tree goes at once.
 */
function endProbe(child, signal) {
  if (process.platform === "win32") {
    const tree = ["/PID", String(child.pid), "/T", "/F"];
    if (spawnSync("taskkill", tree, { stdio: "ignore" }).status === 0) return;
  }
  child.kill(signal);
}

/**
 * @param {object} opts
 * @param {string} opts.electronPath - packaged app binary or electron executable
 * @param {string[]} [opts.appArgs]
 * @param {string} opts.mode
 * @param {string} opts.userDataDir
 * @param {string} opts.outputDir - trusted script-level evidence dir
 * @param {number} [opts.timeoutMs]
 * @param {Record<string, string>} [opts.env]
 * @returns {Promise<{ status: 'ok'|'blocked'|'timeout'|'crash', exitCode: number|null, tracePath: string|null, userDataDir: string, reason?: string }>}
 */
export async function launchPackagedProbe(opts) {
  const {
    electronPath,
    appArgs = [],
    mode,
    userDataDir,
    outputDir,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    env = {},
  } = opts;

  if (!isValidProbeMode(mode)) {
    return {
      status: "blocked",
      exitCode: null,
      tracePath: null,
      userDataDir,
      reason: "mode-invalid",
    };
  }
  if (!existsSync(electronPath)) {
    return {
      status: "blocked",
      exitCode: null,
      tracePath: null,
      userDataDir,
      reason: "native-runner-unavailable",
    };
  }

  mkdirSync(outputDir, { recursive: true });

  const childEnv = {
    ...process.env,
    ...env,
    GOGMEET_PERF_PROBE: mode,
    GOGMEET_PERF_TRACE: "1",
  };

  const args = [...appArgs, `--user-data-dir=${userDataDir}`];

  return await new Promise((resolvePromise) => {
    // Nobody reads the probe's output, and a full pipe would block it.
    const child = spawn(electronPath, args, { env: childEnv, stdio: "ignore" });

    let timedOut = false;
    let killTimer;
    const limitTimer = setTimeout(() => {
      timedOut = true;
      endProbe(child, "SIGTERM");
      killTimer = setTimeout(() => {
        // `child.killed` only says that a signal was sent, not that the process has ended.
        if (child.exitCode === null && child.signalCode === null) endProbe(child, "SIGKILL");
      }, KILL_GRACE_MS);
    }, timeoutMs);

    const settle = (outcome) => {
      clearTimeout(limitTimer);
      clearTimeout(killTimer);
      resolvePromise({ ...outcome, userDataDir });
    };

    child.on("error", (err) => {
      settle({
        status: "crash",
        exitCode: null,
        tracePath: null,
        reason: `spawn-failed:${err.code}`,
      });
    });

    child.on("exit", (code) => {
      const src = join(userDataDir, PERF_TRACE_FILENAME);
      let tracePath = null;
      if (existsSync(src)) {
        const dest = join(outputDir, PERF_TRACE_FILENAME);
        try {
          copyFileSync(src, dest);
          tracePath = dest;
        } catch {
          // copy failure is fatal for native success
        }
      }

      if (timedOut) {
        // Whatever the exit looked like: Electron answers SIGTERM with an orderly quit and code 0.
        settle({ status: "timeout", exitCode: code, tracePath });
      } else if (code === 2) {
        settle({ status: "blocked", exitCode: code, tracePath, reason: "probe-preflight-refused" });
      } else if (code === 0 && tracePath) {
        settle({ status: "ok", exitCode: code, tracePath });
      } else {
        // Exit 0 without a valid trace is a protocol failure, not success.
        settle({
          status: "crash",
          exitCode: code,
          tracePath,
          ...(code === 0 ? { reason: "missing-trace" } : {}),
        });
      }
    });
  });
}

/**
 * Run probe with automatic userData create + finally cleanup.
 */
export async function withPackagedProbe(opts) {
  const userDataDir = opts.userDataDir ?? createProbeUserDataDir();
  try {
    return await launchPackagedProbe({ ...opts, userDataDir });
  } finally {
    cleanupProbeUserDataDir(userDataDir);
  }
}

/**
 * Launch one probe and parse its trace. Only a probe that finished within its limit is parsed;
 * the trace of any other stays in the output folder for inspection.
 * @param {object} opts - options of `launchPackagedProbe`, and `parse` for the JSONL text
 */
export async function runProbe({ parse, ...launch }) {
  let result;
  try {
    result = await withPackagedProbe(launch);
  } catch (err) {
    console.error(err);
    return protocolFailure("probe-launcher-error");
  }
  if (result.status === "ok") return parse(readFileSync(result.tracePath, "utf8"));
  const reason = result.reason ?? result.status;
  // Without an exit code nothing was launched; a probe that refused to run is a failure.
  return result.status === "blocked" && result.exitCode === null
    ? blocked(reason)
    : protocolFailure(reason);
}

/**
 * Rows of a complete trace, without the closing row that proves it is complete.
 * @param {string} jsonlText
 */
export function readTraceRows(jsonlText) {
  const rows = [];
  for (const line of jsonlText.split("\n")) {
    if (line.trim() === "") continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return protocolFailure("malformed-jsonl");
    }
    if (row === null || typeof row !== "object") return protocolFailure("malformed-jsonl");
    rows.push(row);
  }
  const data = rows.filter((row) => row.operation !== "probe-terminal");
  if (data.length === rows.length) return protocolFailure("missing-terminal");
  return { ok: true, rows: data };
}

/** Inventory helper for tests. */
export function listProbeArtifacts(outputDir) {
  if (!existsSync(outputDir)) return [];
  return readdirSync(outputDir).filter((n) => {
    try {
      return statSync(join(outputDir, n)).isFile();
    } catch {
      return false;
    }
  });
}
