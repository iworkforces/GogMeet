import { spawn, type ChildProcess } from "node:child_process";

import { BINARY_PATH } from "./binary-cache.js";
import { ensureBinary } from "./binary-manager.js";
import { swiftLog } from "../utils/log.js";
import { SWIFT_EXIT_CODES } from "./event-validator.js";

const DEBOUNCE_MS = 2000;
const MAX_RETRIES = 5;
const BACKOFF_MAX_MS = 30_000;
const KILL_GRACE_MS = 5000;
/** After giving up at MAX_RETRIES, wait this long then try again from attempt 0. */
const GIVE_UP_COOLDOWN_MS = 5 * 60_000;
// A child that has been alive for this long is considered "stable". When the
// stability timer fires we reset retryCount so that later, isolated failures
// after a long healthy run do not inherit a stale exhausted retry budget.
// The timer is cancelled on every exit so immediate crash-on-start loops
// still bound at MAX_RETRIES.
const STABLE_RUNTIME_MS = 60_000;

/**
 * stdout retention ceiling for the long-running `--watch` sidecar.
 * Matches one-shot Swift helper byte value (frozen bound — do not raise).
 */
export const WATCH_SIDECAR_STDOUT_LIMIT_BYTES: number = 8 * 1024 * 1024;
/**
 * stderr log ceiling for the watch sidecar.
 * Matches one-shot Swift helper byte value (frozen bound — do not raise).
 */
export const WATCH_SIDECAR_STDERR_LIMIT_BYTES: number = 256 * 1024;

let child: ChildProcess | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let killTimer: ReturnType<typeof setTimeout> | null = null;
let stableTimer: ReturnType<typeof setTimeout> | null = null;
let cooldownTimer: ReturnType<typeof setTimeout> | null = null;
let stdoutBuffer = "";
let retryCount = 0;
let stopped = false;
/** The helper reported no calendar access. Only a revive starts it again. */
let denied = false;
let onChangeCallback: (() => void) | null = null;
/** Bytes retained from the current child's stdout (reset on each spawn/stop). */
let stdoutBytes = 0;
/** Bytes logged from the current child's stderr (reset on each spawn/stop). */
let stderrBytes = 0;
let stdoutOverflowed = false;
let stderrSuppressed = false;

function scheduleRestart(): void {
  if (stopped) return;
  if (retryCount >= MAX_RETRIES) {
    console.log(
      `[calendar-watch-sidecar] Giving up after ${MAX_RETRIES} restart attempts — cooldown ${GIVE_UP_COOLDOWN_MS}ms`,
    );
    if (cooldownTimer !== null) clearTimeout(cooldownTimer);
    cooldownTimer = setTimeout(() => {
      cooldownTimer = null;
      if (stopped) return;
      console.log("[calendar-watch-sidecar] Cooldown elapsed — resetting retries");
      retryCount = 0;
      ensureThenSpawn();
    }, GIVE_UP_COOLDOWN_MS);
    cooldownTimer.unref?.();
    return;
  }
  const delay = Math.min(1000 * 2 ** retryCount, BACKOFF_MAX_MS);
  retryCount++;
  console.log(
    `[calendar-watch-sidecar] Restarting in ${delay}ms (attempt ${retryCount}/${MAX_RETRIES})`,
  );
  if (restartTimer !== null) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    ensureThenSpawn();
  }, delay);
  // Don't keep the event loop alive solely for the restart timer.
  restartTimer.unref?.();
}

function resetStreamCounters(): void {
  stdoutBuffer = "";
  stdoutBytes = 0;
  stderrBytes = 0;
  stdoutOverflowed = false;
  stderrSuppressed = false;
}

function kill(proc: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    proc.kill(signal);
  } catch (err) {
    swiftLog.warn("watch-kill-failed", { signal, error: err });
  }
}

/**
 * stdout overflow: stop retaining the stream, SIGTERM the current child and arm the existing
 * 5s SIGKILL grace. Recovery is the normal exit/restart budget (never recompile-on-overflow).
 */
