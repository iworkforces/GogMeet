/**
 * Install Object.prototype.As for all vitest projects.
 * Import free-function As where null/undefined receivers need casting.
 */
import "../src/shared/utils/as.js";

/**
 * No test may write to a real log file: outside Electron, electron-log would pick the one of the
 * GogMeet that is installed on this machine. `helpers/main-log.ts` collects the lines instead.
 */
import log from "electron-log";

log.transports.file.level = false;
log.transports.console.level = false;
