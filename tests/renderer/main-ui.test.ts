import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Api } from "../../src/preload/index.js";
import type { CalendarPermission } from "../../src/domain/entities/calendar-result.js";
import type { CalendarResult } from "../../src/domain/entities/calendar-result.js";
import { calendarLiveOk, calendarOfflineOk } from "../../src/domain/entities/calendar-result.js";
import type { CalendarPublication } from "../../src/domain/entities/calendar-publication.js";
import type { MeetingEvent } from "../../src/domain/entities/meeting-event.js";
import { CALENDAR_LIMITED_COPY } from "../../src/domain/entities/calendar-ui-state.js";
import { truncateMiddle } from "../../src/domain/services/truncate-middle.js";
import {
  asTestIsoUtc,
  createMockEvent,
  createMockSettings,
  isoFromNow,
} from "../helpers/test-utils.js";

const documentListeners: {
  readonly type: string;
  readonly listener: EventListenerOrEventListenerObject;
  readonly options: boolean | AddEventListenerOptions | undefined;
}[] = [];
let originalApiDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  originalApiDescriptor = Object.getOwnPropertyDescriptor(window, "api");
  const add = document.addEventListener.bind(document);
  vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
    documentListeners.push({ type, listener, options });
    add(type, listener, options);
  });
});

afterEach(() => {
  for (const { type, listener, options } of documentListeners.splice(0)) {
    document.removeEventListener(type, listener, options);
  }
  vi.clearAllTimers();
  vi.useRealTimers();
  document.body.replaceChildren();
  if (originalApiDescriptor === undefined) Reflect.deleteProperty(window, "api");
  else Object.defineProperty(window, "api", originalApiDescriptor);
  vi.restoreAllMocks();
});

/** Visible popover title (middle-truncated) for textContent assertions. */
function displayedTitle(title: string): string {
  return truncateMiddle(title);
}

/**
 * Tests for renderer/index.ts — the main popover UI
 *
 * Its functions are module-private, so every test boots the real entry with `startRenderer`.
 */

const RENDERER_TEST_NOW = new Date(2026, 5, 15, 12, 0, 0).getTime();

async function startRenderer(
  events: MeetingEvent[],
  settings = createMockSettings(),
  preflight?: {
    readonly permission?: Promise<CalendarPermission>;
    readonly settings?: Promise<ReturnType<typeof createMockSettings>>;
  },
) {
  let nextGen = 1;
  const getEvents = vi.fn<Api["calendar"]["getEvents"]>().mockImplementation(async () => ({
    publicationGeneration: nextGen++,
    result: {
      kind: "ok" as const,
      source: "live" as const,
      completeness: "complete" as const,
      observedAt: Date.now(),
      events,
    },
  }));
  const callbacks: {
    resultUpdated:
      ((publication: { publicationGeneration: number; result: CalendarResult }) => void) | null;
    settingsChanged: ((settings: ReturnType<typeof createMockSettings>) => void) | null;
  } = { resultUpdated: null, settingsChanged: null };

  const settingsGet = vi.fn(() => preflight?.settings ?? Promise.resolve(settings));
  const settingsSet = vi.fn((partial: Parameters<Api["settings"]["set"]>[0]) =>
    Promise.resolve({ ...settings, ...partial }),
  );
  const joinMeeting = vi.fn(() => Promise.resolve({ ok: true as const, value: undefined }));
  const setHeight = vi.fn<Api["window"]["setHeight"]>();
  const requestPermission = vi.fn<() => Promise<CalendarPermission>>().mockResolvedValue("granted");
  const getPermissionStatus = vi.fn<() => Promise<CalendarPermission>>(
    () => preflight?.permission ?? Promise.resolve("granted"),
  );

  const api: Api = {
    calendar: {
      getEvents,
      requestPermission,
      getPermissionStatus,
      disconnect: vi.fn().mockResolvedValue(undefined),
      getUiState: vi.fn().mockResolvedValue({
        permission: "granted",
        phase: "ready",
        lastError: null,
        accountEmail: null,
        events: null,
        offline: false,
        oauthConfigured: false,
      }),
      onResultUpdated: vi.fn((callback) => {
        callbacks.resultUpdated = callback;
        return () => {};
      }),
    },
    window: { setHeight },
    app: {
      openExternal: vi.fn(() => Promise.resolve({ ok: true as const, value: undefined })),
      joinMeeting,
      getVersion: vi.fn(() => Promise.resolve("1.0.0")),
    },
    settings: {
      get: settingsGet,
      set: settingsSet,
      onChanged: vi.fn((callback: (settings: ReturnType<typeof createMockSettings>) => void) => {
        callbacks.settingsChanged = callback;
        return () => {};
      }),
    },
    alert: {
      onShowAlert: vi.fn(() => () => {}),
      notifyDismissed: vi.fn(),
    },
  };

  Object.defineProperty(window, "api", { configurable: true, value: api });
  const addEventListener = vi.spyOn(document, "addEventListener");

  vi.resetModules();
  await import("../../src/renderer/index.js");

  const domContentLoadedListener = addEventListener.mock.calls.find(
    ([type]) => type === "DOMContentLoaded",
  )?.[1];
  if (typeof domContentLoadedListener !== "function") {
    throw new Error("Renderer entrypoint did not register a DOMContentLoaded listener");
  }
  const initialized = Promise.resolve(domContentLoadedListener(new Event("DOMContentLoaded")));

  if (preflight === undefined) {
    await initialized;
    expect(getEvents).toHaveBeenCalledOnce();
  }
  if (callbacks.resultUpdated === null || callbacks.settingsChanged === null) {
    throw new Error("Renderer entrypoint did not register update callbacks");
  }

  const resultUpdatedCallback = callbacks.resultUpdated;
  const settingsChangedCallback = callbacks.settingsChanged;
  return {
    getEvents,
    resultUpdatedCallback,
    settingsChangedCallback,
    settingsGet,
    settingsSet,
    joinMeeting,
    setHeight,
    requestPermission,
    getPermissionStatus,
    initialized,
  };
}

