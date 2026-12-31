import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  calendarLiveOk,
  isCalendarOk,
  type CalendarResult,
} from "../../../src/domain/entities/calendar-result.js";
import type { MeetingEvent } from "../../../src/domain/entities/meeting-event.js";
import { pickJoinTarget } from "../../../src/domain/services/pick-join-target.js";
import { createJoinMeeting } from "../../../src/main/application/use-cases/join-meeting.js";
import { schedulerTestContext } from "../../helpers/scheduler-runtime.js";
import { asTestEventId, createMockSettings } from "../../helpers/test-utils.js";
import { response } from "../google-sync-fixtures.js";

const { netFetch, showAlert } = vi.hoisted(() => ({
  netFetch: vi.fn<(url: string) => Promise<Response>>(),
  showAlert: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { quit: vi.fn() },
  clipboard: { writeText: vi.fn() },
  net: { fetch: netFetch },
  Notification: vi.fn(),
  shell: { openExternal: vi.fn() },
}));
vi.mock("../../../src/main/windows/alert-window.js", () => ({ showAlert }));
vi.mock("../../../src/main/calendar/auth/google-oauth.js", () => ({
  ensureFreshGoogleAccessToken: vi.fn().mockResolvedValue({ accessToken: "access" }),
}));
vi.mock("../../../src/main/calendar/auth/google-token-store.js", () => ({}));
vi.mock("../../../src/main/calendar/auth/google-sync-tokens.js", () => ({
  loadGoogleSyncTokens: vi.fn().mockResolvedValue({}),
  updateGoogleSyncToken: vi.fn().mockResolvedValue(true),
}));
vi.mock("../../../src/main/calendar/offline-cache.js", () => ({
  loadOfflineCache: vi.fn().mockResolvedValue(null),
  saveOfflineCache: vi.fn().mockResolvedValue(undefined),
}));

const { parseEvents } = await import("../../../src/main/swift/event-parser.js");
const { createGoogleCalendarProvider } =
  await import("../../../src/main/calendar/providers/google-calendar.js");
const { createSchedulerFacade } = await import("../../../src/main/scheduler/facade.js");
const { buildMeetingMenuTemplate } = await import("../../../src/main/menu/meeting-menu.js");

const MINUTE_MS = 60_000;
const LINK = "https://meet.google.com/abc-defg-hij";

/** Local wall-clock time on 27 July 2026 plus `day` days, so every timezone sees the same case. */
function local(day: number, hours = 0, minutes = 0, seconds = 0): Date {
  return new Date(2026, 6, 27 + day, hours, minutes, seconds);
}

/** One line of helper output. */
function helperLine(id: string, start: Date, end: Date, allDay = false): string {
  return JSON.stringify([
    id,
    id,
    start.toISOString(),
    end.toISOString(),
    LINK,
    "Work",
    String(allDay),
    "",
    "",
  ]);
}

function calendarDate(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the two-day window of the Swift helper and of Google", () => {
  it("keeps the same events for the same start, end and time", async () => {
    vi.setSystemTime(local(0, 0, 5));
    const timed: readonly (readonly [string, Date, Date])[] = [
      ["over before midnight", local(-1, 22), local(-1, 23)],
      ["over at midnight", local(-1, 23), local(0)],
      ["across midnight", local(-1, 23, 30), local(0, 0, 30)],
      ["over since midnight", local(-1, 23, 30), local(0, 0, 1)],
      ["longer than the window", local(-3), local(5)],
      ["from midnight", local(0), local(0, 1)],
      ["an instant at midnight", local(0), local(0)],
      ["across the end of tomorrow", local(1, 23, 30), local(2, 0, 30)],
      ["from the end of tomorrow", local(2), local(2, 1)],
    ];
    // First day, and the day after the last one: Google's `end.date` is exclusive.
    const allDay: readonly (readonly [string, Date, Date])[] = [
      ["all-day until yesterday", local(-3), local(0)],
      ["all-day until today", local(-3), local(1)],
      ["all-day beyond tomorrow", local(-1), local(5)],
      ["all-day tomorrow", local(1), local(2)],
      ["all-day after tomorrow", local(2), local(3)],
    ];
    const items = [
      ...timed.map(([id, start, end]) => ({
        id,
        summary: id,
        start: { dateTime: start.toISOString() },
        end: { dateTime: end.toISOString() },
      })),
      ...allDay.map(([id, start, end]) => ({
        id,
        summary: id,
        start: { date: calendarDate(start) },
        end: { date: calendarDate(end) },
      })),
    ];
    netFetch.mockImplementation(async (url) =>
      url.includes("calendarList")
        ? response({ items: [{ id: "primary", primary: true }] })
        : response({ items, nextSyncToken: "next" }),
    );
    const google = await createGoogleCalendarProvider().getEvents(new AbortController().signal);

    const swift = parseEvents(
      [
        ...timed.map(([id, start, end]) => helperLine(id, start, end)),
        // EventKit ends an all-day event one second before the midnight that follows it.
        ...allDay.map(([id, start, end]) =>
          helperLine(id, start, new Date(end.getTime() - 1_000), true),
        ),
      ].join("\n"),
    );

    const kept = swift.events.map((event) => event.title).sort();
    expect(kept).toEqual(
      isCalendarOk(google) ? google.events.map((event) => event.title).sort() : google,
    );
    expect(kept).toEqual([
      "across midnight",
      "across the end of tomorrow",
      "all-day beyond tomorrow",
      "all-day tomorrow",
      "all-day until today",
      "from midnight",
      "longer than the window",
      "over since midnight",
    ]);
  });
});

