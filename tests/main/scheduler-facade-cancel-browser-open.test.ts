import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSchedulerFacade } from "../../src/main/scheduler/facade.js";
import type { EventId } from "../../src/domain/entities/brand.js";
import { calendarOfflineOk } from "../../src/domain/entities/calendar-result.js";
import type { MeetingEvent } from "../../src/domain/entities/meeting-event.js";
import { schedulerTestContext } from "../helpers/scheduler-runtime.js";
import {
  asTestEventId,
  asTestIsoUtc,
  createMockEvent,
  createMockSettings,
  okCalendarResult,
} from "../helpers/test-utils.js";

function scheduledFacade(id: EventId) {
  const now = Date.now();
  const event = createMockEvent({
    id,
    startDate: asTestIsoUtc(new Date(now + 61_000).toISOString()),
    endDate: asTestIsoUtc(new Date(now + 120_000).toISOString()),
  });
  const context = schedulerTestContext(
    createMockSettings({ openBeforeMinutes: 1, windowAlert: false }),
    { publicationGeneration: 1, result: okCalendarResult([event]) },
  );
  return { context, facade: createSchedulerFacade(context.dependencies), event };
}

function movedBy(event: MeetingEvent, delayMs: number): MeetingEvent {
  const shift = (iso: string) => asTestIsoUtc(new Date(Date.parse(iso) + delayMs).toISOString());
  return { ...event, startDate: shift(event.startDate), endDate: shift(event.endDate) };
}

describe("SchedulerFacade.cancelPendingBrowserOpen", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("clears the pending browser timer for the given event id", async () => {
    const { context, facade, event } = scheduledFacade(asTestEventId("cancel-1"));
    await facade.forcePoll({ reason: "user" });

    facade.cancelPendingBrowserOpen(event.id);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(context.open).not.toHaveBeenCalled();
    facade.stop();
  });

  it("suppresses re-arming on later refresh polls", async () => {
    const { context, facade, event } = scheduledFacade(asTestEventId("cancel-2"));
    await facade.forcePoll({ reason: "user" });
    facade.cancelPendingBrowserOpen(event.id);

    await facade.forcePoll({ reason: "user" });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(context.open).not.toHaveBeenCalled();
    facade.stop();
  });

  it("records the start it applies to, so a rescheduled meeting still opens", async () => {
    const { context, facade, event } = scheduledFacade(asTestEventId("cancel-moved"));
    await facade.forcePoll({ reason: "user" });
    facade.cancelPendingBrowserOpen(event.id);

    context.refresh.mockResolvedValue({
      publicationGeneration: 2,
      result: okCalendarResult([movedBy(event, 5 * 60_000)]),
    });
    await facade.forcePoll({ reason: "user" });
    await vi.advanceTimersByTimeAsync(1_000 + 5 * 60_000);

    expect(context.open).toHaveBeenCalledOnce();
    facade.stop();
  });

  it("takes the start from the last known events when automation is suspended", async () => {
    const { context, facade, event } = scheduledFacade(asTestEventId("cancel-offline"));
    context.refresh.mockResolvedValue({
      publicationGeneration: 1,
      result: calendarOfflineOk([event], Date.now(), Date.now()),
    });
    await facade.forcePoll({ reason: "user" });
    facade.cancelPendingBrowserOpen(event.id);

    context.refresh.mockResolvedValue({
      publicationGeneration: 2,
      result: okCalendarResult([event]),
    });
    await facade.forcePoll({ reason: "user" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(context.open).not.toHaveBeenCalled();

    context.refresh.mockResolvedValue({
      publicationGeneration: 3,
      result: okCalendarResult([movedBy(event, 5 * 60_000)]),
    });
    await facade.forcePoll({ reason: "user" });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(context.open).toHaveBeenCalledOnce();
    facade.stop();
  });
  it("is idempotent", () => {
    const { facade, event } = scheduledFacade(asTestEventId("cancel-3"));
    facade.cancelPendingBrowserOpen(event.id);
    expect(() => facade.cancelPendingBrowserOpen(event.id)).not.toThrow();
    facade.stop();
  });

  it("is safe when no timer exists", () => {
    const context = schedulerTestContext();
    const facade = createSchedulerFacade(context.dependencies);
    expect(() => facade.cancelPendingBrowserOpen(asTestEventId("missing"))).not.toThrow();
    facade.stop();
  });
});
