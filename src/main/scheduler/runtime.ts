import type {
  CalendarPublication,
  CalendarRefreshReason,
} from "../../domain/entities/calendar-publication.js";
import type { MeetingEvent } from "../../domain/entities/meeting-event.js";
import type { AppSettings } from "../../domain/entities/settings.js";
import type { MeetingOpenerPort } from "../application/ports/meeting-opener-port.js";
import { createSchedulerState, type SchedulerState } from "./state/index.js";

export interface SchedulerDependencies {
  readonly calendar: {
    readonly refreshCalendarPublication: (
      reason?: CalendarRefreshReason,
    ) => Promise<CalendarPublication>;
    readonly getLastPublication: () => CalendarPublication | null;
    readonly cancelActiveCalendarRefresh: () => void;
    readonly reportCalendarPollError: (error: string, lastEvents: MeetingEvent[] | null) => void;
  };
  readonly settings: {
    readonly get: () => AppSettings;
  };
  readonly opener: MeetingOpenerPort;
}

/** Partial and offline results are answers too; `error` is an error result or an exception. */
export type FirstPollOutcome = "ok" | "error";

export interface SchedulerRuntime {
  state: SchedulerState;
  readonly dependencies: SchedulerDependencies;
  lastPollCompletedAt: number;
  pendingForcePollTimer: ReturnType<typeof setTimeout> | null;
  wakeRetryTimer: ReturnType<typeof setTimeout> | null;
  /** Waits still ahead since the last wake. Empty when nothing is to be retried. */
  wakeRetryDelaysMs: readonly number[];
  inFlightPoll: Promise<CalendarPublication | null> | null;
  queuedPollReason: CalendarRefreshReason | null;
  lifecycleGeneration: number;
  firstPollDone: boolean;
  firstPollStartMs: number;
  readonly firstPollSettled: PromiseWithResolvers<FirstPollOutcome>;
  lastSentEventsSignature: string | null;
  lastSentDisplaySignature: string | null;
  started: boolean;
}

export function createSchedulerRuntime(dependencies: SchedulerDependencies): SchedulerRuntime {
  return {
    state: createSchedulerState(),
    dependencies,
    lastPollCompletedAt: 0,
    pendingForcePollTimer: null,
    wakeRetryTimer: null,
    wakeRetryDelaysMs: [],
    inFlightPoll: null,
    queuedPollReason: null,
    lifecycleGeneration: 0,
    firstPollDone: false,
    firstPollStartMs: 0,
    firstPollSettled: Promise.withResolvers(),
    lastSentEventsSignature: null,
    lastSentDisplaySignature: null,
    started: false,
  };
}
