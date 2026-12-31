import type { CalendarPublication } from "../../domain/entities/calendar-publication.js";
import { isCalendarAutomationEligible } from "../../domain/entities/calendar-result.js";
import type { SchedulerRuntime } from "./runtime.js";

/**
 * Waits after a poll that brought no complete result, once per wake. The network often returns
 * seconds after the machine does. None is shorter than the coalesce window of `forcePoll`, and
 * each starts when a poll has settled, so no retry is swallowed and none needs a way around it.
 */
const WAKE_RETRY_DELAYS_MS: readonly number[] = [10_000, 20_000, 40_000];

function clearWakeRetryTimer(runtime: SchedulerRuntime): void {
  if (runtime.wakeRetryTimer === null) return;
  clearTimeout(runtime.wakeRetryTimer);
  runtime.wakeRetryTimer = null;
}

export function startWakeRetries(runtime: SchedulerRuntime): void {
  clearWakeRetryTimer(runtime);
  runtime.wakeRetryDelaysMs = WAKE_RETRY_DELAYS_MS;
}

export function cancelWakeRetry(runtime: SchedulerRuntime): void {
  clearWakeRetryTimer(runtime);
  runtime.wakeRetryDelaysMs = [];
}

/** Call after every poll, so that a complete result ends the retries whoever asked for it. */
export function continueWakeRetries(
  runtime: SchedulerRuntime,
  publication: CalendarPublication | null,
  retry: () => void,
): void {
  if (publication !== null && isCalendarAutomationEligible(publication.result)) {
    cancelWakeRetry(runtime);
    return;
  }
  clearWakeRetryTimer(runtime);
  const [delayMs, ...later] = runtime.wakeRetryDelaysMs;
  if (delayMs === undefined) return;
  runtime.wakeRetryDelaysMs = later;
  runtime.wakeRetryTimer = setTimeout(() => {
    runtime.wakeRetryTimer = null;
    retry();
  }, delayMs);
}
