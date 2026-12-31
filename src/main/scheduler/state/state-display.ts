import type { EventId } from "../../../domain/entities/brand.js";
import type { TimersState } from "./state-timers.js";

export interface DisplayState {
  activeTitleEventId: EventId | null;
  activeInMeetingEventId: EventId | null;
  titleDirty: boolean;
  inMeetingDirty: boolean;
}

export function createDisplayState(): DisplayState {
  return {
    activeTitleEventId: null,
    activeInMeetingEventId: null,
    titleDirty: false,
    inMeetingDirty: false,
  };
}

/** A running meeting owns the tray title; upcoming countdowns must not write over it. */
export function isInMeetingTitleActive(
  s: DisplayState & Pick<TimersState, "inMeetingIntervals">,
): boolean {
  return s.activeInMeetingEventId !== null && s.inMeetingIntervals.has(s.activeInMeetingEventId);
}
