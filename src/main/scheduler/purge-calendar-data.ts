import { mainBus } from "../events.js";
import { clearDisplayHorizon } from "../system/display-horizon.js";
import type { SchedulerRuntime } from "./runtime.js";
import { suspendAutomation } from "./suspend-automation.js";
import { cancelWakeRetry } from "./wake-retry.js";

/**
 * Forget the calendar after an explicit disconnect: every armed timer, queued alert and
 * known event, plus what the tray shows. Fired entries stay, so connecting the same account
 * again does not reopen a meeting. The poll loop keeps running for the next account.
 */
export function purgeCalendarData(runtime: SchedulerRuntime): void {
  // A poll still in flight belongs to the old account, so its result must not land.
  runtime.lifecycleGeneration += 1;
  cancelWakeRetry(runtime);
  suspendAutomation(runtime);
  runtime.state.lastKnownEvents = null;
  runtime.lastSentEventsSignature = null;
  runtime.lastSentDisplaySignature = null;
  clearDisplayHorizon();
  mainBus.emit("meeting-list-updated", []);
}
