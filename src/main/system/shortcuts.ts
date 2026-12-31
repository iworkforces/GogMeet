import { globalShortcut, Notification } from "electron";
import { isCalendarOk } from "../../domain/entities/calendar-result.js";
import { pickJoinTarget } from "../../domain/services/pick-join-target.js";
import type { AppGraph } from "../composition/app-graph.js";
import { systemLog } from "../utils/log.js";

let registered = false;
/** One join at a time from the shortcut. Joins from the tray, alert and popover never look at it. */
let joining = false;

function notifyUser(title: string, body: string): void {
  try {
    if (Notification.isSupported()) {
      new Notification({ title, body }).show();
      return;
    }
  } catch (error) {
    systemLog.warn("notification-failed", { error });
    return;
  }
  systemLog.info("notification-not-shown");
}

export function registerShortcuts(graph: AppGraph): void {
  if (registered) return;

  const ret = globalShortcut.register("CmdOrCtrl+Shift+M", async () => {
    if (joining) {
      systemLog.info("shortcut-ignored");
      return;
    }
    joining = true;
    systemLog.info("shortcut-pressed");
    try {
      const result =
        graph.scheduler.getLastKnownEvents() ?? (await graph.calendar.getEventsResult());
      if (!isCalendarOk(result)) {
        systemLog.warn("shortcut-join-failed", { reason: "no-calendar" });
        notifyUser("GogMeet", "Calendar access is required to join a meeting.");
        return;
      }
      const target = pickJoinTarget(result.events, Date.now());
      if (!target) {
        systemLog.info("shortcut-found-no-meeting");
        notifyUser("GogMeet", "No upcoming meetings with a join link.");
        return;
      }

      const joined = await graph.join.byId(target.id);
      if (!joined.ok) {
        systemLog.warn("shortcut-join-failed", { reason: "not-opened" });
        notifyUser("GogMeet", joined.error);
      }
    } catch (e) {
      systemLog.error("shortcut-join-failed", { error: e });
    } finally {
      joining = false;
    }
  });

  if (ret) {
    registered = true;
    systemLog.info("shortcut-registered");
  } else {
    systemLog.warn("shortcut-registration-failed");
  }
}

export function unregisterShortcuts(): void {
  globalShortcut.unregisterAll();
  registered = false;
}
