import type { BrowserWindow } from "electron";
import type { EventId } from "../../domain/entities/brand.js";
import type { CalendarResult } from "../../domain/entities/calendar-result.js";
import type {
  CalendarPublication,
  CalendarRefreshReason,
} from "../../domain/entities/calendar-publication.js";
import { perfTrace } from "../utils/performance-trace.js";
import { cancelPendingBrowserOpenForState } from "./cancel-pending-browser-open.js";
import { poll, republishUiForDisplayTick as republishUi } from "./poll.js";
import { purgeCalendarData } from "./purge-calendar-data.js";
import {
  createSchedulerRuntime,
  type FirstPollOutcome,
  type SchedulerDependencies,
  type SchedulerRuntime,
} from "./runtime.js";
import { clearSchedulerResources } from "./state/index.js";
import type { PowerCallbacks } from "./state/state-runtime.js";
import { cancelWakeRetry, continueWakeRetries, startWakeRetries } from "./wake-retry.js";

const FORCE_POLL_COALESCE_MS = 10_000;

/** `wake` also asks for a few retries while the network comes back. */
export type ForcePollReason = "user" | "auto" | "watch" | "power" | "wake";

export type ForcePollOptions = {
  readonly reason?: ForcePollReason;
};

export interface SchedulerFacade {
  readonly forcePoll: (options?: ForcePollOptions) => Promise<CalendarPublication | null>;
  readonly start: () => void;
  readonly stop: (options?: { readonly preserveFiredState?: boolean }) => void;
  readonly restart: () => void;
  readonly setWindow: (window: BrowserWindow) => void;
  readonly setTrayTitleCallback: (
    callback: (title: string | null, minsRemaining?: number, inMeeting?: boolean) => void,
  ) => void;
  readonly initPowerCallbacks: (callbacks: PowerCallbacks) => void;
  readonly getLastKnownEvents: () => CalendarResult | null;
  readonly republishUiForDisplayTick: () => void;
  readonly cancelPendingBrowserOpen: (id: EventId) => void;
  /** Forget the retries that a wake asked for. */
  readonly cancelWakeRetry: () => void;
  /**
   * How the first poll ended, once it has and its trace row is written. Never rejects. A poll
   * that was cancelled does not count.
   */
  readonly whenFirstPollSettled: () => Promise<FirstPollOutcome>;
  /** Drop everything known about the calendar. For an explicit disconnect only. */
  readonly purgeCalendarData: () => void;
}

export type { FirstPollOutcome, SchedulerDependencies };
export type { PowerCallbacks };

function resetRuntimeState(runtime: SchedulerRuntime, preserveFiredState: boolean): void {
  const previousState = runtime.state;
  const firedEvents = preserveFiredState ? new Map(previousState.firedEvents) : null;
  const alertFiredEvents = preserveFiredState ? new Map(previousState.alertFiredEvents) : null;
  const cancelledEvents = preserveFiredState ? new Set(previousState.cancelledEvents) : null;
  const lastKnownEvents = previousState.lastKnownEvents;
  clearSchedulerResources(previousState, {
    preserveFiredState,
    preserveLastKnownEvents: true,
  });

  const nextState = createSchedulerRuntime(runtime.dependencies).state;
  nextState.win = previousState.win;
  nextState.onTrayTitleUpdate = previousState.onTrayTitleUpdate ?? null;
  nextState.powerCallbacks = previousState.powerCallbacks ?? null;
  nextState.lastKnownEvents = lastKnownEvents;
  // A caller still waiting on a poll from before the reset must never match a new epoch.
  nextState.pollEpoch = previousState.pollEpoch;
  if (firedEvents !== null) nextState.firedEvents = firedEvents;
  if (alertFiredEvents !== null) nextState.alertFiredEvents = alertFiredEvents;
  if (cancelledEvents !== null) nextState.cancelledEvents = cancelledEvents;
  runtime.state = nextState;
}