function terminateOverflowingChild(): void {
  stdoutOverflowed = true;
  stdoutBuffer = "";
  const proc = child;
  if (proc === null) return;
  swiftLog.error("watch-stdout-overflow");
  kill(proc, "SIGTERM");
  if (killTimer !== null) clearTimeout(killTimer);
  killTimer = setTimeout(() => {
    killTimer = null;
    if (proc.exitCode === null && proc.signalCode === null) kill(proc, "SIGKILL");
  }, KILL_GRACE_MS);
  killTimer.unref?.();
}

function handleStdoutChunk(chunk: Buffer): void {
  if (stdoutOverflowed) return;

  const remaining = WATCH_SIDECAR_STDOUT_LIMIT_BYTES - stdoutBytes;
  if (remaining <= 0) {
    terminateOverflowingChild();
    return;
  }

  let data = chunk;
  if (chunk.byteLength > remaining) {
    // Accept up to the ceiling, then overflow on the excess byte.
    data = chunk.subarray(0, remaining);
    stdoutBytes += data.byteLength;
    stdoutBuffer += data.toString("utf-8");
    // Parse any complete lines already retained at the ceiling.
    parseStdoutLines();
    terminateOverflowingChild();
    return;
  }

  stdoutBytes += data.byteLength;
  stdoutBuffer += data.toString("utf-8");
  parseStdoutLines();
}

function parseStdoutLines(): void {
  let newlineIdx = stdoutBuffer.indexOf("\n");
  while (newlineIdx !== -1) {
    const line = stdoutBuffer.slice(0, newlineIdx);
    stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
    if (line.includes("CHANGED")) {
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        try {
          onChangeCallback?.();
        } catch (err) {
          swiftLog.error("watch-callback-failed", { error: err });
        }
      }, DEBOUNCE_MS);
    }
    newlineIdx = stdoutBuffer.indexOf("\n");
  }
}

function handleStderrChunk(chunk: Buffer): void {
  if (stderrSuppressed) return;

  const remaining = WATCH_SIDECAR_STDERR_LIMIT_BYTES - stderrBytes;
  if (remaining <= 0) {
    stderrSuppressed = true;
    swiftLog.warn("watch-stderr-suppressed");
    return;
  }

  let data = chunk;
  if (chunk.byteLength > remaining) {
    data = chunk.subarray(0, remaining);
    stderrBytes += data.byteLength;
    const text = data.toString("utf-8").trim();
    if (text.length > 0) {
      console.debug("[calendar-watch-sidecar] stderr:", text);
    }
    stderrSuppressed = true;
    swiftLog.warn("watch-stderr-suppressed");
    return;
  }

  stderrBytes += data.byteLength;
  const text = data.toString("utf-8").trim();
  // The text may quote anything, so production builds do not keep it.
  if (text.length > 0) {
    console.debug("[calendar-watch-sidecar] stderr:", text);
  }
}

