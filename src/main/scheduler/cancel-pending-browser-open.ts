import type { EventId } from "../../domain/entities/brand.js";
import { isCalendarOk } from "../../domain/entities/calendar-result.js";
import { cancelBrowserTimer } from "./browser-timer.js";
import type { ScheduledEventSnapshot, SchedulerState } from "./state/index.js";
import { FIRED_EVENT_TTL_MS } from "./state/state-timers.js";

export function cancelPendingBrowserOpenForState(
  id: EventId,
  schedulerState: SchedulerState,
  now: number = Date.now(),
): void {
  cancelBrowserTimer(id, schedulerState.timers);
  const { startMs, endMs } = findTimes(id, schedulerState) ?? { startMs: undefined, endMs: now };
  schedulerState.firedEvents.set(id, { startMs, expiresAt: endMs + FIRED_EVENT_TTL_MS });
}

/** Suspended automation has no snapshots, so fall back to the list the user joined from. */
function findTimes(
  id: EventId,
  { scheduledEventData, lastKnownEvents }: SchedulerState,
): Pick<ScheduledEventSnapshot, "startMs" | "endMs"> | undefined {
  const scheduled = scheduledEventData.get(id);
  if (scheduled) return scheduled;
  if (lastKnownEvents === null || !isCalendarOk(lastKnownEvents)) return undefined;
  const event = lastKnownEvents.events.find((known) => known.id === id);
  return (
    event && {
      startMs: new Date(event.startDate).getTime(),
      endMs: new Date(event.endDate).getTime(),
    }
  );
}