export function createSchedulerFacade(
  dependencies: SchedulerDependencies,
  runtime: SchedulerRuntime = createSchedulerRuntime(dependencies),
): SchedulerFacade {
  function settleFirstPoll(outcome: FirstPollOutcome): void {
    if (runtime.firstPollDone) return;
    runtime.firstPollDone = true;
    perfTrace({
      operation: "startup-phase",
      phase: "first-poll",
      outcome,
      startMs: runtime.firstPollStartMs,
      durationMs: Math.max(0, performance.now() - runtime.firstPollStartMs),
    });
    runtime.firstPollSettled.resolve(outcome);
  }

  async function runGuardedPoll(
    reason: CalendarRefreshReason = "background",
  ): Promise<CalendarPublication | null> {
    if (runtime.inFlightPoll !== null) {
      if (runtime.queuedPollReason !== "user") runtime.queuedPollReason = reason;
      return runtime.inFlightPoll;
    }
    if (!runtime.firstPollDone) runtime.firstPollStartMs = performance.now();
    const run = (async (): Promise<CalendarPublication | null> => {
      let currentReason = reason;
      while (true) {
        const generation = runtime.lifecycleGeneration;
        const isCurrentGeneration = (): boolean => runtime.lifecycleGeneration === generation;
        let latest: CalendarPublication | null;
        let outcome: FirstPollOutcome | "cancelled" = "error";
        try {
          latest = await poll(runtime, isCurrentGeneration, currentReason);
          // A failed poll adds to the count and a result ends it. A cancelled one does neither.
          if (runtime.state.consecutiveErrors === 0) outcome = latest === null ? "cancelled" : "ok";
        } finally {
          if (isCurrentGeneration()) {
            runtime.lastPollCompletedAt = Date.now();
            if (outcome !== "cancelled") settleFirstPoll(outcome);
          }
        }
        if (runtime.queuedPollReason === null) {
          continueWakeRetries(runtime, latest, () => void forcePoll());
          return latest;
        }
        currentReason = runtime.queuedPollReason;
        runtime.queuedPollReason = null;
      }
    })();
    runtime.inFlightPoll = run;
    try {
      return await run;
    } finally {
      runtime.inFlightPoll = null;
    }
  }

  function scheduleNextPoll(epoch: number): void {
    if (runtime.state.pollTimeout !== null) clearTimeout(runtime.state.pollTimeout);
    runtime.state.pollTimeout = setTimeout(
      async () => {
        runtime.state.pollTimeout = null;
        await runGuardedPoll();
        if (runtime.started && runtime.state.pollEpoch === epoch) {
          scheduleNextPoll(epoch);
        }
      },
      runtime.state.powerCallbacks?.getPollInterval?.() ?? 2 * 60 * 1000,
    );
  }

  async function forcePoll(options?: ForcePollOptions): Promise<CalendarPublication | null> {
    const reason = options?.reason ?? "auto";
    if (reason === "wake") startWakeRetries(runtime);
    const now = Date.now();
    if (reason !== "user" && now - runtime.lastPollCompletedAt < FORCE_POLL_COALESCE_MS) {
      if (runtime.pendingForcePollTimer === null) {
        const remainingMs = FORCE_POLL_COALESCE_MS - (now - runtime.lastPollCompletedAt);
        runtime.pendingForcePollTimer = setTimeout(() => {
          runtime.pendingForcePollTimer = null;
          void forcePoll({ reason: "auto" });
        }, remainingMs);
      }
      return runtime.inFlightPoll === null ? null : runGuardedPoll();
    }

    if (runtime.pendingForcePollTimer !== null) {
      clearTimeout(runtime.pendingForcePollTimer);
      runtime.pendingForcePollTimer = null;
    }
    if (runtime.state.pollTimeout !== null) {
      clearTimeout(runtime.state.pollTimeout);
      runtime.state.pollTimeout = null;
    }
    runtime.started = true;
    runtime.state.pollEpoch += 1;
    const epoch = runtime.state.pollEpoch;
    const publication = await runGuardedPoll(reason === "user" ? "user" : "background");
    if (runtime.started && runtime.state.pollEpoch === epoch) scheduleNextPoll(epoch);
    return publication;
  }

  function start(): void {
    if (runtime.started) return;
    runtime.started = true;
    runtime.state.pollEpoch += 1;
    const epoch = runtime.state.pollEpoch;
    void runGuardedPoll().then(() => {
      if (runtime.started && runtime.state.pollEpoch === epoch) scheduleNextPoll(epoch);
    });
  }

  function stop(options?: { readonly preserveFiredState?: boolean }): void {
    runtime.started = false;
    runtime.lifecycleGeneration += 1;
    runtime.queuedPollReason = null;
    dependencies.calendar.cancelActiveCalendarRefresh();
    if (runtime.pendingForcePollTimer !== null) {
      clearTimeout(runtime.pendingForcePollTimer);
      runtime.pendingForcePollTimer = null;
    }
    cancelWakeRetry(runtime);
    resetRuntimeState(runtime, options?.preserveFiredState ?? false);
    runtime.state.onTrayTitleUpdate?.(null);
    console.log("[scheduler] Stopped");
  }

  function restart(): void {
    stop({ preserveFiredState: true });
    start();
  }

  return {
    forcePoll,
    start,
    stop,
    restart,
    setWindow: (window) => {
      runtime.state.win = window;
    },
    setTrayTitleCallback: (callback) => {
      runtime.state.onTrayTitleUpdate = callback;
    },
    initPowerCallbacks: (callbacks) => {
      runtime.state.powerCallbacks = callbacks;
    },
    getLastKnownEvents: () => runtime.state.lastKnownEvents,
    republishUiForDisplayTick: () => republishUi(runtime),
    cancelPendingBrowserOpen: (id) => cancelPendingBrowserOpenForState(id, runtime.state),
    cancelWakeRetry: () => cancelWakeRetry(runtime),
    whenFirstPollSettled: () => runtime.firstPollSettled.promise,
    purgeCalendarData: () => purgeCalendarData(runtime),
  };
}
