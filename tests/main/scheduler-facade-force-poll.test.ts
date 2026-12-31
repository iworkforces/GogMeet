import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CalendarPublication } from "../../src/domain/entities/calendar-publication.js";
import {
  calendarErr,
  calendarLiveOk,
  calendarOfflineOk,
} from "../../src/domain/entities/calendar-result.js";
import { createSchedulerFacade, type SchedulerFacade } from "../../src/main/scheduler/facade.js";
import {
  calendarPublication,
  schedulerTestContext,
  type SchedulerTestContext,
} from "../helpers/scheduler-runtime.js";

const FORCE_POLL_COALESCE_MS = 10_000;
const POLL_INTERVAL_MS = 2 * 60_000;

interface DeferredPublication {
  readonly promise: Promise<CalendarPublication>;
  readonly resolve: (publication: CalendarPublication) => void;
}

function deferredPublication(): DeferredPublication {
  let resolve = (_publication: CalendarPublication): void => {};
  const promise = new Promise<CalendarPublication>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

describe("SchedulerFacade force-poll coordination", () => {
  let context: SchedulerTestContext;
  let facade: SchedulerFacade;

  beforeEach(() => {
    vi.useFakeTimers();
    context = schedulerTestContext();
    facade = createSchedulerFacade(context.dependencies, context.runtime);
    facade.initPowerCallbacks({
      getPollInterval: () => POLL_INTERVAL_MS,
      preventSleep: vi.fn(),
      allowSleep: vi.fn(),
    });
  });

  afterEach(() => {
    facade.stop();
    vi.useRealTimers();
  });

  it("schedules one deferred poll inside the coalesce window", async () => {
    await facade.forcePoll();
    await facade.forcePoll();
    await facade.forcePoll({ reason: "watch" });
    await facade.forcePoll({ reason: "auto" });
    expect(context.refresh).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(FORCE_POLL_COALESCE_MS);

    expect(context.refresh).toHaveBeenCalledTimes(2);
  });

  it("lets user polls bypass coalescing", async () => {
    await facade.forcePoll({ reason: "auto" });
    await facade.forcePoll({ reason: "user" });
    expect(context.refresh).toHaveBeenCalledTimes(2);
  });

  it("tells the calendar whether the user asked for the poll", async () => {
    const deferred = deferredPublication();
    context.refresh.mockReturnValueOnce(deferred.promise);
    const first = facade.forcePoll({ reason: "auto" });
    const second = facade.forcePoll({ reason: "user" });
    deferred.resolve(calendarPublication());
    await Promise.all([first, second]);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

    expect(context.refresh.mock.calls).toEqual([["background"], ["user"], ["background"]]);
  });
  it("cancels a deferred auto poll when a user poll runs", async () => {
    await facade.forcePoll({ reason: "auto" });
    await facade.forcePoll({ reason: "auto" });
    await facade.forcePoll({ reason: "user" });

    await vi.advanceTimersByTimeAsync(FORCE_POLL_COALESCE_MS * 2);

    expect(context.refresh).toHaveBeenCalledTimes(2);
  });

  it("cancels a deferred poll when stopped", async () => {
    await facade.forcePoll();
    await facade.forcePoll();
    facade.stop();

    await vi.advanceTimersByTimeAsync(FORCE_POLL_COALESCE_MS * 2);

    expect(context.refresh).toHaveBeenCalledOnce();
  });

  it("runs one follow-up for requests arriving during a deferred poll", async () => {
    await facade.forcePoll();
    const deferred = deferredPublication();
    context.refresh.mockReturnValueOnce(deferred.promise);
    await facade.forcePoll();
    await vi.advanceTimersByTimeAsync(FORCE_POLL_COALESCE_MS);
    expect(context.refresh).toHaveBeenCalledTimes(2);

    const requests = [facade.forcePoll(), facade.forcePoll(), facade.forcePoll()];
    deferred.resolve(calendarPublication(2));
    await Promise.all(requests);

    expect(context.refresh).toHaveBeenCalledTimes(3);
  });

  it("does not overlap an in-flight poll", async () => {
    const deferred = deferredPublication();
    context.refresh.mockReturnValueOnce(deferred.promise);
    const first = facade.forcePoll();
    await Promise.resolve();

    const second = facade.forcePoll();
    expect(context.refresh).toHaveBeenCalledOnce();
    deferred.resolve(calendarPublication());
    await Promise.all([first, second]);

    expect(context.refresh).toHaveBeenCalledTimes(2);
  });

  it("coalesces many overlapping requests into one follow-up", async () => {
    const deferred = deferredPublication();
    context.refresh.mockReturnValueOnce(deferred.promise);
    const first = facade.forcePoll();
    await Promise.resolve();

    const overlapping = Array.from({ length: 4 }, () => facade.forcePoll());
    deferred.resolve(calendarPublication());
    await Promise.all([first, ...overlapping]);

    expect(context.refresh).toHaveBeenCalledTimes(2);
  });

  it("clears the in-flight guard after a rejected refresh", async () => {
    context.refresh.mockRejectedValueOnce(new Error("boom"));
    await facade.forcePoll();
    await facade.forcePoll({ reason: "user" });
    expect(context.refresh).toHaveBeenCalledTimes(2);
  });

  it("waits for the startup poll to settle before arming cadence", async () => {
    const deferred = deferredPublication();
    context.refresh.mockReturnValueOnce(deferred.promise);
    facade.start();
    facade.start();
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(context.refresh).toHaveBeenCalledOnce();
    deferred.resolve(calendarPublication());
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

    expect(context.refresh).toHaveBeenCalledTimes(2);
  });

  it("queues a request arriving while the first follow-up is running", async () => {
    const firstDeferred = deferredPublication();
    const secondDeferred = deferredPublication();
    context.refresh
      .mockReturnValueOnce(firstDeferred.promise)
      .mockReturnValueOnce(secondDeferred.promise);
    const first = facade.forcePoll();
    await Promise.resolve();
    const second = facade.forcePoll();

    firstDeferred.resolve(calendarPublication(1));
    await Promise.resolve();
    await Promise.resolve();
    expect(context.refresh).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + FORCE_POLL_COALESCE_MS + 1);
    const third = facade.forcePoll();
    secondDeferred.resolve(calendarPublication(2));
    await Promise.all([first, second, third]);

    expect(context.refresh).toHaveBeenCalledTimes(3);
  });

  it("keeps one poll loop when a restart lands while a forced poll is in flight", async () => {
    const before = deferredPublication();
    const after = deferredPublication();
    context.refresh.mockReturnValueOnce(before.promise).mockReturnValueOnce(after.promise);
    facade.start();
    const straddling = facade.forcePoll({ reason: "user" });
    facade.restart();
    const next = facade.forcePoll({ reason: "user" });

    before.resolve(calendarPublication(1));
    after.resolve(calendarPublication(2));
    await Promise.all([straddling, next]);
    expect(context.refresh).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(3 * POLL_INTERVAL_MS);
    expect(context.refresh).toHaveBeenCalledTimes(5);
  });

  it("only ever raises the poll epoch, so no caller from before a reset can match", async () => {
    const epochs = [context.runtime.state.pollEpoch];
    const steps = [
      () => facade.start(),
      () => facade.forcePoll({ reason: "user" }),
      () => facade.restart(),
      () => facade.stop(),
      () => facade.start(),
      () => facade.forcePoll({ reason: "user" }),
    ];
    for (const step of steps) {
      await step();
      epochs.push(context.runtime.state.pollEpoch);
    }

    expect(epochs).toEqual([0, 1, 2, 3, 3, 4, 5]);
  });

  it("replaces a poll that is already pending instead of adding a second one", async () => {
    const deferred = deferredPublication();
    context.refresh.mockReturnValueOnce(deferred.promise);
    const polling = facade.forcePoll({ reason: "user" });
    const pending = vi.fn();
    context.runtime.state.pollTimeout = setTimeout(pending, POLL_INTERVAL_MS);

    deferred.resolve(calendarPublication());
    await polling;
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

    expect(pending).not.toHaveBeenCalled();
    expect(context.refresh).toHaveBeenCalledTimes(2);
  });

  it("drops a poll that resolves after a purge and keeps the cadence", async () => {
    const deferred = deferredPublication();
    context.refresh.mockReturnValueOnce(deferred.promise);
    const polling = facade.forcePoll({ reason: "user" });
    facade.purgeCalendarData();

    deferred.resolve(calendarPublication());

    expect(await polling).toBeNull();
    expect(facade.getLastKnownEvents()).toBeNull();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(context.refresh).toHaveBeenCalledTimes(2);
    expect(facade.getLastKnownEvents()).not.toBeNull();
  });

  describe("after a wake", () => {
    const offline: CalendarPublication = {
      publicationGeneration: 1,
      result: calendarOfflineOk([], Date.now(), Date.now()),
    };
    const failed: CalendarPublication = {
      publicationGeneration: 1,
      result: calendarErr("offline", "runtime"),
    };
    const partial: CalendarPublication = {
      publicationGeneration: 1,
      result: calendarLiveOk([], "partial"),
    };

    /** Seconds after the wake at which the calendar was asked again. */
    async function pollTimes(seconds: number): Promise<number[]> {
      const times: number[] = [];
      for (let second = 1; second <= seconds; second += 1) {
        const before = context.refresh.mock.calls.length;
        await vi.advanceTimersByTimeAsync(1000);
        if (context.refresh.mock.calls.length > before) times.push(second);
      }
      return times;
    }

    it.each([
      ["offline", offline],
      ["failed", failed],
      ["partial", partial],
    ])("retries %s results at growing delays, then leaves it to the interval", async (_, result) => {
      context.refresh.mockResolvedValue(result);

      await facade.forcePoll({ reason: "wake" });

      expect(await pollTimes(320)).toEqual([10, 30, 70, 190, 310]);
      expect(context.refresh.mock.calls.flat()).not.toContain("user");
    });

    it("stops at the first complete result, also when somebody else asked for it", async () => {
      context.refresh.mockResolvedValue(offline);
      await facade.forcePoll({ reason: "wake" });
      expect(await pollTimes(10)).toEqual([10]);

      context.refresh.mockResolvedValue(calendarPublication());
      await facade.forcePoll({ reason: "user" });

      expect(await pollTimes(119)).toEqual([]);
    });

    it("retries a wake whose first poll was coalesced", async () => {
      context.refresh.mockResolvedValue(offline);
      await facade.forcePoll({ reason: "auto" });
      await vi.advanceTimersByTimeAsync(4000);

      expect(await facade.forcePoll({ reason: "wake" })).toBeNull();

      expect(await pollTimes(80)).toEqual([6, 16, 36, 76]);
    });

    it("waits for a slow poll instead of starting a retry beside it", async () => {
      const slow = deferredPublication();
      context.refresh.mockReturnValueOnce(slow.promise).mockResolvedValue(offline);
      void facade.forcePoll({ reason: "wake" });

      expect(await pollTimes(60)).toEqual([]);
      slow.resolve(offline);
      expect(await pollTimes(10)).toEqual([10]);
    });

    it.each([
      ["cancelled", () => facade.cancelWakeRetry()],
      ["purged", () => facade.purgeCalendarData()],
      ["stopped", () => facade.stop()],
    ])("drops the pending retries when %s", async (_, end) => {
      context.refresh.mockResolvedValue(offline);
      await facade.forcePoll({ reason: "wake" });
      end();
      expect(await pollTimes(119)).toEqual([]);

      const slow = deferredPublication();
      context.refresh.mockReturnValueOnce(slow.promise);
      const polling = facade.forcePoll({ reason: "wake" });
      end();
      slow.resolve(offline);
      await polling;
      expect(await pollTimes(119)).toEqual([]);
    });

    it("retries nothing after a change of the power supply", async () => {
      context.refresh.mockResolvedValue(offline);
      await facade.forcePoll({ reason: "power" });
      expect(await pollTimes(119)).toEqual([]);
    });
  });
});
