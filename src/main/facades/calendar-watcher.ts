import type { CalendarPublication } from "../../domain/entities/calendar-publication.js";
import type { CalendarPort } from "../application/ports/calendar-port.js";
import type { ForcePollOptions } from "../scheduler/facade.js";
import { calendarLog } from "../utils/log.js";

export interface CalendarWatcherDependencies {
  readonly getCalendarPort: () => Promise<CalendarPort>;
  readonly forcePoll: (options?: ForcePollOptions) => Promise<CalendarPublication | null>;
}

export interface CalendarWatcher {
  readonly start: () => void;
  readonly stop: () => void;
  readonly revive: () => void;
}

export function createCalendarWatcher(dependencies: CalendarWatcherDependencies): CalendarWatcher {
  let started = false;
  let watchPort: CalendarPort | null = null;
  let pendingPort: Promise<CalendarPort> | null = null;
  let lifecycleGeneration = 0;

  const start = (): void => {
    if (started) return;

    started = true;
    const generation = ++lifecycleGeneration;
    const portPromise = dependencies.getCalendarPort();
    pendingPort = portPromise;

    void portPromise
      .then((port) => {
        if (!started || lifecycleGeneration !== generation) return;

        watchPort = port;
        pendingPort = null;
        if (port.startWatch) {
          port.startWatch(() => {
            if (started && lifecycleGeneration === generation) {
              void dependencies.forcePoll({ reason: "watch" }).catch((err: unknown) => {
                calendarLog.warn("watch-poll-failed", { error: err });
              });
            }
          });
          console.log("[calendar-watcher] Watch started");
        } else {
          console.log("[calendar-watcher] No watch (poll-only)");
        }
      })
      .catch((err: unknown) => {
        if (started && lifecycleGeneration === generation) {
          pendingPort = null;
          calendarLog.warn("watch-start-failed", { error: err });
        }
      });
  };

  const stop = (): void => {
    if (!started && watchPort === null) return;

    started = false;
    ++lifecycleGeneration;
    pendingPort = null;
    try {
      watchPort?.stopWatch?.();
    } catch (err) {
      calendarLog.warn("watch-stop-failed", { error: err });
    }
    watchPort = null;
    console.log("[calendar-watcher] Stopped");
  };

  const revive = (): void => {
    if (!started) return;

    if (watchPort?.reviveWatch) {
      try {
        watchPort.reviveWatch();
      } catch (err) {
        calendarLog.warn("watch-revive-failed", { error: err });
      }
      return;
    }

    const portPromise = pendingPort;
    if (portPromise === null) return;

    const generation = lifecycleGeneration;
    void portPromise
      .then((port) => {
        if (started && lifecycleGeneration === generation) {
          port.reviveWatch?.();
        }
      })
      .catch((err: unknown) => {
        if (started && lifecycleGeneration === generation) {
          calendarLog.warn("watch-revive-failed", { error: err });
        }
      });
  };

  return { start, stop, revive };
}