describe("a meeting in progress at midnight", () => {
  it("keeps the title and Join Next, and is not opened or announced again", async () => {
    vi.setSystemTime(local(-1, 23, 20));
    const output = [
      helperLine("release-call", local(-1, 23, 30), local(0, 0, 30)),
      helperLine("trip", local(-1), local(1, 23, 59, 59), true),
    ].join("\n");
    const settings = createMockSettings({
      openBeforeMinutes: 1,
      windowAlert: true,
      nativeNotifications: false,
    });
    const { dependencies, runtime, refresh, open } = schedulerTestContext(settings);
    let generation = 0;
    refresh.mockImplementation(async () => {
      generation += 1;
      return {
        publicationGeneration: generation,
        result: calendarLiveOk([...parseEvents(output).events], "complete", Date.now()),
      };
    });
    const facade = createSchedulerFacade(dependencies, runtime);
    const setTitle = vi.fn();
    facade.setTrayTitleCallback(setTitle);
    facade.start();

    await vi.advanceTimersByTimeAsync(35 * MINUTE_MS);
    expect(open).toHaveBeenCalledOnce();
    expect(showAlert).toHaveBeenCalledOnce();
    expect(setTitle).toHaveBeenLastCalledWith("release-call", 35, true);

    // Two polls later it is 00:05.
    await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);

    expect(setTitle).toHaveBeenLastCalledWith("release-call", 25, true);
    expect(open).toHaveBeenCalledOnce();
    expect(showAlert).toHaveBeenCalledOnce();
    // The all-day event has a link as well, yet nothing is armed for it.
    expect([...runtime.state.scheduledEventData.keys()]).toEqual(["release-call"]);
    expect(runtime.state.timers.size).toBe(0);

    const known: CalendarResult | null = facade.getLastKnownEvents();
    const events: MeetingEvent[] = known !== null && isCalendarOk(known) ? [...known.events] : [];
    expect(events.map((event) => event.id)).toEqual(["trip", "release-call"]);
    expect(pickJoinTarget(events, Date.now())?.id).toBe("release-call");

    const onJoinMeeting = vi.fn();
    const menu = buildMeetingMenuTemplate(events, true, {
      onAbout: vi.fn(),
      onOpenSettings: vi.fn(),
      onJoinMeeting,
      onForcePoll: vi.fn(),
      onCheckForUpdates: vi.fn(),
    });
    expect(menu.some((item) => item.label?.includes("trip"))).toBe(false);
    expect(menu.find((item) => item.label === "Join Next Meeting")?.enabled).toBe(true);

    const join = createJoinMeeting({
      getLastKnownEvents: facade.getLastKnownEvents,
      fetchCalendarEvents: vi.fn(),
      opener: { open },
      cancelPendingBrowserOpen: facade.cancelPendingBrowserOpen,
    });
    expect(await join.execute(asTestEventId("release-call"))).toEqual({
      ok: true,
      value: undefined,
    });
    expect(open).toHaveBeenLastCalledWith(LINK);

    facade.stop();
  });
});
