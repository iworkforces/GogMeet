import { afterEach, describe, expect, it, vi } from "vitest";

import type { CalendarPublication } from "../../src/domain/entities/calendar-publication.js";
import { calendarLiveOk, calendarOfflineOk } from "../../src/domain/entities/calendar-result.js";
import type { CalendarResult } from "../../src/domain/entities/calendar-result.js";
import { DEFAULT_SETTINGS } from "../../src/domain/entities/settings.js";
import type { AppSettings } from "../../src/domain/entities/settings.js";
import type { Api } from "../../src/preload/index.js";
import { IPC_CHANNELS } from "../../src/shared/ipc-channels.js";
import type { BrowserWindow, IpcRendererEvent, WebContents } from "electron";
import {
  asTestEventId,
  asTestIsoUtc,
  createMockEvent,
  okCalendarResult,
} from "../helpers/test-utils.js";

const loopback = await vi.hoisted(async () => {
  const { runInNewContext } = await import("node:vm");
  type InvokeHandler = (event: object, ...args: readonly unknown[]) => unknown;
  type RendererListener = (event: object, payload: unknown) => void;

  const handlers = new Map<string, InvokeHandler>();
  const listeners = new Map<string, Set<RendererListener>>();
  const senderFrame = { url: "https://invalid.example/" };
  const sender = { isDestroyed: vi.fn(() => false) };
  const senderWindow = { webContents: sender, isDestroyed: vi.fn(() => false) };
  const settings = { current: null as object | null };
  const provider = { getEvents: vi.fn(), getPermissionStatus: async () => "granted" };

  const removeListener = vi.fn((channel: string, listener: RendererListener) => {
    listeners.get(channel)?.delete(listener);
  });

  const ipcRenderer = {
    invoke: vi.fn(async (channel: string, ...args: readonly unknown[]) => {
      if (channel === "settings:get") return settings.current;
      if (channel === "app:get-version") return "2.0.0";
      const handler = handlers.get(channel);
      if (handler === undefined) {
        throw new Error(`No loopback handler registered for ${channel}`);
      }
      return handler({ senderFrame, sender }, ...args);
    }),
    on: vi.fn((channel: string, listener: RendererListener) => {
      const channelListeners = listeners.get(channel) ?? new Set<RendererListener>();
      channelListeners.add(listener);
      listeners.set(channel, channelListeners);
    }),
    removeListener,
    send: vi.fn(),
  };

  return {
    handlers,
    listeners,
    senderFrame,
    settings,
    provider,
    removeListener,
    electron: {
      BrowserWindow: {
        fromWebContents: vi.fn((candidate: object) => (candidate === sender ? senderWindow : null)),
      },
      app: {
        getAppPath: vi.fn(() => "/app"),
        getPath: vi.fn(() => "/tmp/gogmeet-vertical"),
        getLoginItemSettings: vi.fn(() => ({ openAtLogin: false })),
        setLoginItemSettings: vi.fn(),
        isPackaged: false,
      },
      contextBridge: {
        exposeInMainWorld: vi.fn((key: string, value: object) => {
          Object.defineProperty(window, key, { configurable: true, value });
        }),
        executeInMainWorld: (script: {
          readonly func: (...args: readonly unknown[]) => unknown;
          readonly args?: readonly unknown[];
        }) => {
          const world = { args: script.args ?? [], window, document };
          runInNewContext(`(${script.func.toString()})(...args)`, world);
          Object.defineProperty(window, "api", {
            configurable: true,
            value: Reflect.get(world, "api"),
          });
        },
      },
      ipcMain: {
        handle: vi.fn((channel: string, handler: InvokeHandler) => {
          handlers.set(channel, handler);
        }),
      },
      ipcRenderer,
      Notification: vi.fn(),
      safeStorage: {
        isAsyncEncryptionAvailable: vi.fn(async () => false),
        encryptStringAsync: vi.fn(),
        decryptStringAsync: vi.fn(),
      },
      shell: { openExternal: vi.fn(async (_url: string) => undefined) },
    },
  };
});

vi.mock("electron", () => loopback.electron);
// Only graphs that keep the real calendar facade reach the provider.
vi.mock("../../src/main/calendar/factory.js", () => ({
  getActiveCalendarProvider: async () => loopback.provider,
  resetCalendarProvider: vi.fn(),
}));

