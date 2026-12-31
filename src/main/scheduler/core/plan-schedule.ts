import type { MeetingEvent } from "../../../domain/entities/meeting-event.js";
import type { EventId } from "../../../domain/entities/brand.js";
import type { AppSettings } from "../../../domain/entities/settings.js";
import { browserOpenDeadlineMs, isLateJoinEligible, TIMER_TOLERANCE_MS } from "../late-join.js";
import { suppressesStart } from "../state/state-timers.js";
import type {
  PlanScheduleOptions,
  ScheduleAction,
  SchedulePlan,
  ScheduleSnapshot,
  ScheduledEventSnapshot,
} from "./schedule-types.js";

/** Get milliseconds before meeting start to open browser, based on settings */
export function getOpenBeforeMs(settings: AppSettings): number {
  return settings.openBeforeMinutes * 60 * 1000;
}

/** Don't schedule events that start more than this far in the future */
export const MAX_SCHEDULE_AHEAD_MS: number = 24 * 60 * 60 * 1000;

/** How long before meeting start to show the tray title */
export const TITLE_BEFORE_MS: number = 30 * 60 * 1000;

/** One event's times, plus what already happened for this exact start. */
interface Occasion {
  readonly event: MeetingEvent;
  readonly startMs: number;
  readonly endMs: number;
  readonly openAtMs: number;
  readonly opened: boolean;
  readonly alerted: boolean;
}

/**
 * Pure scheduling decisions for a poll of meeting events.
 * No Electron, no timers, no mutation of scheduler state.
 */
export function planSchedule(
  events: readonly MeetingEvent[],
  settings: AppSettings,
  nowMs: number,
  snapshot: ScheduleSnapshot,
  options: PlanScheduleOptions,
): SchedulePlan {
  const actions: ScheduleAction[] = [];
  const activeIds = new Set<EventId>();

  for (const event of events) {
    if (event.isAllDay) continue;

    const startMs = new Date(event.startDate).getTime();
    const endMs = new Date(event.endDate).getTime();
    const openAtMs = startMs - getOpenBeforeMs(settings);

    if (startMs <= nowMs && endMs <= nowMs) continue;
    if (openAtMs - nowMs > MAX_SCHEDULE_AHEAD_MS) continue;

    activeIds.add(event.id);
    const occasion: Occasion = {
      event,
      startMs,
      endMs,
      openAtMs,
      ...planFiredEntries(event.id, startMs, snapshot, actions),
    };

    if (startMs <= nowMs) {
      planInProgressEvent(occasion, nowMs, settings, options.lateJoinGraceMs, snapshot, actions);
    } else if (!planKnownEvent(occasion, nowMs, snapshot, actions)) {
      planFutureTimers(occasion, nowMs, settings, actions);
    }
  }

  const previousActiveIds = snapshot.previousActiveIds;
  const activeSetChanged =
    previousActiveIds.size !== activeIds.size ||
    [...activeIds].some((id) => !previousActiveIds.has(id));
  if (activeSetChanged) {
    actions.push({ type: "mark-title-dirty" });
    actions.push({ type: "mark-in-meeting-dirty" });
  }

  actions.push({ type: "prune-absent", retainIds: [...activeIds] });
  actions.push({ type: "resolve-active-in-meeting" });

  return { actions, activeIds };
}

/** Clear entries that fired for another start and report which ones still apply. */
function planFiredEntries(
  eventId: EventId,
  startMs: number,
  snapshot: ScheduleSnapshot,
  actions: ScheduleAction[],
): Pick<Occasion, "opened" | "alerted"> {
  const opened = snapshot.firedEvents.get(eventId);
  const alerted = snapshot.alertFiredEvents.get(eventId);
  const fired = {
    opened: opened !== undefined && suppressesStart(opened, startMs),
    alerted: alerted !== undefined && suppressesStart(alerted, startMs),
  };
  if (opened !== undefined && !fired.opened) actions.push({ type: "clear-fired", eventId });
  if (alerted !== undefined && !fired.alerted) {
    actions.push({ type: "clear-alert-fired", eventId });
  }
  return fired;
}

