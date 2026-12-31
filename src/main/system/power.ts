import { powerMonitor, powerSaveBlocker } from "electron";

import { mainBus } from "../events.js";
import { systemLog } from "../utils/log.js";

const BASE_POLL_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes
/** Opening the laptop sends `resume` and `unlock-screen`. Leaves time to type the password. */
const WAKE_EVENTS_WINDOW_MS = 30_000;

/** Cached battery state — updated on powerMonitor events, avoids sync IOKit query on every poll */
let cachedOnBattery = powerMonitor.onBatteryPower;

export function isOnBattery(): boolean {
  return cachedOnBattery;
}

export function getPollInterval(): number {
  return isOnBattery() ? BASE_POLL_INTERVAL_MS * 2 : BASE_POLL_INTERVAL_MS;
}

/** Why power management invoked the lifecycle callback. */
export type PowerChangeReason = "battery" | "ac" | "suspend" | "resume" | "unlock";

export function initPowerManagement(onChange: (reason: PowerChangeReason) => void): void {
  cachedOnBattery = powerMonitor.onBatteryPower;
  // AC/battery only changes poll interval — callers should re-arm ticks, not full restart.
  powerMonitor.on("on-battery", () => {
    cachedOnBattery = true;
    onChange("battery");
  });
  powerMonitor.on("on-ac", () => {
    cachedOnBattery = false;
    onChange("ac");
  });
  // Sleep/wake and unlock: timers may be stale; re-fetch without tearing down fired state.
  let lastWakeAtMs: number | null = null;
  const reportWake = (reason: "resume" | "unlock"): void => {
    // Monotonic: the wall clock is often corrected right after a wake.
    const now = performance.now();
    if (lastWakeAtMs !== null && now - lastWakeAtMs < WAKE_EVENTS_WINDOW_MS) return;
    lastWakeAtMs = now;
    onChange(reason);
  };
  powerMonitor.on("suspend", () => {
    lastWakeAtMs = null;
    onChange("suspend");
  });
  powerMonitor.on("resume", () => reportWake("resume"));
  powerMonitor.on("unlock-screen", () => reportWake("unlock"));
}

/**
 * Register power-state event publishers on the main event bus.
 *
 * Separate from {@link initPowerManagement} so the existing `onChange`
 * registration semantics (and tests) remain unchanged. Call once at
 * lifecycle init alongside `initPowerManagement`.
 */
export function initPowerEvents(): void {
  powerMonitor.on("on-battery", () => {
    mainBus.emit("power-state-changed", { onAC: false });
  });
  powerMonitor.on("on-ac", () => {
    mainBus.emit("power-state-changed", { onAC: true });
  });
}

export function cleanupPowerManagement(): void {
  powerMonitor.removeAllListeners("on-battery");
  powerMonitor.removeAllListeners("on-ac");
  powerMonitor.removeAllListeners("suspend");
  powerMonitor.removeAllListeners("resume");
  powerMonitor.removeAllListeners("unlock-screen");
}

let blockerId: number | null = null;
let refCount = 0;

export function preventSleep(): void {
  refCount++;
  if (refCount === 1) {
    try {
      blockerId = powerSaveBlocker.start("prevent-display-sleep");
    } catch (err) {
      systemLog.error("sleep-blocker-failed", { part: "start", error: err });
      refCount--;
      blockerId = null;
    }
  }
}

export function allowSleep(): void {
  if (refCount <= 0) return;
  refCount--;
  if (refCount === 0 && blockerId !== null) {
    try {
      powerSaveBlocker.stop(blockerId);
    } catch (err) {
      systemLog.error("sleep-blocker-failed", { part: "stop", error: err });
    }
    blockerId = null;
  }
}

export function isSleepPrevented(): boolean {
  return blockerId !== null;
}

/** Reset sleep blocker state for tests — not for production use */
export function _resetSleepBlocker(): void {
  if (blockerId !== null) {
    try {
      powerSaveBlocker.stop(blockerId);
    } catch (err) {
      systemLog.error("sleep-blocker-failed", { part: "stop", error: err });
    }
  }
  blockerId = null;
  refCount = 0;
}
