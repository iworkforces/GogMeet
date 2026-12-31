import { shell } from "electron";
import type { Result } from "../../../domain/entities/result.js";
import { err, ok } from "../../../domain/entities/result.js";
import { isAllowedMeetUrl } from "../../../domain/services/url-validation.js";
import type { MeetingOpenerPort } from "../../application/ports/meeting-opener-port.js";
import { loggablePlatform, systemLog } from "../../utils/log.js";

/**
 * Allowlisted meeting URL egress via shell.openExternal.
 */
export function createShellMeetingOpener(): MeetingOpenerPort {
  return {
    async open(url: string): Promise<Result<void, string>> {
      if (!isAllowedMeetUrl(url)) {
        systemLog.error("meeting-link-blocked");
        return err("MeetUrl hostname is not in the allowlist");
      }
      try {
        await shell.openExternal(url);
        return ok(undefined);
      } catch (e) {
        systemLog.error("meeting-link-failed", { platform: loggablePlatform(url), error: e });
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  };
}