type TrackedDocumentListener = {
  readonly type: string;
  readonly listener: EventListenerOrEventListenerObject;
  readonly options: boolean | AddEventListenerOptions | undefined;
};

const trackedDocumentListeners: TrackedDocumentListener[] = [];
let removeTrackedDocumentListeners: (() => void) | null = null;
let originalApiDescriptor: PropertyDescriptor | undefined;

function restoreApi(): void {
  if (originalApiDescriptor === undefined) {
    Reflect.deleteProperty(window, "api");
    return;
  }
  Object.defineProperty(window, "api", originalApiDescriptor);
}

function safetyCleanup(): void {
  window.dispatchEvent(new Event("unload"));
  removeTrackedDocumentListeners?.();
  removeTrackedDocumentListeners = null;
  trackedDocumentListeners.length = 0;
  loopback.handlers.clear();
  loopback.listeners.clear();
  loopback.settings.current = null;
  loopback.provider.getEvents.mockReset();
  loopback.senderFrame.url = "https://invalid.example/";
  loopback.electron.shell.openExternal.mockClear();
  document.body.replaceChildren();
  restoreApi();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetModules();
}

afterEach(() => {
  safetyCleanup();
});

describe("calendar publication vertical path", () => {
  it.each(["lower-success", "lower-error", "transport", "equal-success", "equal-error"] as const)(
    "preserves pushed provenance, ticks and manual ID Join after an obsolete %s real IPC request",
    async (completion) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-21T12:00:00.000Z"));
      vi.resetModules();
      originalApiDescriptor = Object.getOwnPropertyDescriptor(window, "api");
      loopback.settings.current = DEFAULT_SETTINGS;
      document.body.innerHTML = '<div id="app"></div>';

      const rendererInitialized = Promise.withResolvers<void>();
      const nativeAddEventListener = document.addEventListener.bind(document);
      const nativeRemoveEventListener = document.removeEventListener.bind(document);
      vi.spyOn(document, "addEventListener").mockImplementation(
        (
          type: string,
          listener: EventListenerOrEventListenerObject,
          options?: boolean | AddEventListenerOptions,
        ) => {
          trackedDocumentListeners.push({ type, listener, options });
          nativeAddEventListener(type, listener, options);
          if (type === "visibilitychange") rendererInitialized.resolve();
        },
      );
      removeTrackedDocumentListeners = () => {
        for (const { type, listener, options } of trackedDocumentListeners.toReversed()) {
          nativeRemoveEventListener(type, listener, options);
        }
        trackedDocumentListeners.length = 0;
      };

      const generationOneEvent = createMockEvent({
        title: "Deferred generation one",
        startDate: asTestIsoUtc("2026-09-21T12:10:00.000Z"),
        endDate: asTestIsoUtc("2026-09-21T12:40:00.000Z"),
      });
      const generationTwoEvent = createMockEvent({
        title: "Pushed generation two",
        startDate: asTestIsoUtc("2026-09-21T12:10:00.000Z"),
        endDate: asTestIsoUtc("2026-09-21T12:50:00.000Z"),
      });
      const generationOne: CalendarPublication = {
        publicationGeneration: 1,
        result: okCalendarResult([generationOneEvent]),
      };
      const generationTwo: CalendarPublication = {
        publicationGeneration: 2,
        result: completion.startsWith("equal")
          ? calendarLiveOk([generationTwoEvent], "partial", Date.now() - 5 * 60_000)
          : calendarOfflineOk([generationTwoEvent], Date.now() - 5 * 60_000, Date.now()),
      };
      const deferredGenerationOne = Promise.withResolvers<CalendarPublication>();
      const graphCallStarted = Promise.withResolvers<void>();
      const getEvents = vi
        .fn(() => Promise.resolve(generationTwo))
        .mockImplementationOnce(() => {
          graphCallStarted.resolve();
          return deferredGenerationOne.promise;
        });
      const getPermissionStatus = vi.fn(async () => "granted" as const);

      try {
        const [
          { registerCalendarHandlers },
          { typedSend },
          { testAppGraph },
          { registerAppHandlers },
          { createJoinMeeting },
          { createShellMeetingOpener },
        ] = await Promise.all([
          import("../../src/main/ipc-handlers/calendar.js"),
          import("../../src/main/ipc-handlers/shared.js"),
          import("../helpers/app-graph.js"),
          import("../../src/main/ipc-handlers/app.js"),
          import("../../src/main/application/use-cases/join-meeting.js"),
          import("../../src/main/infrastructure/electron/shell-meeting-opener.js"),
        ]);
        await import("../../src/preload/index.js");
        const api = window.As<Window & { readonly api: Api }>().api;

        const cancelPendingBrowserOpen = vi.fn();
        const join = createJoinMeeting({
          getLastKnownEvents: () => generationTwo.result,
          fetchCalendarEvents: vi.fn(async () => generationTwo.result),
          opener: createShellMeetingOpener(),
          cancelPendingBrowserOpen,
        });
        const graph = testAppGraph({
          calendar: {
            getEvents,
            getPermissionStatus,
          },
          join: { byId: join.execute },
        });
        registerCalendarHandlers(graph);
        registerAppHandlers(graph);

        const unauthorized = await api.calendar.getEvents();
        expect(unauthorized).toEqual({
          publicationGeneration: 0,
          result: { kind: "err", error: "unauthorized", code: "unknown" },
        });
        expect(getEvents).not.toHaveBeenCalled();

        const unsubscribe = api.calendar.onResultUpdated(() => undefined);
        const temporaryListeners = loopback.listeners.get(IPC_CHANNELS.CALENDAR_RESULT_UPDATED);
        const registeredListener = temporaryListeners?.values().next().value;
        if (registeredListener === undefined) {
          throw new Error("Preload did not register the calendar result listener");
        }
        unsubscribe();
        expect(loopback.removeListener).toHaveBeenCalledWith(
          IPC_CHANNELS.CALENDAR_RESULT_UPDATED,
          registeredListener,
        );
        expect(temporaryListeners?.has(registeredListener)).toBe(false);

        loopback.senderFrame.url = "http://localhost:5173/";
        await import("../../src/renderer/index.js");
        const domContentLoaded = trackedDocumentListeners.find(
          ({ type }) => type === "DOMContentLoaded",
        )?.listener;
        if (domContentLoaded === undefined) {
          throw new Error("Renderer did not register DOMContentLoaded");
        }
        const loadedEvent = new Event("DOMContentLoaded");
        if (typeof domContentLoaded === "function") {
          domContentLoaded.call(document, loadedEvent);
        } else {
          domContentLoaded.handleEvent(loadedEvent);
        }
        await graphCallStarted.promise;
        expect(loopback.electron.ipcRenderer.invoke).toHaveBeenCalledWith(
          IPC_CHANNELS.CALENDAR_PERMISSION_STATUS,
        );
        expect(getPermissionStatus).toHaveBeenCalledOnce();

        const fakeWebContents = {
          isDestroyed: () => false,
          send: (channel: string, payload: unknown) => {
            const snapshot = [...(loopback.listeners.get(channel) ?? [])];
            for (const listener of snapshot) {
              listener({}.As<IpcRendererEvent>(), payload);
            }
          },
        }.As<WebContents>();
        typedSend(fakeWebContents, IPC_CHANNELS.CALENDAR_RESULT_UPDATED, generationTwo);

        expect(document.body.textContent).toContain("Pushed generation two");
        expect(document.body.textContent).not.toContain("Deferred generation one");

        if (completion === "transport")
          deferredGenerationOne.reject(new Error("Obsolete transport failure"));
        else
          deferredGenerationOne.resolve({
            publicationGeneration: completion.startsWith("equal") ? 2 : 1,
            result: completion.endsWith("error")
              ? { kind: "err", error: "Obsolete calendar failure", code: "runtime" }
              : generationOne.result,
          });
        await rendererInitialized.promise;
        expect(document.body.textContent).toContain("Pushed generation two");
        expect(document.body.textContent).not.toContain("Deferred generation one");
        expect(document.body.textContent).not.toContain("Obsolete");
        expect(document.querySelector(".footer-refresh-label")?.textContent).toBe(
          "Updated 5 min ago",
        );
        expect(document.querySelector(".state-desc")?.textContent).toMatch(/paused/i);
        expect(document.querySelector(".badge-auto")).toBeNull();

        const joinButton = document.querySelector<HTMLButtonElement>(
          "[data-action='join-meeting']",
        );
        if (joinButton === null) throw new Error("Degraded retained meeting lost manual Join");
        joinButton.click();
        await vi.advanceTimersByTimeAsync(0);
        expect(loopback.electron.ipcRenderer.invoke).toHaveBeenCalledWith(
          IPC_CHANNELS.APP_JOIN_MEETING,
          { id: generationTwoEvent.id },
        );
        expect(loopback.electron.shell.openExternal).toHaveBeenCalledOnce();
        expect(loopback.electron.shell.openExternal.mock.calls[0]?.[0]).toMatch(
          /^https:\/\/meet\.google\.com\//,
        );
        expect(cancelPendingBrowserOpen).toHaveBeenCalledWith(generationTwoEvent.id);

        const getCalls = getEvents.mock.calls.length;
        vi.setSystemTime(new Date("2026-09-21T12:01:00.000Z"));
        typedSend(fakeWebContents, IPC_CHANNELS.CALENDAR_RESULT_UPDATED, generationTwo);
        expect(document.querySelector(".meeting-time")?.textContent).toBe("In 9 min");
        expect(document.querySelector(".footer-refresh-label")?.textContent).toBe(
          "Updated 6 min ago",
        );
        expect(getEvents).toHaveBeenCalledTimes(getCalls);

        typedSend(fakeWebContents, IPC_CHANNELS.CALENDAR_RESULT_UPDATED, {
          publicationGeneration: 3,
          result: calendarOfflineOk([], new Date("2026-09-21T11:55:00.000Z").getTime(), Date.now()),
        });
        expect(document.querySelector(".state-desc")?.textContent).toMatch(/offline/i);
        expect(document.querySelector(".state-desc")?.textContent).toMatch(/paused/i);
        expect(document.querySelector(".footer-refresh-label")?.textContent).toBe(
          "Updated 6 min ago",
        );
        expect(await api.calendar.getEvents()).toEqual(generationTwo);

        removeTrackedDocumentListeners();
        removeTrackedDocumentListeners = null;
        loopback.handlers.clear();
        loopback.listeners.clear();
        loopback.removeListener.mockClear();
        loopback.electron.ipcMain.handle.mockClear();
        loopback.electron.ipcRenderer.invoke.mockClear();
        loopback.electron.ipcRenderer.on.mockClear();
        loopback.electron.ipcRenderer.send.mockClear();
        document.body.replaceChildren();
        restoreApi();

        expect(loopback.handlers.size).toBe(0);
        expect([...loopback.listeners.values()].reduce((count, set) => count + set.size, 0)).toBe(
          0,
        );
        expect(trackedDocumentListeners).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(document.body.innerHTML).toBe("");
      } finally {
        safetyCleanup();
      }
    },
  );
});