function planInProgressEvent(
  occasion: Occasion,
  nowMs: number,
  settings: AppSettings,
  graceMs: number,
  snapshot: ScheduleSnapshot,
  actions: ScheduleAction[],
): void {
  const { event, startMs, endMs, openAtMs, opened } = occasion;
  const prev = snapshot.scheduledEventData.get(event.id);
  // Timers armed for another start or link would act on the wrong meeting.
  const timersCurrent =
    prev === undefined || (prev.startMs === startMs && prev.meetUrl === event.meetUrl);

  const lateJoin =
    settings.autoOpenEnabled &&
    isLateJoinEligible(event, startMs, endMs, nowMs, graceMs, {
      firedEvents: snapshot.firedEvents,
    });
  // Without a link only an on-time notification is left to show, so grace does not apply.
  const openDeadlineMs = browserOpenDeadlineMs(openAtMs, startMs, event.meetUrl ? graceMs : 0);
  const keepBrowserTimer =
    snapshot.pendingBrowserIds.has(event.id) && timersCurrent && !opened && nowMs < openDeadlineMs;

  if (!keepBrowserTimer) {
    actions.push({ type: "cancel-browser", eventId: event.id });
  }
  // An alert due at the start is still about to fire when a poll lands on that instant.
  if (!timersCurrent || nowMs >= startMs + TIMER_TOLERANCE_MS) {
    actions.push({ type: "cancel-alert", eventId: event.id });
  }
  actions.push({ type: "cancel-title", eventId: event.id });

  if (lateJoin && !keepBrowserTimer) {
    actions.push({
      type: "arm-browser",
      event,
      delayMs: 0,
      openAtMs: startMs,
      startMs,
      endMs,
      notify: settings.nativeNotifications,
      graceMs,
    });
  }

  if (!snapshot.inMeetingIds.has(event.id)) {
    actions.push({
      type: "start-in-meeting",
      eventId: event.id,
      title: event.title,
      meetUrl: event.meetUrl,
      openAtMs: startMs,
      startMs,
      endMs,
    });
  } else if (prev && prev.endMs !== endMs) {
    // Already in-meeting: resync if calendar end (or identity fields) changed.
    actions.push({ type: "clear-in-meeting", eventId: event.id });
    actions.push({
      type: "start-in-meeting",
      eventId: event.id,
      title: event.title,
      meetUrl: event.meetUrl,
      openAtMs: startMs,
      startMs,
      endMs,
    });
  } else if (
    prev &&
    (prev.title !== event.title || prev.meetUrl !== event.meetUrl || prev.startMs !== startMs)
  ) {
    actions.push({
      type: "update-snapshot",
      eventId: event.id,
      snapshot: {
        title: event.title,
        meetUrl: event.meetUrl,
        openAtMs: startMs,
        startMs,
        endMs,
      },
    });
  }
}

/**
 * Reconcile an upcoming event with the snapshot from an earlier poll.
 * @returns true when its open and alert timers can stay as they are.
 */
function planKnownEvent(
  occasion: Occasion,
  nowMs: number,
  snapshot: ScheduleSnapshot,
  actions: ScheduleAction[],
): boolean {
  const { event, startMs, endMs, openAtMs } = occasion;
  const prev = snapshot.scheduledEventData.get(event.id);
  if (!prev) return false;

  if (prev.startMs !== startMs) {
    actions.push({ type: "cancel-browser", eventId: event.id });
    actions.push({ type: "cancel-alert", eventId: event.id });
    actions.push({ type: "cancel-title", eventId: event.id });
    actions.push({ type: "clear-in-meeting", eventId: event.id });
    actions.push({ type: "delete-snapshot", eventId: event.id });
    return false;
  }

  const titleChanged = prev.title !== event.title;
  const occasionChanged = prev.meetUrl !== event.meetUrl || prev.openAtMs !== openAtMs;

  if (titleChanged || occasionChanged) {
    const snapshotUpdate: ScheduledEventSnapshot = {
      title: event.title,
      meetUrl: event.meetUrl,
      openAtMs,
      startMs,
      endMs,
    };
    actions.push({ type: "update-snapshot", eventId: event.id, snapshot: snapshotUpdate });
  }

  if (occasionChanged) {
    actions.push({ type: "cancel-browser", eventId: event.id });
    actions.push({ type: "cancel-alert", eventId: event.id });
    return false;
  }

  if (titleChanged && snapshot.activeTitleEventId === event.id) {
    actions.push({ type: "update-title-only", eventId: event.id, title: event.title, startMs });
  } else if (startMs - nowMs <= TITLE_BEFORE_MS && !snapshot.armedTitleIds.has(event.id)) {
    // A run of poll errors stops the countdown but leaves the snapshot in place.
    actions.push(armTitle(occasion, nowMs));
  }
  return true;
}

function planFutureTimers(
  occasion: Occasion,
  nowMs: number,
  settings: AppSettings,
  actions: ScheduleAction[],
): void {
  const { event, startMs, endMs, openAtMs, opened, alerted } = occasion;
  const delayMs = Math.max(0, openAtMs - nowMs);

  // Snapshot is independent of browser open so title countdown, skip/idempotence,
  // and alert paths work when autoOpenEnabled is false.
  const eventSnapshot: ScheduledEventSnapshot = {
    title: event.title,
    meetUrl: event.meetUrl,
    openAtMs,
    startMs,
    endMs,
  };
  actions.push({ type: "set-snapshot", eventId: event.id, snapshot: eventSnapshot });

  // Once the meeting was opened, announcing it again helps nobody.
  if (settings.windowAlert && !alerted && !opened) {
    actions.push({
      type: "arm-alert",
      event,
      delayMs,
      endMs,
      alertLeadMs: settings.alertLeadSeconds * 1000,
      openAtMs,
    });
  }

  if (settings.autoOpenEnabled && !opened) {
    actions.push({
      type: "arm-browser",
      event,
      delayMs,
      openAtMs,
      startMs,
      endMs,
      notify: settings.nativeNotifications,
      graceMs: settings.lateJoinGraceMinutes * 60_000,
    });
  }

  actions.push(armTitle(occasion, nowMs));
}

function armTitle({ event, startMs, endMs }: Occasion, nowMs: number): ScheduleAction {
  return {
    type: "arm-title",
    eventId: event.id,
    eventTitle: event.title,
    startMs,
    endMs,
    nowMs,
  };
}
