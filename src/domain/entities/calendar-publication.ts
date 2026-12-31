import type { CalendarResult } from "./calendar-result.js";

/** Why a refresh runs. A `user` refresh may bypass provider back-off and cooldowns. */
export type CalendarRefreshReason = "user" | "background";

/**
 * Main-process publication envelope for coordinated calendar refreshes.
 * Carried on IPC GET_EVENTS and RESULT_UPDATED push.
 */
export interface CalendarPublication {
  readonly publicationGeneration: number;
  readonly result: CalendarResult;
}