function spawnChild(): void {
  if (stopped) return;
  if (child !== null) return;

  let proc: ChildProcess;
  try {
    proc = spawn(BINARY_PATH, ["--watch"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    swiftLog.failing("watch", { error: err });
    scheduleRestart();
    return;
  }

  child = proc;
  resetStreamCounters();

  // The first of `exit` and `error` ends this child; both fire on many spawn failures.
  // After a stop it is no longer ours, and another child may already run.
  const release = (): boolean => {
    if (child !== proc) return false;
    child = null;
    // A child that did not survive long enough must not reset the retry budget.
    if (stableTimer !== null) {
      clearTimeout(stableTimer);
      stableTimer = null;
    }
    return true;
  };

  // Before the streams: a child that never started may have none, but still reports why.
  proc.on("error", (err: Error) => {
    swiftLog.failing("watch", { error: err });
    if (release()) scheduleRestart();
  });

  proc.on("exit", (code, signal) => {
    if (!release()) {
      if (stopped) console.log("[calendar-watch-sidecar] Process exited during shutdown");
      return;
    }
    if (code === SWIFT_EXIT_CODES.PERMISSION_DENIED) {
      denied = true;
      swiftLog.failing("watch", { reason: "permission-denied", exitCode: code });
      return;
    }
    // Also after a clean exit: the helper is meant to run until it is stopped.
    swiftLog.failing("watch", { exitCode: code, signal });
    scheduleRestart();
  });

  // Arm the stability timer: if the child stays alive for STABLE_RUNTIME_MS,
  // reset retryCount so a later isolated crash gets a fresh retry budget.
  if (stableTimer !== null) clearTimeout(stableTimer);
  stableTimer = setTimeout(() => {
    stableTimer = null;
    retryCount = 0;
    swiftLog.working("watch");
  }, STABLE_RUNTIME_MS);
  stableTimer.unref?.();

  proc.stdout?.on("data", (chunk: Buffer) => {
    handleStdoutChunk(chunk);
  });

  proc.stderr?.on("data", (chunk: Buffer) => {
    handleStderrChunk(chunk);
  });

  console.log("[calendar-watch-sidecar] Spawned Swift --watch process");
}

/**
 * Start the long-running Swift `--watch` sidecar that emits `CHANGED` lines on
 * stdout when macOS Calendar data mutates. Debounces 2s before invoking
 * `onChange`. Crash-recovers with exponential backoff (1s, 2s, 4s, 8s, 16s,
 * capped at 30s) up to 5 attempts. When calendar access is denied it stops
 * until a revive. Idempotent — calling while running is a no-op.
 */
export function startWatchSidecar(onChange: () => void): void {
  if (child !== null || restartTimer !== null || cooldownTimer !== null) return;

  stopped = false;
  denied = false;
  retryCount = 0;
  onChangeCallback = onChange;

  ensureThenSpawn();
}

/**
 * Revive a sidecar that gave up or was denied access (e.g. resume from sleep).
 * Safe when already running.
 */
export function reviveWatchSidecar(): void {
  if (stopped) return;
  if (child !== null) return;
  if (restartTimer !== null) return;
  if (cooldownTimer !== null) {
    clearTimeout(cooldownTimer);
    cooldownTimer = null;
  }
  denied = false;
  retryCount = 0;
  console.log("[calendar-watch-sidecar] Revive requested — restarting");
  ensureThenSpawn();
}

/** Call when calendar access is known to be granted: starts a sidecar that was denied it. */
export function reviveDeniedWatchSidecar(): void {
  if (denied) reviveWatchSidecar();
}

function ensureThenSpawn(): void {
  if (stopped) return;
  ensureBinary()
    .then(() => {
      if (stopped) return;
      spawnChild();
    })
    .catch((err: unknown) => {
      swiftLog.failing("watch", { error: err });
      // Treat ensureBinary failure as a transient failure: schedule a backoff
      // restart so the watcher can recover instead of remaining inert with
      // domain-level started=true but no underlying process. The restart path
      // re-runs ensureBinary so transient compile/cache failures can clear.
      scheduleRestart();
    });
}

/**
 * Stop the sidecar. Clears the debounce/restart timers, sends SIGTERM to the
 * child, and escalates to SIGKILL after 5s if still alive. Safe to call
 * multiple times.
 */
export function stopWatchSidecar(): void {
  stopped = true;
  denied = false;
  onChangeCallback = null;

  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }

  if (restartTimer !== null) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  if (killTimer !== null) {
    clearTimeout(killTimer);
    killTimer = null;
  }

  if (stableTimer !== null) {
    clearTimeout(stableTimer);
    stableTimer = null;
  }

  if (cooldownTimer !== null) {
    clearTimeout(cooldownTimer);
    cooldownTimer = null;
  }

  const proc = child;
  if (proc !== null) {
    child = null;
    kill(proc, "SIGTERM");
    killTimer = setTimeout(() => {
      killTimer = null;
      if (proc.exitCode === null && proc.signalCode === null) kill(proc, "SIGKILL");
    }, KILL_GRACE_MS);
    // Don't keep the event loop alive solely for the kill grace timer.
    killTimer.unref?.();
  }

  resetStreamCounters();
  retryCount = 0;
}
