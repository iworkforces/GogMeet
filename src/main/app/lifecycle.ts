import { app, dialog, type BrowserWindow } from "electron";
import { setupTray, requestTrayRebuild, updateTrayTitle } from "../tray.js";
import { registerIpcHandlers } from "./ipc.js";
import {
  initPowerManagement,
  initPowerEvents,
  cleanupPowerManagement,
  getPollInterval,
  preventSleep,
  allowSleep,
} from "../system/power.js";
import { getAutoLaunchStatus, syncAutoLaunch } from "../system/auto-launch.js";
import { checkNotificationPermission } from "../system/notification.js";
import { registerShortcuts, unregisterShortcuts } from "../system/shortcuts.js";
import { initAutoUpdater } from "../system/auto-updater.js";
import { onDisplayHorizonTick, clearDisplayHorizon } from "../system/display-horizon.js";
import { createAppGraph, type AppGraph } from "../composition/app-graph.js";
import { destroyAlertWindow } from "../windows/alert-window.js";
import { destroySettingsWindow } from "../windows/settings-window.js";
import { destroyAboutWindow } from "../windows/about-window.js";
import { destroyUpdateWindow, presentUpdateDialog } from "../windows/update-window.js";
import { mainLog } from "../utils/log.js";
import { perfTrace } from "../utils/performance-trace.js";
import type { PerfTraceStartupPhase } from "../utils/performance-trace.js";

function traceStartupPhase(
  phase: PerfTraceStartupPhase,
  startMs: number,
  outcome: "ok" | "error",
): void {
  perfTrace({
    operation: "startup-phase",
    phase,
    outcome,
    startMs,
    durationMs: Math.max(0, performance.now() - startMs),
  });
}

/** Run a step and record its phase. A step that throws is a failed phase and not a fast one. */
function tracePhase(phase: PerfTraceStartupPhase, step: () => void): void {
  const startMs = performance.now();
  let outcome: "ok" | "error" = "error";
  try {
    step();
    outcome = "ok";
  } finally {
    traceStartupPhase(phase, startMs, outcome);
  }
}

async function tracePhaseAsync(
  phase: PerfTraceStartupPhase,
  step: () => Promise<void>,
): Promise<void> {
  const startMs = performance.now();
  let outcome: "ok" | "error" = "error";
  try {
    await step();
    outcome = "ok";
  } finally {
    traceStartupPhase(phase, startMs, outcome);
  }
}

/** The steps of the startup. The error box shows the key, and the log has the value. */
const STARTUP_STEPS = {
  createAppGraph: "app-graph",
  warmupCalendarProvider: "calendar-warmup",
  registerIpcHandlers: "ipc-handlers",
  loadSettings: "settings",
  setupTray: "tray",
  calendarPermission: "calendar-permission",
  setTrayTitleCallback: "tray-title",
  setSchedulerWindow: "scheduler-window",
  initPowerCallbacks: "power-callbacks",
  wireDisplayHorizon: "display-horizon",
  startScheduler: "scheduler",
  startCalendarWatcher: "calendar-watcher",
  initPowerManagement: "power-management",
  initPowerEvents: "power-events",
  registerShortcuts: "shortcuts",
  checkNotificationPermission: "notification-permission",
  syncAutoLaunch: "login-item",
  reportSettingsLoadError: "settings-message",
  initAutoUpdater: "updater",
} as const;

type StartupStep = keyof typeof STARTUP_STEPS;

