import type { MeetingEvent } from "../../domain/entities/meeting-event.js";
import type { EventId, IsoUtc } from "../../domain/entities/brand.js";
import { asIsoUtc } from "../../domain/entities/brand.js";
import { FIRED_EVENT_TTL_MS } from "./state/state-timers.js";
import { showAlert } from "../windows/alert-window.js";
import type { SchedulerRuntime } from "./runtime.js";
import { cancelPendingBrowserOpenForState } from "./cancel-pending-browser-open.js";
import { TIMER_TOLERANCE_MS } from "./late-join.js";
import { isInQuietHours } from "../../domain/entities/settings.js";
import { schedulerLog } from "../utils/log.js";
import type { TimersState } from "./state/state-timers.js";

/** Default alert lead before browser open (overridden by settings). */
const DEFAULT_ALERT_OFFSET_MS = 60 * 1000;

export const ALERT_OFFSET_MS: number = DEFAULT_ALERT_OFFSET_MS;

/**
 * Schedule an alert timer for a meeting event.
 * Fires `alertLeadMs` before the browser open to show a full-screen overlay.
 */
export function scheduleAlertTimer(
  runtime: SchedulerRuntime,
  event: MeetingEvent,
  effectiveDelay: number,
  endMs: number,
  alertLeadMs: number = DEFAULT_ALERT_OFFSET_MS,
  openAtMs?: number,
): void {
  const state = runtime.state;
  const generation = runtime.lifecycleGeneration;
  const { alertTimers, alertFiredEvents, alertOwners } = state;
  cancelAlertTimer(event.id, state);
  const owner = {};
  alertOwners.set(event.id, owner);

  const startMs = new Date(event.startDate).getTime();
  const alertDelayMs = Math.max(0, effectiveDelay - alertLeadMs);
  const autoOpenAt: IsoUtc | undefined = (() => {
    if (openAtMs === undefined) return undefined;
    const branded = asIsoUtc(new Date(openAtMs).toISOString());
    return branded.ok ? branded.value : undefined;
  })();

  const alertHandle = setTimeout(() => {
    if (
      runtime.state !== state ||
      runtime.lifecycleGeneration !== generation ||
      alertTimers.get(event.id) !== alertHandle ||
      alertOwners.get(event.id) !== owner
    )
      return;
    alertTimers.delete(event.id);
    // The wall clock can jump past the start while the machine sleeps.
    if (Date.now() >= startMs + TIMER_TOLERANCE_MS) {
      alertOwners.delete(event.id);
      return;
    }
    alertFiredEvents.set(event.id, { startMs, expiresAt: endMs + FIRED_EVENT_TTL_MS });
    const isCurrent = (): boolean =>
      runtime.state === state &&
      runtime.lifecycleGeneration === generation &&
      alertOwners.get(event.id) === owner;
    const canShow = (): boolean => {
      if (!isCurrent()) return false;
      const settings = runtime.dependencies.settings.get();
      return !(
        settings.quietHoursEnabled &&
        isInQuietHours(new Date(), settings.quietHoursStart, settings.quietHoursEnd)
      );
    };
    if (!canShow()) return;
    // A rename updates the snapshot and leaves this timer armed.
    const title = state.scheduledEventData.get(event.id)?.title ?? event.title;
    try {
      showAlert(
        { ...event, title },
        () => {
          if (isCurrent()) cancelPendingBrowserOpenForState(event.id, state);
        },
        autoOpenAt,
        canShow,
      );
    } catch (err) {
      schedulerLog.error("alert-failed", { error: err });
    }
    console.log(
      `[scheduler] Alert shown for "${title}" (${Math.round(alertDelayMs / 1000)}s before open)`,
    );
  }, alertDelayMs);
  alertTimers.set(event.id, alertHandle);
}

/**
 * Cancel an alert timer for a specific event.
 */
export function cancelAlertTimer(eventId: EventId, state: TimersState): void {
  state.alertOwners.delete(eventId);
  const handle = state.alertTimers.get(eventId);
  if (handle) {
    clearTimeout(handle);
    state.alertTimers.delete(eventId);
  }
}