describe("settings change vertical path", () => {
  const NOW = new Date(2026, 8, 21, 12);

  /** The real graph, scheduler and popover around a provider that only counts its calls. */
  async function openPopover() {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.resetModules();
    originalApiDescriptor = Object.getOwnPropertyDescriptor(window, "api");
    loopback.settings.current = DEFAULT_SETTINGS;
    loopback.senderFrame.url = "http://localhost:5173/";
    document.body.innerHTML = '<div id="app"></div>';
    const nativeAddEventListener = document.addEventListener.bind(document);
    const nativeRemoveEventListener = document.removeEventListener.bind(document);
    vi.spyOn(document, "addEventListener").mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) => {
        trackedDocumentListeners.push({ type, listener, options });
        nativeAddEventListener(type, listener, options);
      },
    );
    removeTrackedDocumentListeners = () => {
      for (const { type, listener, options } of trackedDocumentListeners) {
        nativeRemoveEventListener(type, listener, options);
      }
    };
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "debug").mockImplementation(() => undefined);

    const today = createMockEvent({
      id: asTestEventId("today"),
      title: "Today",
      startDate: asTestIsoUtc(new Date(2026, 8, 21, 15).toISOString()),
      endDate: asTestIsoUtc(new Date(2026, 8, 21, 16).toISOString()),
    });
    const tomorrow = createMockEvent({
      id: asTestEventId("tomorrow"),
      title: "Next-day sync",
      startDate: asTestIsoUtc(new Date(2026, 8, 22, 9).toISOString()),
      endDate: asTestIsoUtc(new Date(2026, 8, 22, 10).toISOString()),
    });
    loopback.provider.getEvents.mockImplementation(async () =>
      calendarLiveOk([today, tomorrow], "complete", Date.now()),
    );

    const [{ registerCalendarHandlers }, { registerSettingsHandlers }, { testAppGraph }] =
      await Promise.all([
        import("../../src/main/ipc-handlers/calendar.js"),
        import("../../src/main/ipc-handlers/settings.js"),
        import("../helpers/app-graph.js"),
      ]);
    let settings: AppSettings = DEFAULT_SETTINGS;
    const graph = testAppGraph({
      settings: {
        get: () => settings,
        update: async (partial) => (settings = { ...settings, ...partial }),
      },
    });
    const popover = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (channel: string, payload: unknown) => {
          for (const listener of loopback.listeners.get(channel) ?? []) listener({}, payload);
        },
      },
    }.As<BrowserWindow>();
    registerCalendarHandlers(graph);
    registerSettingsHandlers(popover, graph);
    await import("../../src/preload/index.js");
    await import("../../src/renderer/index.js");
    document.dispatchEvent(new Event("DOMContentLoaded"));
    graph.scheduler.setWindow(popover);
    graph.scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(shownTitles()).toEqual(["Today", "Next-day sync"]);
    loopback.provider.getEvents.mockClear();
    return { api: window.As<Window & { readonly api: Api }>().api, graph };
  }

  function shownTitles(): (string | null)[] {
    return [...document.querySelectorAll(".meeting-title")].map((title) => title.textContent);
  }

  it.each([
    ["a timing key that restarts the scheduler", { quietHoursStart: "21:00" }, 1],
    ["the tomorrow toggle that forces a poll", { showTomorrowMeetings: false }, 1],
    ["launch at login", { launchAtLogin: true }, 0],
  ])("costs %s exactly the provider calls main asks for", async (_label, change, calls) => {
    // Given the running app with a loaded list.
    const { api, graph } = await openPopover();
    try {
      // When one setting is stored and everything it starts has finished.
      await api.settings.set(change);
      await vi.advanceTimersByTimeAsync(0);
      // Then the popover added no fetch of its own.
      expect(loopback.provider.getEvents).toHaveBeenCalledTimes(calls);
      expect(shownTitles()).toContain("Today");
    } finally {
      graph.scheduler.stop();
    }
  });

  it("hides tomorrow before main's poll returns and then shows that poll", async () => {
    // Given a provider that is slow to answer.
    const { api, graph } = await openPopover();
    try {
      const slow = Promise.withResolvers<CalendarResult>();
      loopback.provider.getEvents.mockReturnValueOnce(slow.promise);
      // When the toggle is stored, the cached list is filtered without waiting.
      await api.settings.set({ showTomorrowMeetings: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(loopback.provider.getEvents).toHaveBeenCalledOnce();
      expect(shownTitles()).toEqual(["Today"]);
      // Then main's own poll replaces the list when it arrives.
      const added = createMockEvent({
        title: "Added",
        startDate: asTestIsoUtc(new Date(2026, 8, 21, 17).toISOString()),
        endDate: asTestIsoUtc(new Date(2026, 8, 21, 18).toISOString()),
      });
      slow.resolve(calendarLiveOk([added], "complete", Date.now()));
      await vi.advanceTimersByTimeAsync(0);
      expect(shownTitles()).toEqual(["Added"]);
    } finally {
      graph.scheduler.stop();
    }
  });

  it("carries the refresh button's reason to the provider and nothing else's", async () => {
    // Given the running app.
    const { graph } = await openPopover();
    const reasons = () => loopback.provider.getEvents.mock.calls.map(([, reason]) => reason);
    try {
      // When the user presses refresh and later shows the popover again.
      document.querySelector<HTMLButtonElement>("[data-action='refresh']")?.click();
      await vi.advanceTimersByTimeAsync(0);
      vi.setSystemTime(NOW.getTime() + 60_000);
      Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      // Then only the button counts as a user refresh.
      expect(reasons()).toEqual(["user", "background"]);
    } finally {
      graph.scheduler.stop();
    }
  });
});
