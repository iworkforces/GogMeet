/**
 * Packaged measurement probe dispatcher.
 * Recognizes only finite GOGMEET_PERF_PROBE modes after strict preflight.
 */

import { app } from "electron";

import {
  type PerfProbeMode,
  type ProbePreflightFailure,
  preflightPerformanceProbe,
} from "./performance-probe-contract.js";
import type { AppGraphScheduler } from "../composition/app-graph.js";
import { isPerfTraceEnabled, perfTrace } from "../utils/performance-trace.js";
import type { PerfTraceStartupPhase } from "../utils/performance-trace.js";
import {
  flushPerfTraceToUserData,
  registerPerfTraceBeforeQuitFlush,
} from "../utils/performance-trace-file.js";

export type ProbeRunResult<Reason extends string = string> =
  { status: "ok"; mode: PerfProbeMode } | { status: "fatal"; reason: Reason };

/** Why a startup measurement has nothing to report. Spelled out, because the log has it. */
export type StartupProbeFailure =
  "first-poll-timeout" | "startup-failed" | "first-poll-failed" | "trace-not-written";

/**
 * Validate env + packaged + userData before any probe surface runs.
 */
export function preflightOrBlock():
  | { ok: true; mode: PerfProbeMode; userDataPath: string }
  | { ok: false; reason: ProbePreflightFailure } {
  let userData: string;
  try {
    userData = app.getPath("userData");
  } catch {
    return { ok: false, reason: "user-data-missing" };
  }
  const preflight = preflightPerformanceProbe({
    envMode: process.env["GOGMEET_PERF_PROBE"],
    isPackaged: app.isPackaged,
    perfTraceEnabled: isPerfTraceEnabled(),
    userDataPath: userData,
  });
  if (!preflight.ok) return { ok: false, reason: preflight.reason };
  return { ok: true, mode: preflight.mode, userDataPath: preflight.userDataPath };
}

/** External work that the safe startup profile leaves out. */
const NOT_EXERCISED_PHASES = [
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
] as const satisfies readonly PerfTraceStartupPhase[];

/**
 * Time the first poll may take after startup. The harness ends the whole app after 90 seconds,
 * so this has to come first for the app to exit with its own error.
 */
export const FIRST_POLL_LIMIT_MS: number = 60_000;

async function withinLimit<T>(work: Promise<T>, limitMs: number): Promise<T | "timeout"> {
  const limit = Promise.withResolvers<"timeout">();
  const timer = setTimeout(() => limit.resolve("timeout"), limitMs);
  try {
    return await Promise.race([work, limit.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wait until startup is over and the first poll has left its row, then write the trace once.
 * `starting` is the probe-safe launch: its graph, or null when it failed. A failed start or poll
 * is written too, because its row says what failed. A poll that never ends leaves no file.
 */
export async function runStartupProbe(
  userDataPath: string,
  starting: Promise<{ readonly scheduler: Pick<AppGraphScheduler, "whenFirstPollSettled"> } | null>,
): Promise<ProbeRunResult<StartupProbeFailure>> {
  const graph = await starting;
  const firstPoll =
    graph && (await withinLimit(graph.scheduler.whenFirstPollSettled(), FIRST_POLL_LIMIT_MS));
  if (firstPoll === "timeout") return { status: "fatal", reason: "first-poll-timeout" };

  for (const phase of NOT_EXERCISED_PHASES) {
    perfTrace({
      operation: "startup-phase",
      phase,
      outcome: "not-exercised",
      startMs: 0,
      durationMs: 0,
    });
  }
  const written = flushPerfTraceToUserData(userDataPath);
  if (firstPoll === null) return { status: "fatal", reason: "startup-failed" };
  if (firstPoll === "error") return { status: "fatal", reason: "first-poll-failed" };
  if (!written.ok) return { status: "fatal", reason: "trace-not-written" };
  return { status: "ok", mode: "startup" };
}

/**
 * Non-startup modes branch before full product init and exercise only their surface.
 */
export async function runNamedProbeSurface(
  mode: Exclude<PerfProbeMode, "startup">,
  userDataPath: string,
): Promise<ProbeRunResult> {
  const SURFACE_BUDGET_MS = 75_000;
  try {
    registerPerfTraceBeforeQuitFlush(app);
    const run = async (): Promise<void> => {
      if (mode === "tray") {
        const { runTrayProbe } = await import("./performance-probes/tray-probe.js");
        await runTrayProbe(userDataPath);
      } else if (mode === "alert") {
        const { runAlertProbe } = await import("./performance-probes/alert-probe.js");
        await runAlertProbe(userDataPath);
      } else {
        // safe-storage: Windows-native only for meaningful safeStorage; still runs adapters.
        const { runSafeStorageProbe } = await import("./performance-probes/safe-storage-probe.js");
        await runSafeStorageProbe(userDataPath);
      }
    };
    if ((await withinLimit(run(), SURFACE_BUDGET_MS)) === "timeout") {
      throw new Error(`probe-surface-timeout:${mode}`);
    }
    // Ensure terminal is published even if driver already flushed.
    flushPerfTraceToUserData(userDataPath);
    return { status: "ok", mode };
  } catch (err) {
    try {
      flushPerfTraceToUserData(userDataPath);
    } catch {
      // ignore
    }
    return {
      status: "fatal",
      reason: err instanceof Error ? err.message : "probe-surface-failed",
    };
  }
}
