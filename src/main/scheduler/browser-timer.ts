import { Notification } from "electron";
import type { MeetingEvent } from "../../domain/entities/meeting-event.js";
import type { EventId } from "../../domain/entities/brand.js";
import { isInQuietHours } from "../../domain/entities/settings.js";
import { FIRED_EVENT_TTL_MS } from "./state/state-timers.js";
import { buildMeetUrl } from "../../domain/services/build-meet-url.js";
import { loggablePlatform, schedulerLog } from "../utils/log.js";
import { browserOpenDeadlineMs } from "./late-join.js";
import type { SchedulerRuntime } from "./runtime.js";

/** Human-readable notification body based on minutes until meeting start. */
export function notificationBodyForOpen(startMs: number, nowMs: number = Date.now()): string {
  const mins = Math.max(0, Math.round((startMs - nowMs) / 60_000));
  if (mins <= 0) return "Starting now";
  if (mins === 1) return "Starting in 1 min";
  return `Starting in ${mins} min`;
}

export interface BrowserTimerOptions {
  nativeNotifications?: boolean;
}

/**
 * Schedule a browser-open timer for a meeting event.
 * Shows a notification and opens the meeting URL when the timer fires.
 *
 * Does not write schedule snapshots — the interpreter applies `set-snapshot`
 * before arming browser/alert/title so auto-open can be disabled independently.
 */
export function scheduleBrowserTimer(
  runtime: SchedulerRuntime,
  event: MeetingEvent,
  effectiveDelay: number,
  openAtMs: number,
  startMs: number,
  endMs: number,
  graceMs: number,
  options: BrowserTimerOptions = {},
): void {
  const state = runtime.state;
  const { timers, firedEvents } = state;
  const generation = runtime.lifecycleGeneration;
  const handle = setTimeout(() => {
    if (
      runtime.state !== state ||
      runtime.lifecycleGeneration !== generation ||
      timers.get(event.id) !== handle
    )
      return;
    timers.delete(event.id);
    const now = Date.now();
    firedEvents.set(event.id, { startMs, expiresAt: endMs + FIRED_EVENT_TTL_MS });
    // Too late to open: the entry above still keeps a later poll from trying again.
    if (now >= browserOpenDeadlineMs(openAtMs, startMs, graceMs)) return;
    const settings = runtime.dependencies.settings.get();
    if (
      options.nativeNotifications !== false &&
      settings.nativeNotifications &&
      (!settings.quietHoursEnabled ||
        !isInQuietHours(new Date(now), settings.quietHoursStart, settings.quietHoursEnd))
    ) {
      try {
        new Notification({
          title: event.title,
          body: notificationBodyForOpen(startMs, now),
        }).show();
      } catch (err) {
        schedulerLog.warn("notification-failed", { error: err });
      }
    }
    // Open browser for meetings with a URL (suppressed when alert is dismissed via cancelPendingBrowserOpen)
    if (!event.meetUrl) {
      console.log(`[scheduler] Notification shown for "${event.title}" (no URL)`);
      return;
    }
    const url = buildMeetUrl(event);
    void runtime.dependencies.opener.open(url).then((result) => {
      // The opener has logged why a link did not open.
      const platform = loggablePlatform(url);
      if (result.ok) schedulerLog.info("meeting-opened", { platform });
      else schedulerLog.error("meeting-open-failed", { platform });
    });
  }, effectiveDelay);

  timers.set(event.id, handle);
  console.log(
    `[scheduler] Scheduled "${event.title}" to open in ${Math.round(effectiveDelay / 1000)}s`,
  );
}

/**
 * Cancel a browser timer for a specific event.
 */
export function cancelBrowserTimer(
  eventId: EventId,
  timers: Map<EventId, ReturnType<typeof setTimeout>>,
): void {
  const handle = timers.get(eventId);
  if (handle) {
    clearTimeout(handle);
    timers.delete(eventId);
  }
}
