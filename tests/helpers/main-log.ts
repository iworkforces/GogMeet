import log from "electron-log";
import { _resetLoggedFailuresForTests } from "../../src/main/utils/log.js";

/**
 * Collects what the main process logs from now on, the way it stands in `main.log` after the time.
 * Goes through the real electron-log, which survives `vi.resetModules()`.
 */
export function captureLog(): string[] {
  const lines: string[] = [];
  const transport = ({ level, scope, data }: { level: string; scope?: string; data: unknown[] }) => {
    lines.push(`[${level}] (${scope}) ${data.join(" ")}`);
  };
  Object.assign(log.transports, { capture: Object.assign(transport, { level: "info" }) });
  _resetLoggedFailuresForTests();
  return lines;
}
