import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CalendarPublication } from "../../src/domain/entities/calendar-publication.js";
import {
  calendarOfflineOk,
  type CalendarResult,
} from "../../src/domain/entities/calendar-result.js";
import type { MeetingEvent } from "../../src/domain/entities/meeting-event.js";
import { getActiveCalendarProvider } from "../../src/main/calendar/factory.js";
import type { CalendarProvider } from "../../src/main/calendar/provider.js";
import type { AppGraph } from "../../src/main/composition/app-graph.js";
import type { CalendarWatcherDependencies } from "../../src/main/facades/calendar-watcher.js";
import { createTestAppGraph } from "../../src/main/composition/create-test-app-graph.js";
import { mainBus } from "../../src/main/events.js";
import {
  _hasDisplayHorizonTimerForTest,
  _resetDisplayHorizonForTest,
} from "../../src/main/system/display-horizon.js";
import { showAlert } from "../../src/main/windows/alert-window.js";
import {
  okCalendarResult,
  createMockEvent,
  createMockSettings,
  asTestEventId,
  asTestIsoUtc,
} from "../helpers/test-utils.js";

vi.mock("../../src/main/calendar/factory.js", () => ({
  getActiveCalendarProvider: vi.fn(),
  resetCalendarProvider: vi.fn(),
}));
vi.mock("../../src/main/windows/alert-window.js", () => ({ showAlert: vi.fn() }));

vi.mock("../../src/main/facades/calendar-watcher.js", () => ({
  createCalendarWatcher: (dependencies: CalendarWatcherDependencies) => ({
    start: () => {
      void dependencies.forcePoll({ reason: "watch" });
    },
    stop: vi.fn(),
    revive: vi.fn(),
  }),
  startCalendarWatcher: vi.fn(),
  stopCalendarWatcher: vi.fn(),
  reviveCalendarWatcher: vi.fn(),
}));

describe("createTestAppGraph", () => {
  it("keeps real joins bound to their graph opener after another graph is constructed", async () => {
    const firstEvent = createMockEvent({ id: asTestEventId("first-event") });
    const secondEvent = createMockEvent({ id: asTestEventId("second-event") });
    const firstOpen = vi.fn().mockResolvedValue({ ok: true as const, value: undefined });
    const secondOpen = vi.fn().mockResolvedValue({ ok: true as const, value: undefined });
    const firstGetEvents = vi.fn().mockResolvedValue(okCalendarResult([firstEvent]));
    const secondGetEvents = vi.fn().mockResolvedValue(okCalendarResult([secondEvent]));
    const firstCancel = vi.fn();
    const secondCancel = vi.fn();

    const first = createTestAppGraph({
      calendar: { getEventsResult: firstGetEvents },
      settings: { get: vi.fn(() => createMockSettings({ openBeforeMinutes: 2 })) },
      scheduler: {
        getLastKnownEvents: vi.fn(() => null),
        cancelPendingBrowserOpen: firstCancel,
      },
      opener: { open: firstOpen },
    });
    const second = createTestAppGraph({
      calendar: { getEventsResult: secondGetEvents },
      settings: { get: vi.fn(() => createMockSettings({ openBeforeMinutes: 7 })) },
      scheduler: {
        getLastKnownEvents: vi.fn(() => null),
        cancelPendingBrowserOpen: secondCancel,
      },
      opener: { open: secondOpen },
    });

    await first.join.byId(firstEvent.id);

    expect.soft(firstGetEvents).toHaveBeenCalledOnce();
    expect.soft(secondGetEvents).not.toHaveBeenCalled();
    expect.soft(firstOpen).toHaveBeenCalledOnce();
    expect.soft(secondOpen).not.toHaveBeenCalled();
    expect.soft(firstCancel).toHaveBeenCalledWith(firstEvent.id);
    expect.soft(secondCancel).not.toHaveBeenCalled();

    await second.join.byId(secondEvent.id);

    expect.soft(secondGetEvents).toHaveBeenCalledOnce();
    expect.soft(secondOpen).toHaveBeenCalledOnce();
    expect.soft(secondCancel).toHaveBeenCalledWith(secondEvent.id);
  });

  it("finalizes overrides before constructing join and watcher closures", async () => {
    const event = createMockEvent({ id: asTestEventId("override-event") });
    const getEventsResult = vi.fn().mockResolvedValue(okCalendarResult([event]));
    const finalOpen = vi.fn().mockResolvedValue({ ok: true as const, value: undefined });
    const cancelPendingBrowserOpen = vi.fn();
    const forcePoll = vi.fn().mockResolvedValue(null);
    const settings = createMockSettings({ openBeforeMinutes: 9 });

    const graph = createTestAppGraph({
      calendar: { getEventsResult },
      settings: { get: vi.fn(() => settings) },
      opener: { open: finalOpen },
      scheduler: {
        forcePoll,
        getLastKnownEvents: vi.fn(() => null),
        cancelPendingBrowserOpen,
      },
    });

    expect(graph.settings.get()).toBe(settings);
    await graph.join.byId(event.id);
    graph.watcher.start();

    expect.soft(getEventsResult).toHaveBeenCalledOnce();
    expect.soft(finalOpen).toHaveBeenCalledOnce();
    expect.soft(cancelPendingBrowserOpen).toHaveBeenCalledWith(event.id);
    expect(forcePoll).toHaveBeenCalledWith({ reason: "watch" });
  });
});

