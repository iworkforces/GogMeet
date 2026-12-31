import { existsSync } from "node:fs";
import { app } from "electron";

import { isWin32 } from "../platform/os.js";
import { systemLog } from "../utils/log.js";
import { isPortableInstall } from "./auto-updater.js";

let warnedAboutPortablePath = false;

/**
 * The file the user started, for the Windows portable build only. Its launcher runs GogMeet from
 * a temporary folder and deletes that folder on exit, so Electron's default path is dead by the
 * next login. Electron quotes the path itself; quotes added here would break its comparison.
 */
function portableExecutablePath(): string | undefined {
  const file = process.env["PORTABLE_EXECUTABLE_FILE"];
  if (!isWin32() || (file !== "" && !isPortableInstall())) return undefined;
  if (file && existsSync(file)) return file;
  if (!warnedAboutPortablePath) {
    warnedAboutPortablePath = true;
    // The running file is used instead.
    systemLog.warn("portable-file-missing");
  }
  return undefined;
}

/**
 * Get the current auto-launch (login item) status.
 * Returns true if the app is set to launch at login.
 */
export function getAutoLaunchStatus(): boolean {
  try {
    const path = portableExecutablePath();
    const settings = path ? app.getLoginItemSettings({ path }) : app.getLoginItemSettings();
    return settings.openAtLogin;
  } catch (error) {
    systemLog.error("login-item-failed", { part: "read", error });
    return false;
  }
}

/**
 * Enable or disable auto-launch at login.
 * @param enabled - Whether to launch the app at login
 */
export function setAutoLaunch(enabled: boolean): void {
  try {
    const path = portableExecutablePath();
    app.setLoginItemSettings({
      openAtLogin: enabled,
      ...(path ? { path } : {}),
    });
    console.log(`[auto-launch] ${enabled ? "Enabled" : "Disabled"} launch at login`);
  } catch (error) {
    systemLog.error("login-item-failed", { part: "write", error });
  }
}

/**
 * Sync the auto-launch setting with the system.
 * Call this when the app starts or when settings change.
 * @param enabled - Whether auto-launch should be enabled
 */
export function syncAutoLaunch(enabled: boolean): void {
  // An entry for an older place of the portable file reads as "not registered", but is still there.
  const removeStaleEntry = !enabled && portableExecutablePath() !== undefined;
  if (removeStaleEntry || getAutoLaunchStatus() !== enabled) {
    setAutoLaunch(enabled);
  }
}