function clickRefresh(): void {
  const button = document.querySelector<HTMLButtonElement>("[data-action='refresh']");
  if (button === null) throw new Error("Renderer did not render the refresh control");
  button.click();
}

function footerLabel(): string | null | undefined {
  return document.querySelector(".footer-refresh-label")?.textContent;
}

describe("renderer publication provenance and request ordering", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(RENDERER_TEST_NOW);
    document.body.innerHTML = '<div id="app"></div>';
  });

  it.each(["denied", "failure"] as const)(
    "ignores an obsolete initial permission %s after accepting a publication",
    async (completion) => {
      // Given: permission preflight remains pending on this renderer instance.
      const permission = Promise.withResolvers<CalendarPermission>();
      const renderer = await startRenderer([], createMockSettings(), {
        permission: permission.promise,
      });
      renderer.resultUpdatedCallback({
        publicationGeneration: 2,
        result: calendarLiveOk(
          [createMockEvent({ title: "Preflight accepted" })],
          "complete",
          RENDERER_TEST_NOW - 4 * 60_000,
        ),
      });

      // When: obsolete permission preflight finishes after accepted calendar data.
      if (completion === "denied") permission.resolve("denied");
      else permission.reject(new Error("Obsolete permission check"));
      await renderer.initialized;

      // Then: neither a denied screen nor a transport error overwrites the success.
      expect(document.querySelector(".meeting-title")?.textContent).toBe("Preflight accepted");
      expect(footerLabel()).toBe("Updated 4 min ago");
      expect(renderer.getEvents).not.toHaveBeenCalled();
    },
  );

  it("keeps accepted data and pushed settings when an obsolete initial settings fetch completes", async () => {
    // Given: initial settings are pending while a publication and a local toggle are accepted.
    const settings = Promise.withResolvers<ReturnType<typeof createMockSettings>>();
    const renderer = await startRenderer([], createMockSettings(), { settings: settings.promise });
    renderer.resultUpdatedCallback({
      publicationGeneration: 2,
      result: calendarLiveOk(
        [createMockEvent({ title: "Current settings meeting" })],
        "complete",
        RENDERER_TEST_NOW,
      ),
    });
    renderer.settingsChangedCallback(createMockSettings({ showCompletedTodayMeetings: true }));

    // When: old preflight settings finally resolve.
    settings.resolve(createMockSettings({ autoOpenEnabled: false }));
    await renderer.initialized;

    // Then: the current accepted row/settings are not overwritten or refetched.
    expect(document.querySelector(".meeting-title")?.textContent).toBe("Current settings meeting");
    expect(document.querySelector(".badge-auto")).not.toBeNull();
    expect(renderer.getEvents).not.toHaveBeenCalled();
  });

  it("filters the accepted rows at once after a tomorrow toggle and then takes only a current push", async () => {
    // Given: an accepted complete publication includes today and tomorrow.
    const today = createMockEvent({ title: "Today retained" });
    const tomorrow = createMockEvent({
      title: "Tomorrow retained",
      startDate: isoFromNow(24 * 60),
    });
    const renderer = await startRenderer([today, tomorrow]);
    renderer.resultUpdatedCallback({
      publicationGeneration: 5,
      result: calendarLiveOk([today, tomorrow], "complete", RENDERER_TEST_NOW),
    });

    // When / Then: each toggle filters the accepted rows synchronously, without a fetch.
    renderer.settingsChangedCallback(createMockSettings({ showTomorrowMeetings: false }));
    expect(document.body.textContent).toContain("Today retained");
    expect(document.body.textContent).not.toContain("Tomorrow retained");
    renderer.settingsChangedCallback(createMockSettings({ showTomorrowMeetings: true }));
    expect(document.body.textContent).toContain("Tomorrow retained");
    await vi.advanceTimersByTimeAsync(0);
    expect(renderer.getEvents).toHaveBeenCalledOnce();

    // Then: main's own poll replaces the list only with a current generation.
    renderer.resultUpdatedCallback({
      publicationGeneration: 4,
      result: calendarLiveOk([createMockEvent({ title: "Stale push" })], "complete", 0),
    });
    expect(document.body.textContent).toContain("Today retained");
    expect(document.body.textContent).not.toContain("Stale push");
    renderer.resultUpdatedCallback({
      publicationGeneration: 6,
      result: calendarLiveOk(
        [createMockEvent({ title: "Current push" })],
        "complete",
        RENDERER_TEST_NOW,
      ),
    });
    expect(document.body.textContent).toContain("Current push");
    expect(document.body.textContent).not.toContain("Today retained");
  });

  it.each(["denied", "not-determined"] as const)(
    "asks for access again on a settings change after it was %s",
    async (permission) => {
      // Given: the popover shows the missing-access screen.
      const event = createMockEvent({ title: "After access" });
      const renderer = await startRenderer([event], createMockSettings(), {
        permission: Promise.resolve(permission),
      });
      await renderer.initialized;
      expect(document.querySelector("[data-action='grant-access']")).not.toBeNull();
      expect(renderer.getEvents).not.toHaveBeenCalled();

      // When: access was granted in another window before a setting changes.
      renderer.getPermissionStatus.mockResolvedValue("granted");
      renderer.settingsChangedCallback(createMockSettings({ launchAtLogin: true }));
      await vi.advanceTimersByTimeAsync(0);

      // Then: the listener loaded the list instead of repeating the old answer.
      expect(document.querySelector(".meeting-title")?.textContent).toBe("After access");
      expect(renderer.getEvents).toHaveBeenCalledOnce();
    },
  );

  it("loads the list when access is granted after a settings change", async () => {
    // Given: the access prompt is open.
    const event = createMockEvent({ title: "After the prompt" });
    const renderer = await startRenderer([event], createMockSettings(), {
      permission: Promise.resolve("not-determined"),
    });
    await renderer.initialized;
    const prompt = Promise.withResolvers<CalendarPermission>();
    renderer.requestPermission.mockReturnValueOnce(prompt.promise);
    document.querySelector<HTMLButtonElement>("[data-action='grant-access']")?.click();

    // When: a setting changes while the prompt is still open, and access is then granted.
    renderer.settingsChangedCallback(createMockSettings({ launchAtLogin: true }));
    await vi.advanceTimersByTimeAsync(0);
    renderer.getPermissionStatus.mockResolvedValue("granted");
    prompt.resolve("granted");
    await vi.advanceTimersByTimeAsync(0);

    // Then: the popover does not stay on the missing-access screen.
    expect(document.querySelector(".meeting-title")?.textContent).toBe("After the prompt");
  });

  it("loads with the new settings when they change before the first publication", async () => {
    // Given: the first load is still waiting for main.
    const permission = Promise.withResolvers<CalendarPermission>();
    const tomorrow = createMockEvent({ title: "Tomorrow", startDate: isoFromNow(24 * 60) });
    const renderer = await startRenderer(
      [createMockEvent({ title: "Today" }), tomorrow],
      createMockSettings(),
      { permission: permission.promise },
    );

    // When: a setting changes and main then answers.
    renderer.settingsChangedCallback(createMockSettings({ showTomorrowMeetings: false }));
    permission.resolve("granted");
    await renderer.initialized;
    await vi.advanceTimersByTimeAsync(0);

    // Then: only the newest load fetched, and it used the pushed settings.
    expect(renderer.getEvents).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("Today");
    expect(document.body.textContent).not.toContain("Tomorrow");
  });

  it("asks for access again when main has only published that access is missing", async () => {
    // Given: a denied popover that main's own poll has turned into an error.
    const renderer = await startRenderer([createMockEvent()], createMockSettings(), {
      permission: Promise.resolve("denied"),
    });
    await renderer.initialized;
    renderer.resultUpdatedCallback({
      publicationGeneration: 1,
      result: { kind: "err", error: "Calendar access denied", code: "permission-denied" },
    });
    expect(document.querySelector("[data-action='grant-access']")).toBeNull();

    // When / Then: a setting change brings back the screen that can ask for access.
    renderer.settingsChangedCallback(createMockSettings({ launchAtLogin: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector("[data-action='grant-access']")).not.toBeNull();
    expect(renderer.getEvents).not.toHaveBeenCalled();
  });

  it("loads again on a settings change when the first fetch was rejected", async () => {
    // Given: main answered the first load without a publication.
    const permission = Promise.withResolvers<CalendarPermission>();
    const renderer = await startRenderer(
      [createMockEvent({ title: "Second try" })],
      createMockSettings(),
      { permission: permission.promise },
    );
    renderer.getEvents.mockResolvedValueOnce({
      publicationGeneration: 0,
      result: { kind: "err", error: "Calendar refresh cancelled", code: "unknown" },
    });
    permission.resolve("granted");
    await renderer.initialized;
    expect(document.body.textContent).toContain("Calendar refresh cancelled");

    // When / Then: the next setting change does not leave that error standing.
    renderer.settingsChangedCallback(createMockSettings({ launchAtLogin: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".meeting-title")?.textContent).toBe("Second try");
    expect(renderer.getEvents).toHaveBeenCalledTimes(2);
  });

  it("keeps an error publication on a settings change and leaves recovery to main", async () => {
    // Given: main has published a failed poll.
    const renderer = await startRenderer([createMockEvent()]);
    renderer.resultUpdatedCallback({
      publicationGeneration: 2,
      result: { kind: "err", error: "Calendar is offline", code: "runtime" },
    });

    // When / Then: an unrelated setting neither hides the error nor fetches.
    renderer.settingsChangedCallback(createMockSettings({ launchAtLogin: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(document.body.textContent).toContain("Calendar is offline");
    expect(renderer.getEvents).toHaveBeenCalledOnce();
  });

  it("marks only a deliberate refresh as a user request", async () => {
    // Given: the first load has finished.
    const renderer = await startRenderer([createMockEvent()]);
    expect(renderer.getEvents).toHaveBeenLastCalledWith("background");

    // When / Then: the refresh button asks as the user, a later show does not.
    clickRefresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(renderer.getEvents).toHaveBeenLastCalledWith("user");
    vi.setSystemTime(RENDERER_TEST_NOW + 60_000);
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(renderer.getEvents).toHaveBeenCalledTimes(3);
    expect(renderer.getEvents).toHaveBeenLastCalledWith("background");
  });

  it("uses the accepted snapshot when an equal-generation tick crosses local midnight", async () => {
    // Given: tomorrow-only data is retained but hidden by today's filter.
    const tomorrow = createMockEvent({
      title: "New day meeting",
      startDate: isoFromNow(24 * 60),
      endDate: isoFromNow(24 * 60 + 30),
    });
    const settings = createMockSettings({ showTomorrowMeetings: false });
    const renderer = await startRenderer([tomorrow], settings);
    expect(document.querySelector(".meeting-title")).toBeNull();
    const nextDay = new Date(RENDERER_TEST_NOW);
    nextDay.setDate(nextDay.getDate() + 1);
    nextDay.setHours(0, 0, 0, 0);
    vi.setSystemTime(nextDay);

    // When: an equal-generation display push carries no new observation.
    renderer.resultUpdatedCallback({
      publicationGeneration: 1,
      result: calendarLiveOk([], "partial", nextDay.getTime()),
    });

    // Then: the canonical rows become today's rows, not the tick's payload.
    expect(document.querySelector(".meeting-title")?.textContent).toBe("New day meeting");
    expect(document.querySelector(".badge-auto")).not.toBeNull();
    expect(footerLabel()).toBe("Updated 720 min ago");
    expect(renderer.getEvents).toHaveBeenCalledOnce();
  });

  it.each(["complete", "partial", "offline"] as const)(
    "retains %s provenance when rows are unchanged",
    async (kind) => {
      // Given: the entrypoint already displays these exact rows.
      const events = [createMockEvent({ title: "Retained meeting" })];
      const renderer = await startRenderer(events);
      await renderer.initialized;
      const observedAt = RENDERER_TEST_NOW - 4 * 60_000;

      // When: only publication provenance changes.
      renderer.resultUpdatedCallback({
        publicationGeneration: 2,
        result:
          kind === "offline"
            ? calendarOfflineOk(events, observedAt, RENDERER_TEST_NOW - 60_000)
            : calendarLiveOk(events, kind, observedAt),
      });

      // Then: observation age and automation reflect the accepted provenance, not arrival.
      expect(footerLabel()).toBe("Updated 4 min ago");
      expect(document.querySelector(".meeting-title")?.textContent).toBe("Retained meeting");
      expect(document.querySelector(".badge-auto") !== null).toBe(kind === "complete");
      if (kind !== "complete") {
        expect(document.querySelector(".state-desc")?.textContent).toMatch(/paused/i);
        const join = document.querySelector<HTMLButtonElement>("[data-action='join-meeting']");
        if (join === null) throw new Error("Retained meeting lost manual Join");
        join.click();
        expect(renderer.joinMeeting).toHaveBeenCalledWith(events[0]?.id);
      }
    },
  );

  it.each(["partial", "offline"] as const)(
    "explains empty %s data and paused automation",
    async (kind) => {
      // Given: an already empty successful list.
      const renderer = await startRenderer([]);
      await renderer.initialized;

      // When: the empty list becomes degraded.
      renderer.resultUpdatedCallback({
        publicationGeneration: 2,
        result:
          kind === "offline"
            ? calendarOfflineOk([], RENDERER_TEST_NOW - 7 * 60_000, RENDERER_TEST_NOW)
            : calendarLiveOk([], "partial", RENDERER_TEST_NOW - 7 * 60_000),
      });

      // Then: even without rows, status is honest and the observation remains old.
      expect(document.querySelector(".state-desc")?.textContent).toMatch(
        kind === "offline" ? /offline/i : /incomplete/i,
      );
      expect(document.querySelector(".state-desc")?.textContent).toMatch(/paused/i);
      expect(footerLabel()).toBe("Updated 7 min ago");
      expect(document.querySelector(".badge-auto")).toBeNull();
    },
  );

  it.each(["publication", "transport"] as const)(
    "does not freshen the observation after a %s error",
    async (kind) => {
      // Given: an accepted observation that has aged.
      const renderer = await startRenderer([createMockEvent()]);
      await renderer.initialized;
      vi.setSystemTime(RENDERER_TEST_NOW + 3 * 60_000);

      // When: the current refresh fails.
      if (kind === "publication") {
        renderer.resultUpdatedCallback({
          publicationGeneration: 2,
          result: { kind: "err", error: "Current refresh failed", code: "runtime" },
        });
      } else {
        renderer.getEvents.mockRejectedValueOnce(new Error("Current refresh failed"));
        clickRefresh();
        await vi.advanceTimersByTimeAsync(0);
      }

      // Then: failure is visible but does not become a fresh observation.
      expect(document.body.textContent).toContain("Current refresh failed");
      expect(footerLabel()).toBe("Updated 3 min ago");
    },
  );

  it.each(["lower-success", "lower-error", "transport", "equal-success", "equal-error"] as const)(
    "keeps the accepted pushed state after an obsolete %s GET completion",
    async (completion) => {
      // Given: a GET remains pending on this same renderer instance.
      const renderer = await startRenderer([createMockEvent({ title: "Before request" })]);
      await renderer.initialized;
      const pending = Promise.withResolvers<CalendarPublication>();
      renderer.getEvents.mockImplementationOnce(() => pending.promise);
      clickRefresh();
      await vi.advanceTimersByTimeAsync(0);
      const retained = createMockEvent({ title: "New accepted meeting" });
      renderer.resultUpdatedCallback({
        publicationGeneration: 2,
        result: calendarLiveOk([retained], "complete", RENDERER_TEST_NOW - 3 * 60_000),
      });

      // When: the obsolete request settles after that newer success.
      if (completion === "transport") pending.reject(new Error("Obsolete transport error"));
      else
        pending.resolve({
          publicationGeneration: completion.startsWith("equal") ? 2 : 1,
          result: completion.endsWith("error")
            ? { kind: "err", error: "Obsolete calendar error", code: "runtime" }
            : calendarLiveOk([retained], "partial", RENDERER_TEST_NOW + 2 * 60_000),
        });
      await vi.advanceTimersByTimeAsync(0);

      // Then: no older captured list/error/provenance replaces accepted state.
      expect(document.querySelector(".meeting-title")?.textContent).toBe("New accepted meeting");
      expect(document.body.textContent).not.toContain("Before request");
      expect(document.body.textContent).not.toContain("Obsolete");
      expect(document.querySelector(".badge-auto")).not.toBeNull();
      expect(footerLabel()).toBe("Updated 3 min ago");
      expect(renderer.getEvents).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["success", "failure"] as const)(
    "ignores an earlier request's equal-generation %s after a newer GET succeeds",
    async (completion) => {
      // Given: two GETs overlap without resetting this renderer instance.
      const renderer = await startRenderer([createMockEvent({ title: "Initial meeting" })]);
      await renderer.initialized;
      const earlier = Promise.withResolvers<CalendarPublication>();
      const later = Promise.withResolvers<CalendarPublication>();
      renderer.getEvents
        .mockImplementationOnce(() => earlier.promise)
        .mockImplementationOnce(() => later.promise);
      clickRefresh();
      await vi.advanceTimersByTimeAsync(0);
      clickRefresh();
      await vi.advanceTimersByTimeAsync(0);
      later.resolve({
        publicationGeneration: 2,
        result: calendarLiveOk(
          [createMockEvent({ title: "Later accepted GET" })],
          "complete",
          RENDERER_TEST_NOW,
        ),
      });
      await vi.advanceTimersByTimeAsync(0);

      // When: the earlier request finally completes.
      if (completion === "failure") earlier.reject(new Error("Earlier failed GET"));
      else
        earlier.resolve({
          publicationGeneration: 2,
          result: calendarLiveOk(
            [createMockEvent({ title: "Earlier stale GET" })],
            "complete",
            RENDERER_TEST_NOW,
          ),
        });
      await vi.advanceTimersByTimeAsync(0);

      // Then: the newer request's accepted success remains visible.
      expect(document.querySelector(".meeting-title")?.textContent).toBe("Later accepted GET");
      expect(document.body.textContent).not.toContain("Earlier");
    },
  );

  it("ages clock labels on equal-generation display ticks without fetching or freshening", async () => {
    // Given: accepted complete data has a near-future meeting.
    const events = [createMockEvent({ title: "Display tick meeting" })];
    const renderer = await startRenderer(events);
    await renderer.initialized;
    expect(document.querySelector(".meeting-time")?.textContent).toBe("In 5 min");

    // When: time moves and main sends the same accepted generation.
    vi.setSystemTime(RENDERER_TEST_NOW + 60_000);
    renderer.resultUpdatedCallback({
      publicationGeneration: 1,
      result: calendarLiveOk(events, "complete", RENDERER_TEST_NOW),
    });

    // Then: rows/eligibility stay intact while only presentation advances.
    expect(document.querySelector(".meeting-time")?.textContent).toBe("In 4 min");
    expect(document.querySelector(".badge-auto")).not.toBeNull();
    expect(footerLabel()).toBe("Updated 1 min ago");
    expect(renderer.getEvents).toHaveBeenCalledOnce();
    expect(renderer.settingsGet).toHaveBeenCalledOnce();
    expect(renderer.joinMeeting).not.toHaveBeenCalled();
  });

  it("moves retained rows into history on an equal-generation display tick without polling", async () => {
    // Given: local end timers have not run, but the accepted data includes both rows.
    const ending = createMockEvent({
      title: "Tick-ended meeting",
      startDate: isoFromNow(-10),
      endDate: isoFromNow(2),
    });
    const future = createMockEvent({
      id: "future",
      title: "Still upcoming",
      startDate: isoFromNow(10),
    });
    const renderer = await startRenderer(
      [ending, future],
      createMockSettings({ showCompletedTodayMeetings: true }),
    );
    await renderer.initialized;

    // When: a same-generation display push arrives after the first row ends.
    vi.setSystemTime(RENDERER_TEST_NOW + 3 * 60_000);
    renderer.resultUpdatedCallback({
      publicationGeneration: 1,
      result: calendarLiveOk([ending, future], "complete", RENDERER_TEST_NOW),
    });

    // Then: history and the surviving row are locally re-filtered; observation is unchanged.
    expect(document.querySelector(".meeting-item--completed .meeting-title")?.textContent).toBe(
      "Tick-ended meeting",
    );
    expect(document.body.textContent).toContain("Still upcoming");
    expect(footerLabel()).toBe("Updated 3 min ago");
    expect(renderer.getEvents).toHaveBeenCalledOnce();
    expect(renderer.settingsGet).toHaveBeenCalledOnce();
    expect(renderer.joinMeeting).not.toHaveBeenCalled();
  });
});

describe("renderer unchanged calendar updates", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(RENDERER_TEST_NOW);
    document.body.innerHTML = '<div id="app"></div>';
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps the meetings and their age after an unchanged settings push", async () => {
    // Given: the real entrypoint has rendered a successful meeting list.
    const events = [createMockEvent({ title: "Unchanged direct meeting" })];
    const renderer = await startRenderer(events);
    vi.advanceTimersByTime(60_000);

    // When: main echoes settings that change nothing.
    renderer.settingsChangedCallback(createMockSettings());
    await vi.advanceTimersByTimeAsync(0);

    // Then: neither a loading screen nor a fresher observation is claimed.
    expect(document.body.textContent).toContain(displayedTitle("Unchanged direct meeting"));
    expect(footerLabel()).toBe("Updated 1 min ago");
    expect(renderer.getEvents).toHaveBeenCalledOnce();
  });

  it("renders the refreshed footer after unchanged pushed events", async () => {
    // Given: the real entrypoint has an older, visible meeting list.
    const events = [createMockEvent({ title: "Unchanged pushed meeting" })];
    const renderer = await startRenderer(events);
    const footerLabel = document.querySelector<HTMLElement>(".footer-refresh-label");
    if (footerLabel === null) {
      throw new Error("Renderer did not render the refresh timestamp");
    }
    footerLabel.textContent = "Updated 1 min ago";

    // When: main pushes an identical event list as a publication.
    renderer.resultUpdatedCallback({
      publicationGeneration: 99,
      result: {
        kind: "ok",
        source: "live",
        completeness: "complete",
        observedAt: Date.now(),
        events: [...events],
      },
    });

    // Then: the visible meeting and the refreshed completion timestamp remain observable.
    expect(document.body.textContent).toContain(displayedTitle("Unchanged pushed meeting"));
    expect(document.body.textContent).toContain("Updated just now");
  });

  it("directly fetches via coordinated getEvents when refresh is clicked", async () => {
    // Given: the real entrypoint is in its normal has-events state.
    const events = [createMockEvent({ title: "Manual refresh meeting" })];
    const renderer = await startRenderer(events);
    vi.advanceTimersByTime(60_000);
    const refreshButton = document.querySelector<HTMLButtonElement>("[data-action='refresh']");
    if (refreshButton === null) {
      throw new Error("Renderer did not render the refresh control");
    }

    // When: the user clicks refresh — single path is GET_EVENTS (no forcePoll IPC).
    refreshButton.click();

    // Then: coordinated getEvents runs again and UI shows completion.
    await vi.waitFor(() => expect(renderer.getEvents).toHaveBeenCalledTimes(2));
    expect(document.body.textContent).toContain(displayedTitle("Manual refresh meeting"));
    expect(document.body.textContent).toContain("Updated just now");
  });

  it("renders retained live partial events without tray-only limited diagnostics", async () => {
    const event = createMockEvent({ title: "Partial retained event" });
    const renderer = await startRenderer([]);

    renderer.resultUpdatedCallback({
      publicationGeneration: 2,
      result: {
        kind: "ok",
        source: "live",
        completeness: "partial",
        observedAt: Date.now(),
        events: [event],
        darwinPartialRefreshDiagnostics: {
          total: 1,
          malformedRecord: 1,
          malformedFieldCount: 0,
          invalidIso: 0,
          invalidId: 0,
          duplicateUid: 0,
        },
      },
    });

    expect(document.body.textContent).toContain(displayedTitle("Partial retained event"));
    expect(document.body.textContent).not.toContain(CALENDAR_LIMITED_COPY);
    expect(document.body.textContent).not.toContain("EventKit skipped");
    expect(document.body.textContent).not.toContain("Malformed records:");
    expect(document.body.textContent).not.toContain("malformed_record");
    expect(document.body.textContent).not.toContain("malformed_field_count");
    expect(document.body.textContent).not.toContain("invalid_iso");
    expect(document.body.textContent).not.toContain("invalid_id");
    expect(document.body.textContent).not.toContain("duplicate_uid");
  });
});

describe("renderer completed-history presentation timer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(RENDERER_TEST_NOW);
    document.body.innerHTML = '<div id="app"></div>';
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("moves a meeting into completed history at end without calendar/settings/join IPC", async () => {
    const { asTestIsoUtc, isoFromNow } = await import("../helpers/test-utils.js");
    const event = createMockEvent({
      title: "Ending Soon",
      startDate: asTestIsoUtc(isoFromNow(-10, RENDERER_TEST_NOW)),
      endDate: asTestIsoUtc(isoFromNow(2, RENDERER_TEST_NOW)),
    });
    const settings = createMockSettings({ showCompletedTodayMeetings: true });
    const renderer = await startRenderer([event], settings);

    expect(document.body.textContent).toContain("Ending Soon");
    expect(document.body.textContent).toContain("In progress");
    expect(document.body.textContent).not.toContain("Completed today");

    const getEventsCalls = renderer.getEvents.mock.calls.length;
    const settingsGetCalls = renderer.settingsGet.mock.calls.length;

    // Advance past event end — presentation timer fires local re-render only.
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 50);

    expect(document.body.textContent).toContain("Completed today");
    expect(document.body.textContent).toContain("Ended");
    expect(document.body.textContent).toContain("Ending Soon");
    expect(document.querySelector(".meeting-item--completed")).not.toBeNull();
    expect(document.querySelector('[data-action="join-meeting"]')).toBeNull();

    // No new calendar/settings/join traffic. lastUpdatedAt is preserved (relative
    // footer label ages with wall clock rather than resetting to "just now").
    expect(renderer.getEvents).toHaveBeenCalledTimes(getEventsCalls);
    expect(renderer.settingsGet).toHaveBeenCalledTimes(settingsGetCalls);
    expect(renderer.settingsSet).not.toHaveBeenCalled();
    expect(renderer.joinMeeting).not.toHaveBeenCalled();
    expect(document.querySelector(".footer-refresh-label")?.textContent).toMatch(
      /Updated \d+ min ago/,
    );
    expect(document.querySelector(".footer-refresh-label")?.textContent).not.toBe(
      "Updated just now",
    );
  });

  it("re-arms for successive ends and clears history at local midnight", async () => {
    const { asTestIsoUtc, isoFromNow } = await import("../helpers/test-utils.js");
    const first = createMockEvent({
      title: "First End",
      startDate: asTestIsoUtc(isoFromNow(-30, RENDERER_TEST_NOW)),
      endDate: asTestIsoUtc(isoFromNow(1, RENDERER_TEST_NOW)),
    });
    const second = createMockEvent({
      title: "Second End",
      startDate: asTestIsoUtc(isoFromNow(-20, RENDERER_TEST_NOW)),
      endDate: asTestIsoUtc(isoFromNow(3, RENDERER_TEST_NOW)),
    });
    const settings = createMockSettings({ showCompletedTodayMeetings: true });
    const renderer = await startRenderer([first, second], settings);

    await vi.advanceTimersByTimeAsync(1 * 60_000 + 50);
    expect(document.body.textContent).toContain("First End");
    expect(document.body.textContent).toContain("Completed today");
    expect(document.body.textContent).toContain("Second End");
    expect(document.body.textContent).toContain("In progress");

    await vi.advanceTimersByTimeAsync(2 * 60_000 + 50);
    expect(document.body.textContent).toContain("Second End");
    expect(document.querySelectorAll(".meeting-item--completed").length).toBe(2);

    // Jump to local midnight — history for "today" clears (both ends were before midnight of that day... wait)
    // Both events ended "today" relative to RENDERER_TEST_NOW (June 15 12:00 local).
    // At local midnight of June 16, they are prior-day and must disappear.
    const midnight = new Date(RENDERER_TEST_NOW);
    midnight.setHours(0, 0, 0, 0);
    midnight.setDate(midnight.getDate() + 1);
    const msToMidnight = midnight.getTime() - Date.now();
    await vi.advanceTimersByTimeAsync(msToMidnight + 50);

    expect(document.body.textContent).not.toContain("First End");
    expect(document.body.textContent).not.toContain("Second End");
    expect(document.body.textContent).not.toContain("Completed today");
    // Still no extra calendar fetches from presentation timers
    expect(renderer.getEvents).toHaveBeenCalledOnce();
  });

  it("toggles history on without calendar fetch and clears timer when toggled off", async () => {
    const { asTestIsoUtc, isoFromNow } = await import("../helpers/test-utils.js");
    const past = createMockEvent({
      title: "Done Meeting",
      startDate: asTestIsoUtc(isoFromNow(-60, RENDERER_TEST_NOW)),
      endDate: asTestIsoUtc(isoFromNow(-30, RENDERER_TEST_NOW)),
    });
    const renderer = await startRenderer(
      [past],
      createMockSettings({ showCompletedTodayMeetings: false }),
    );

    expect(document.body.textContent).toContain("All done for today");
    expect(document.body.textContent).not.toContain("Done Meeting");

    // Enable via settings push — local render only
    renderer.settingsChangedCallback(createMockSettings({ showCompletedTodayMeetings: true }));
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Completed today");
      expect(document.body.textContent).toContain("Done Meeting");
    });
    expect(renderer.getEvents).toHaveBeenCalledOnce();

    // Disable — history gone, no extra fetch
    renderer.settingsChangedCallback(createMockSettings({ showCompletedTodayMeetings: false }));
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("All done for today");
      expect(document.body.textContent).not.toContain("Done Meeting");
    });
    expect(renderer.getEvents).toHaveBeenCalledOnce();
  });

  it.each([
    ["launch at login", { launchAtLogin: true }],
    ["quiet hours", { quietHoursEnabled: true, quietHoursStart: "23:00" }],
    ["the tomorrow toggle", { showTomorrowMeetings: false }],
  ])("re-renders from cached events without a fetch when %s changes", async (_label, change) => {
    const renderer = await startRenderer([createMockEvent({ title: "Keep Me" })]);
    // The mark is lost only if the list is really drawn again.
    document.querySelector(".meeting-title")?.setAttribute("data-stale", "");

    renderer.settingsChangedCallback(createMockSettings(change));
    expect(document.querySelector(".meeting-title")?.textContent).toBe("Keep Me");
    expect(document.querySelector("[data-stale]")).toBeNull();

    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".meeting-title")?.textContent).toBe("Keep Me");
    expect(renderer.getEvents).toHaveBeenCalledOnce();
    expect(renderer.settingsGet).toHaveBeenCalledOnce();
  });
});