/** Log a step that failed. Returns the error to show or to stop with, which names the step. */
function reportFailedStep(step: StartupStep, cause: unknown): Error {
  mainLog.error("startup-step-failed", { part: STARTUP_STEPS[step], error: cause });
  return new Error(`${step}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
}

/** Active graph for this process (set during initializeApp). */
let activeGraph: AppGraph | null = null;

/** Unsubscribe for display-horizon → UI refresh wiring. */
let unsubscribeDisplayHorizon: (() => void) | null = null;

export function getActiveAppGraph(): AppGraph | null {
  return activeGraph;
}

/**
 * The defaults are in use. Keep the login item the user has, and tell them once without waiting:
 * a parentless `dialog.showMessageBox` would stop the whole main process on macOS.
 */
function reportSettingsLoadError(graph: AppGraph, error: string): void {
  if (getAutoLaunchStatus()) {
    // Syncing would remove the login item now; saving the default would remove it at the next start.
    graph.settings.update({ launchAtLogin: true }).catch((err: unknown) => {
      mainLog.warn("login-item-not-kept", { error: err });
    });
  }
  presentUpdateDialog({
    type: "warning",
    title: "GogMeet Settings",
    message: "Settings could not be loaded",
    detail: `GogMeet is using its default settings. ${error}`,
  }).catch((err: unknown) => {
    mainLog.warn("settings-message-failed", { error: err });
  });
}

/** Ask macOS for calendar access when it has no answer yet, and poll once the user gives it. */
async function checkCalendarPermission(graph: AppGraph, probeSafe: boolean): Promise<void> {
  const status = await graph.calendar.getPermissionStatus();
  // Windows never signs in by itself: shouldAutoRequestPermission is Darwin-only.
  if (probeSafe || status !== "not-determined" || !graph.calendar.shouldAutoRequestPermission()) {
    return;
  }
  console.log("[lifecycle] Calendar permission not determined — requesting...");
  const answer = await graph.calendar.requestPermission();
  // The app may have quit while the dialog was open, and a poll would start the scheduler again.
  if (answer === "granted" && activeGraph === graph) {
    void graph.scheduler.forcePoll({ reason: "user" });
  }
}

/** Options for packaged measurement probes — suppress external mutators. */
export interface InitializeAppOptions {
  /**
   * When true, run production window/graph/IPC/settings/tray/scheduler/watcher/first-poll
   * but skip power events, global shortcuts, notification permission, auto-launch mutation,
   * and auto-updater. Used only by the private GOGMEET_PERF_PROBE=startup path.
   */
  readonly probeSafe?: boolean;
}

/**
 * Initialize all app subsystems after Electron is ready.
 * Called once from app.whenReady() in index.ts.
 *
 * Returns null when startup failed. An ordinary launch has then shown the error and is about to
 * quit; with `probeSafe` the caller ends the process, because a quit would report success.
 */
export async function initializeApp(
  mainWindow: BrowserWindow,
  options: InitializeAppOptions = {},
): Promise<AppGraph | null> {
  const probeSafe = options.probeSafe === true;
  const errors: Error[] = [];
  const tryRun = (step: StartupStep, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      errors.push(reportFailedStep(step, err));
    }
  };
  const tryRunAsync = async (step: StartupStep, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      errors.push(reportFailedStep(step, err));
    }
  };
  const tryRunCritical = (step: StartupStep, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      throw reportFailedStep(step, err);
    }
  };
  const tryRunAsyncCritical = async (step: StartupStep, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      throw reportFailedStep(step, err);
    }
  };

  try {
    // Composition root: wire adapters/use-case defaults before IPC
    let graph!: AppGraph;
    tryRunCritical("createAppGraph", () =>
      tracePhase("app-graph", () => {
        graph = createAppGraph();
        activeGraph = graph;
      }),
    );

    // Pre-warm calendar provider (Swift compile on Darwin) — don't block init
    tryRun("warmupCalendarProvider", () =>
      // Dispatch only (not awaited helper spawn/query) — safe probe profile.
      tracePhase("warmup-dispatch", () => {
        graph.calendar.warmup().catch((err: unknown) => {
          mainLog.warn("calendar-warmup-failed", { error: err });
        });
      }),
    );

    // Register IPC handlers before any async ops — renderer may call channels early
    tryRunCritical("registerIpcHandlers", () =>
      tracePhase("ipc-register", () => registerIpcHandlers(mainWindow, graph)),
    );

    // The tray menu and the login item need the settings.
    let settingsLoad!: Awaited<ReturnType<AppGraph["settings"]["load"]>>;
    await tryRunAsyncCritical("loadSettings", () =>
      tracePhaseAsync("settings-permission", async () => {
        settingsLoad = await graph.settings.load();
        if (settingsLoad.ok) return;
        // An ordinary launch goes on with the defaults. A measurement of them compares to nothing.
        if (probeSafe) throw new Error(settingsLoad.error);
        // The store has logged why. Its text for the user names their folder.
        mainLog.warn("default-settings-used");
      }),
    );

    tryRunCritical("setupTray", () => tracePhase("tray", () => setupTray(mainWindow, graph)));

    // Goes on beside the rest of startup, because macOS keeps its dialog open until somebody
    // answers. A failure is only logged: by then the errors below have been looked at.
    const permissionCheck = tryRunAsync("calendarPermission", () =>
      tracePhaseAsync("settings-permission", () => checkCalendarPermission(graph, probeSafe)),
    );
    tryRun("setTrayTitleCallback", () => graph.scheduler.setTrayTitleCallback(updateTrayTitle));
    tryRun("setSchedulerWindow", () => graph.scheduler.setWindow(mainWindow));
    tryRun("initPowerCallbacks", () =>
      graph.scheduler.initPowerCallbacks({ getPollInterval, preventSleep, allowSleep }),
    );
    tryRun("wireDisplayHorizon", () => {
      unsubscribeDisplayHorizon?.();
      unsubscribeDisplayHorizon = onDisplayHorizonTick(() => {
        graph.scheduler.republishUiForDisplayTick();
        // Not forced: most ticks change only the popover, and a new menu can close an open one.
        requestTrayRebuild(mainWindow);
      });
    });

    tryRun("startScheduler", () => tracePhase("scheduler", () => graph.scheduler.start()));
    tryRun("startCalendarWatcher", () => tracePhase("watcher", () => graph.watcher.start()));
    // first-poll is owned by the first completed guarded poll (see scheduler poll path).

    if (!probeSafe) {
      tryRun("initPowerManagement", () =>
        initPowerManagement((reason) => {
          if (reason === "battery" || reason === "ac") {
            // Interval source already flipped in power.ts; re-arm next tick only.
            void graph.scheduler.forcePoll({ reason: "power" });
            return;
          }
          if (reason === "suspend") {
            graph.scheduler.cancelWakeRetry();
            return;
          }
          graph.calendar.invalidatePermissionCache();
          graph.watcher.revive();
          // Coalesced forcePoll — avoid full stop/start restart storms.
          void graph.scheduler.forcePoll({ reason: "wake" });
        }),
      );
      tryRun("initPowerEvents", () => initPowerEvents());
      tryRun("registerShortcuts", () => registerShortcuts(graph));

      if (settingsLoad.ok) {
        tryRun("syncAutoLaunch", () => syncAutoLaunch(graph.settings.get().launchAtLogin));
        // One question at a time: macOS may still be asking about the calendar.
        void permissionCheck.then(() =>
          tryRunAsync("checkNotificationPermission", async () => {
            if (activeGraph === graph) await checkNotificationPermission();
          }),
        );
      } else {
        // This message uses the window of the question about notifications, which can wait.
        const { error } = settingsLoad;
        tryRun("reportSettingsLoadError", () => reportSettingsLoadError(graph, error));
      }

      tryRun("initAutoUpdater", () => {
        initAutoUpdater();
      });
    }

    // A measurement ends right after startup, so it waits for the last row.
    if (probeSafe) await permissionCheck;

    if (errors.length > 0) {
      const message = errors.map((e) => `• ${e.message}`).join("\n");
      throw new Error(`One or more subsystems failed to initialize:\n${message}`);
    }
    return graph;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    // The step that failed has its own line.
    mainLog.error("startup-failed");
    if (!probeSafe) {
      dialog.showErrorBox("GogMeet Startup Error", error.message);
      app.quit();
    }
    return null;
  }
}

/**
 * Shut down all app subsystems before quit.
 * Called from app.on("before-quit") in index.ts.
 */
export function shutdownApp(): void {
  cleanupPowerManagement();
  unsubscribeDisplayHorizon?.();
  unsubscribeDisplayHorizon = null;
  clearDisplayHorizon();
  // Drop hide-cached BrowserWindows so quit is not blocked by preventDefault close.
  destroyAlertWindow();
  destroySettingsWindow();
  destroyAboutWindow();
  destroyUpdateWindow();
  const graph = activeGraph;
  if (graph) {
    graph.scheduler.stop();
    graph.watcher.stop();
  }
  unregisterShortcuts();
  activeGraph = null;
}
