import type { MeetingEvent } from "../../domain/entities/meeting-event.js";
import type { EventId } from "../../domain/entities/brand.js";
import { suppressesStart, type FiredEntry } from "./state/state-timers.js";

/**
 * How late a due timer may run and still count as on time. Covers event-loop delay,
 * and stays well under a minute so a callback that slept through the start is dropped.
 */
export const TIMER_TOLERANCE_MS: number = 5_000;

/** Minimal state surface for late-join eligibility (avoids coupling to full SchedulerState). */
export interface LateJoinStateView {
  readonly firedEvents: ReadonlyMap<EventId, FiredEntry>;
}

/** When a pending auto-open is too late: just past its due time, or the end of the grace window. */
export function browserOpenDeadlineMs(openAtMs: number, startMs: number, graceMs: number): number {
  return Math.max(openAtMs + TIMER_TOLERANCE_MS, startMs + graceMs);
}

/**
 * Whether an in-progress meeting may still auto-open within the grace window.
 * Uses `firedEvents` only for suppression — never title-countdown `cancelledEvents`.
 */
export function isLateJoinEligible(
  event: MeetingEvent,
  startMs: number,
  endMs: number,
  now: number,
  graceMs: number,
  s: LateJoinStateView,
): boolean {
  if (event.isAllDay || !event.meetUrl) return false;
  const fired = s.firedEvents.get(event.id);
  if (fired !== undefined && suppressesStart(fired, startMs)) return false;
  if (endMs <= now) return false;
  if (graceMs <= 0) return false;
  return startMs <= now && now < startMs + graceMs;
}