describe("graph.calendar.disconnect", () => {
  const MINUTE = 60_000;
  let provider: {
    id: "google-calendar";
    getEvents: ReturnType<typeof vi.fn<CalendarProvider["getEvents"]>>;
    getPermissionStatus: CalendarProvider["getPermissionStatus"];
    requestPermission: CalendarProvider["requestPermission"];
    disconnect: ReturnType<typeof vi.fn<() => Promise<void>>>;
  };
  let graph: AppGraph;
  let open: ReturnType<typeof vi.fn<AppGraph["opener"]["open"]>>;
  let preventSleep: ReturnType<typeof vi.fn<() => void>>;
  let allowSleep: ReturnType<typeof vi.fn<() => void>>;
  let trayTitle: ReturnType<typeof vi.fn<(title: string | null) => void>>;
  let send: ReturnType<typeof vi.fn>;
  let listed: MeetingEvent[][];
  const onList = (events: MeetingEvent[]): void => void listed.push(events);
  const pushed = (): CalendarPublication[] => send.mock.calls.map(([, sent]) => sent);
  const signedOut: CalendarResult = {
    kind: "err",
    error: "Google account is not connected",
    code: "permission-denied",
  };

  function meetingIn(delayMs: number, id = "watched"): MeetingEvent {
    const startMs = Date.now() + delayMs;
    return createMockEvent({
      id: asTestEventId(id),
      title: id,
      startDate: asTestIsoUtc(new Date(startMs).toISOString()),
      endDate: asTestIsoUtc(new Date(startMs + 30 * MINUTE).toISOString()),
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 2, 12, 0));
    vi.mocked(showAlert).mockReset();
    provider = {
      id: "google-calendar",
      getEvents: vi.fn<CalendarProvider["getEvents"]>(),
      getPermissionStatus: async () => "granted",
      requestPermission: async () => "granted",
      disconnect: vi.fn(async () => {
        provider.getEvents.mockResolvedValue(signedOut);
      }),
    };
    vi.mocked(getActiveCalendarProvider).mockResolvedValue(provider);
    open = vi.fn<AppGraph["opener"]["open"]>().mockResolvedValue({ ok: true, value: undefined });
    const settings = createMockSettings({ openBeforeMinutes: 1, alertLeadSeconds: 30 });
    graph = createTestAppGraph({ settings: { get: () => settings }, opener: { open } });
    preventSleep = vi.fn<() => void>();
    allowSleep = vi.fn<() => void>();
    graph.scheduler.initPowerCallbacks({
      getPollInterval: () => 2 * MINUTE,
      preventSleep,
      allowSleep,
    });
    trayTitle = vi.fn<(title: string | null) => void>();
    graph.scheduler.setTrayTitleCallback((title) => trayTitle(title));
    send = vi.fn();
    graph.scheduler.setWindow(
      {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send },
      }.As<BrowserWindow>(),
    );
    listed = [];
    mainBus.on("meeting-list-updated", onList);
  });

  afterEach(() => {
    graph.scheduler.stop();
    mainBus.off("meeting-list-updated", onList);
    _resetDisplayHorizonForTest();
    vi.useRealTimers();
  });

  it("stops every pending open, alert and title and releases the sleep blocker", async () => {
    provider.getEvents.mockResolvedValue(
      okCalendarResult([
        meetingIn(-5 * MINUTE, "running"),
        meetingIn(2 * MINUTE, "next"),
        meetingIn(50 * MINUTE, "later"),
      ]),
    );
    await graph.scheduler.forcePoll({ reason: "user" });
    expect(preventSleep).toHaveBeenCalledOnce();
    expect(trayTitle).toHaveBeenLastCalledWith("running");

    await graph.calendar.disconnect();

    expect(allowSleep).toHaveBeenCalledOnce();
    expect(trayTitle).toHaveBeenLastCalledWith(null);
    trayTitle.mockClear();
    // One timer is left: the next poll.
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(open).not.toHaveBeenCalled();
    expect(showAlert).not.toHaveBeenCalled();
    expect(trayTitle.mock.calls.filter(([title]) => title !== null)).toEqual([]);
    expect(preventSleep).toHaveBeenCalledOnce();
    expect(allowSleep).toHaveBeenCalledOnce();
  });

  it("leaves nothing for the tray, Join Next or a display tick to show", async () => {
    const event = meetingIn(10 * MINUTE);
    provider.getEvents.mockResolvedValue(okCalendarResult([event]));
    await graph.scheduler.forcePoll({ reason: "user" });
    expect(listed.at(-1)).toEqual([event]);
    expect(_hasDisplayHorizonTimerForTest()).toBe(true);

    await graph.calendar.disconnect();

    expect(graph.scheduler.getLastKnownEvents()).toBeNull();
    expect(listed.at(-1)).toEqual([]);
    expect(_hasDisplayHorizonTimerForTest()).toBe(false);
    const lists = listed.length;
    graph.scheduler.republishUiForDisplayTick();
    expect(listed.length).toBe(lists);
    expect(pushed().at(-1)?.result.kind).toBe("err");
    expect(await graph.join.byId(event.id)).toEqual({ ok: false, error: signedOut.error });
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    ["the plain message", async () => {}, "Calendar disconnected"],
    [
      "what went wrong",
      () => Promise.reject(new Error("Sign-in file is locked")),
      "Sign-in file is locked",
    ],
  ])("replaces the list in an open popover at once with %s", async (_label, cleanUp, error) => {
    provider.getEvents.mockResolvedValue(okCalendarResult([meetingIn(10 * MINUTE)]));
    await graph.scheduler.forcePoll({ reason: "user" });
    const [shown] = pushed();
    provider.disconnect.mockImplementationOnce(cleanUp);

    await Promise.allSettled([graph.calendar.disconnect()]);

    const last = pushed().at(-1);
    expect(last?.result).toEqual({ kind: "err", error, code: "permission-denied" });
    // The popover ignores anything that is not newer than what it shows.
    expect(last?.publicationGeneration).toBeGreaterThan(shown?.publicationGeneration ?? Infinity);
    provider.getEvents.mockResolvedValue(okCalendarResult([meetingIn(10 * MINUTE)]));
    const next = await graph.scheduler.forcePoll({ reason: "user" });
    expect(next?.publicationGeneration).toBeGreaterThan(last?.publicationGeneration ?? Infinity);
  });

  it("revokes an alert that is still waiting to be shown", async () => {
    provider.getEvents.mockResolvedValue(okCalendarResult([meetingIn(2 * MINUTE)]));
    await graph.scheduler.forcePoll({ reason: "user" });
    await vi.advanceTimersByTimeAsync(30_000);
    const canShow = vi.mocked(showAlert).mock.calls[0]?.[3];
    expect(canShow?.()).toBe(true);

    await graph.calendar.disconnect();

    expect(canShow?.()).toBe(false);
  });

  it("ignores a refresh that finishes after the disconnect", async () => {
    const late = Promise.withResolvers<CalendarResult>();
    provider.getEvents.mockReturnValueOnce(late.promise);
    const poll = graph.scheduler.forcePoll({ reason: "user" });
    await vi.waitFor(() => expect(provider.getEvents).toHaveBeenCalledOnce());

    await graph.calendar.disconnect();
    late.resolve(okCalendarResult([meetingIn(10 * MINUTE)]));
    await poll;
    await vi.advanceTimersByTimeAsync(0);

    expect(graph.scheduler.getLastKnownEvents()).toBeNull();
    expect(listed.flat()).toEqual([]);
    expect(graph.calendar.getUiState()).toMatchObject({ phase: "disconnected", events: null });
    expect(_hasDisplayHorizonTimerForTest()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each([
    ["finishes", () => {}],
    [
      "fails",
      () => {
        throw new Error("Credential storage is locked");
      },
    ],
  ])("drops events polled while the account cleanup runs, then %s", async (_label, settle) => {
    const event = meetingIn(2 * MINUTE);
    provider.getEvents.mockResolvedValue(okCalendarResult([event]));
    await graph.scheduler.forcePoll({ reason: "user" });
    const cleanup = Promise.withResolvers<void>();
    provider.disconnect.mockReturnValueOnce(cleanup.promise.then(settle));

    const disconnected = graph.calendar.disconnect().then(
      () => "finishes",
      () => "fails",
    );
    expect(graph.scheduler.getLastKnownEvents()).toBeNull();
    expect(listed.at(-1)).toEqual([]);
    await graph.scheduler.forcePoll({ reason: "user" });
    expect(listed.at(-1)).toEqual([event]);
    cleanup.resolve();

    expect(await disconnected).toBe(_label);
    expect(graph.scheduler.getLastKnownEvents()).toBeNull();
    expect(listed.at(-1)).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each<[string, () => CalendarResult]>([
    ["a runtime error", () => ({ kind: "err", error: "Timed out", code: "runtime" })],
    ["an expired session", () => signedOut],
    ["an offline result", () => calendarOfflineOk([meetingIn(10 * MINUTE)], 1, 1)],
  ])("is the only thing that purges: %s keeps the list joinable", async (_label, degraded) => {
    const event = meetingIn(10 * MINUTE);
    provider.getEvents.mockResolvedValue(okCalendarResult([event]));
    await graph.scheduler.forcePoll({ reason: "user" });

    provider.getEvents.mockResolvedValue(degraded());
    await graph.scheduler.forcePoll({ reason: "user" });
    expect((await graph.join.byId(event.id)).ok).toBe(true);
    expect(open).toHaveBeenCalledOnce();

    await graph.calendar.disconnect();
    expect((await graph.join.byId(event.id)).ok).toBe(false);
    expect(open).toHaveBeenCalledOnce();
  });

  it("drops the retries that a wake left behind", async () => {
    provider.getEvents.mockResolvedValue(calendarOfflineOk([meetingIn(10 * MINUTE)], 1, 1));
    await graph.scheduler.forcePoll({ reason: "wake" });
    const cleanup = Promise.withResolvers<void>();
    provider.disconnect.mockReturnValueOnce(cleanup.promise);
    provider.getEvents.mockClear();

    const disconnected = graph.calendar.disconnect();
    // The cleanup may wait for the network that is not there yet.
    await vi.advanceTimersByTimeAsync(2 * MINUTE - 1);
    expect(provider.getEvents).not.toHaveBeenCalled();

    cleanup.resolve();
    await disconnected;
  });
  it("keeps polling and arms normally once an account is connected again", async () => {
    const event = meetingIn(20 * MINUTE);
    const connected = okCalendarResult([event]);
    provider.getEvents.mockResolvedValue(connected);
    await graph.scheduler.forcePoll({ reason: "user" });
    const pushes = () => send.mock.calls.filter(([, sent]) => sent?.result?.kind === "ok").length;
    expect(pushes()).toBe(1);
    await graph.calendar.disconnect();

    provider.getEvents.mockResolvedValue(connected);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);

    expect(listed.at(-1)).toEqual([event]);
    expect(pushes()).toBe(2);
    expect(trayTitle).toHaveBeenLastCalledWith(event.title);
    await vi.advanceTimersByTimeAsync(17 * MINUTE);
    expect(open).toHaveBeenCalledOnce();
    expect(showAlert).toHaveBeenCalledOnce();
  });
});