describe("renderer labels, repeat loads and window behaviour", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(RENDERER_TEST_NOW);
    document.body.innerHTML = '<div id="app"></div>';
  });

  it("labels every meeting by how soon it starts", async () => {
    const startingAt = (day: number, hour: number, minute: number, second = 0): MeetingEvent => {
      const start = new Date(2026, 5, day, hour, minute, second);
      return createMockEvent({
        startDate: asTestIsoUtc(start.toISOString()),
        endDate: asTestIsoUtc(isoFromNow(30, start.getTime())),
      });
    };
    await startRenderer([
      startingAt(15, 12, 0, 29),
      startingAt(15, 12, 0, 30),
      startingAt(15, 12, 15),
      startingAt(15, 12, 16),
      startingAt(16, 9, 5),
    ]);

    const labels = [...document.querySelectorAll(".meeting-time")].map((el) => el.textContent);
    expect(labels).toEqual(["Starting now!", "In 1 min", "In 15 min", "12:16", "09:05"]);
  });

  it.each([
    [59, "Updated just now"],
    [60, "Updated 1 min ago"],
    [119, "Updated 1 min ago"],
    [120, "Updated 2 min ago"],
  ])("describes a list from %i seconds ago as '%s'", async (seconds, label) => {
    const renderer = await startRenderer([]);
    renderer.resultUpdatedCallback({
      publicationGeneration: 2,
      result: calendarLiveOk([], "complete", RENDERER_TEST_NOW - seconds * 1000),
    });
    expect(footerLabel()).toBe(label);
  });

  it("shows markup in a meeting title as plain text", async () => {
    // Short enough not to be truncated, which would break up the tags by itself.
    await startRenderer([createMockEvent({ title: "<b>Plan</b>" })]);
    expect(document.querySelector(".meeting-title")?.textContent).toBe("<b>Plan</b>");
  });

  it("reloads when the label inside the refresh button is clicked", async () => {
    const renderer = await startRenderer([]);
    document.querySelector<HTMLElement>(".footer-refresh-label")?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(renderer.getEvents).toHaveBeenCalledTimes(2);
  });

  it.each(["Enter", " "])("joins the focused meeting with the key '%s'", async (key) => {
    const event = createMockEvent();
    const renderer = await startRenderer([event]);
    document.querySelector<HTMLButtonElement>("[data-action='join-meeting']")?.focus();
    document.dispatchEvent(new KeyboardEvent("keydown", { key }));
    expect(renderer.joinMeeting).toHaveBeenCalledExactlyOnceWith(event.id);
  });

  it("gives up the window focus on Escape", async () => {
    const blur = vi.spyOn(window, "blur").mockImplementation(() => undefined);
    await startRenderer([]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(blur).toHaveBeenCalledOnce();
  });

  it("asks main for the settings and the calendar access once, not on every load", async () => {
    const renderer = await startRenderer([]);
    clickRefresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(renderer.getEvents).toHaveBeenCalledTimes(2);
    expect(renderer.settingsGet).toHaveBeenCalledOnce();
    expect(renderer.getPermissionStatus).toHaveBeenCalledOnce();
  });

  it("loads the list after a grant without asking for the status again", async () => {
    const renderer = await startRenderer(
      [createMockEvent({ title: "After the grant" })],
      createMockSettings(),
      { permission: Promise.resolve("not-determined") },
    );
    await renderer.initialized;
    document.querySelector<HTMLButtonElement>("[data-action='grant-access']")?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".meeting-title")?.textContent).toBe("After the grant");
    expect(renderer.getPermissionStatus).toHaveBeenCalledOnce();
  });

  it("reloads on show at most once every five seconds", async () => {
    const renderer = await startRenderer([]);
    const loadsAfterShowAt = async (ms: number): Promise<number> => {
      vi.setSystemTime(RENDERER_TEST_NOW + ms);
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      return renderer.getEvents.mock.calls.length;
    };
    expect(await loadsAfterShowAt(4_999)).toBe(1);
    expect(await loadsAfterShowAt(5_000)).toBe(2);
    expect(await loadsAfterShowAt(9_999)).toBe(2);
    expect(await loadsAfterShowAt(10_000)).toBe(3);
  });

  it("fits the window to the list within its limits, only when the height changes", async () => {
    const listHeight = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(100);
    const renderer = await startRenderer([]);
    for (const height of [100, 318, 318, 900, 100]) {
      listHeight.mockReturnValue(height);
      renderer.settingsChangedCallback(createMockSettings());
    }
    // The list plus the 32 px footer, from 220 to 480 px.
    expect(renderer.setHeight.mock.calls).toEqual([[220], [350], [480], [220]]);
  });
});
