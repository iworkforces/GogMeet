import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { powerMonitor } from "electron";
import type { CalendarPublication } from "../../src/domain/entities/calendar-publication.js";
import {
  calendarLiveOk,
  calendarOfflineOk,
  type CalendarPermission,
  type CalendarResult,
} from "../../src/domain/entities/calendar-result.js";
import { defaultCalendarUiState } from "../../src/domain/entities/calendar-ui-state.js";
import type { MeetingEvent } from "../../src/domain/entities/meeting-event.js";
import type { Result } from "../../src/domain/entities/result.js";
import type { AppSettings } from "../../src/domain/entities/settings.js";
import type { CalendarProvider } from "../../src/main/calendar/provider.js";
import type { AppGraph } from "../../src/main/composition/app-graph.js";
import type { PowerChangeReason } from "../../src/main/system/power.js";
import { captureLog } from "../helpers/main-log.js";
import {
  _resetPerfTraceForTests,
  getPerfTraceRecords,
} from "../../src/main/utils/performance-trace.js";
import {
  asTestEventId,
  asTestIsoUtc,
  asTestMeetUrl,
  createMockEvent,
  createMockSettings,
} from "../helpers/test-utils.js";

const {
  displayHorizonListeners,
  powerCallbacks,
  mockGraph,
  mockCreateAppGraph,
  mockRegisterIpcHandlers,
  mockSetupTray,
  mockRequestTrayRebuild,
  mockUpdateTrayTitle,
  mockSyncAutoLaunch,
  mockGetAutoLaunchStatus,
  mockPresentUpdateDialog,
  mockCheckNotificationPermission,
  mockRegisterShortcuts,
  mockUnregisterShortcuts,
  mockInitPowerManagement,
  mockCleanupPowerManagement,
  mockGetPollInterval,
  mockPreventSleep,
  mockAllowSleep,
  mockInitAutoUpdater,
  mockOnDisplayHorizonTick,
  mockUnsubscribeDisplayHorizon,
  mockClearDisplayHorizon,
  mockDestroyAlertWindow,
  mockDestroySettingsWindow,
  mockDestroyAboutWindow,
  mockDestroyUpdateWindow,
  mockGetActiveCalendarProvider,
  mockRunSwiftHelper,
} = vi.hoisted(() => {
  const displayHorizonListeners: Array<() => void> = [];
  const powerCallbacks: Array<(reason: PowerChangeReason) => void> = [];
  const mockUnsubscribeDisplayHorizon = vi.fn();
  const mockGraph = {
    calendar: {
      getEvents: vi.fn(),
      getEventsResult: vi.fn(),
      requestPermission: vi.fn(),
      getPermissionStatus: vi.fn(),
      disconnect: vi.fn(),
      getUiState: vi.fn(),
      warmup: vi.fn(),
      invalidatePermissionCache: vi.fn(),
      shouldAutoRequestPermission: vi.fn(),
      reportPollError: vi.fn(),
    },
    settings: {
      load: vi.fn(),
      get: vi.fn(),
      update: vi.fn(),
      save: vi.fn(),
    },
    scheduler: {
      forcePoll: vi.fn(),
      getLastKnownEvents: vi.fn(),
      republishUiForDisplayTick: vi.fn(),
      cancelPendingBrowserOpen: vi.fn(),
      cancelWakeRetry: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      restart: vi.fn(),
      setWindow: vi.fn(),
      setTrayTitleCallback: vi.fn(),
      initPowerCallbacks: vi.fn(),
      whenFirstPollSettled: vi.fn(),
    },
    watcher: {
      start: vi.fn(),
      stop: vi.fn(),
      revive: vi.fn(),
    },
    join: { byId: vi.fn() },
    opener: { open: vi.fn() },
  } satisfies AppGraph;

  return {
    displayHorizonListeners,
    powerCallbacks,
    mockGraph,
    mockCreateAppGraph: vi.fn(() => mockGraph),
    mockRegisterIpcHandlers: vi.fn(),
    mockSetupTray: vi.fn(),
    mockRequestTrayRebuild: vi.fn(),
    mockUpdateTrayTitle: vi.fn(),
    mockSyncAutoLaunch: vi.fn(),
    mockGetAutoLaunchStatus: vi.fn(),
    mockPresentUpdateDialog: vi.fn(),
    mockCheckNotificationPermission: vi.fn(),
    mockRegisterShortcuts: vi.fn(),
    mockUnregisterShortcuts: vi.fn(),
    mockInitPowerManagement: vi.fn((callback: (reason: PowerChangeReason) => void) => {
      powerCallbacks.push(callback);
    }),
    mockCleanupPowerManagement: vi.fn(),
    mockGetPollInterval: vi.fn(() => 120_000),
    mockPreventSleep: vi.fn(),
    mockAllowSleep: vi.fn(),
    mockInitAutoUpdater: vi.fn(),
    mockOnDisplayHorizonTick: vi.fn((listener: () => void) => {
      displayHorizonListeners.push(listener);
      return mockUnsubscribeDisplayHorizon;
    }),
    mockUnsubscribeDisplayHorizon,
    mockClearDisplayHorizon: vi.fn(),
    mockDestroyAlertWindow: vi.fn(),
    mockDestroySettingsWindow: vi.fn(),
    mockDestroyAboutWindow: vi.fn(),
    mockDestroyUpdateWindow: vi.fn(),
    mockGetActiveCalendarProvider: vi.fn<() => Promise<CalendarProvider>>(),
    mockRunSwiftHelper: vi.fn<(signal?: AbortSignal, mode?: string) => Promise<string>>(),
  };
});

vi.mock("../../src/main/composition/app-graph.js", () => ({
  createAppGraph: mockCreateAppGraph,
}));

vi.mock("../../src/main/calendar/factory.js", () => ({
  getActiveCalendarProvider: mockGetActiveCalendarProvider,
  resetCalendarProvider: vi.fn(),
}));

vi.mock("../../src/main/swift/binary-manager.js", () => ({
  clearBuildCooldown: vi.fn(),
  ensureBinary: vi.fn().mockResolvedValue(undefined),
  isSwiftHelperReady: vi.fn().mockResolvedValue(true),
  runSwiftHelper: mockRunSwiftHelper,
}));

vi.mock("../../src/main/swift/calendar-watch-sidecar.js", () => ({
  reviveDeniedWatchSidecar: vi.fn(),
}));

vi.mock("../../src/main/app/ipc.js", () => ({
  registerIpcHandlers: mockRegisterIpcHandlers,
}));

vi.mock("../../src/main/tray.js", () => ({
  setupTray: mockSetupTray,
  requestTrayRebuild: mockRequestTrayRebuild,
  updateTrayTitle: mockUpdateTrayTitle,
}));

vi.mock("../../src/main/system/auto-launch.js", () => ({
  syncAutoLaunch: mockSyncAutoLaunch,
  getAutoLaunchStatus: mockGetAutoLaunchStatus,
}));

vi.mock("../../src/main/system/notification.js", () => ({
  checkNotificationPermission: mockCheckNotificationPermission,
}));

vi.mock("../../src/main/system/shortcuts.js", () => ({
  registerShortcuts: mockRegisterShortcuts,
  unregisterShortcuts: mockUnregisterShortcuts,
}));

vi.mock("../../src/main/system/power.js", () => ({
  initPowerManagement: mockInitPowerManagement,
  initPowerEvents: vi.fn(),
  cleanupPowerManagement: mockCleanupPowerManagement,
  getPollInterval: mockGetPollInterval,
  preventSleep: mockPreventSleep,
  allowSleep: mockAllowSleep,
}));

vi.mock("../../src/main/system/display-horizon.js", () => ({
  onDisplayHorizonTick: mockOnDisplayHorizonTick,
  clearDisplayHorizon: mockClearDisplayHorizon,
  setDisplayHorizonEvents: vi.fn(),
}));

vi.mock("../../src/main/system/auto-updater.js", () => ({
  initAutoUpdater: mockInitAutoUpdater,
  getUpdaterMenuPresentation: () => ({ label: "Check for Updates…", enabled: true }),
  setUpdaterUiStateListener: vi.fn(),
}));

vi.mock("../../src/main/windows/alert-window.js", () => ({
  destroyAlertWindow: mockDestroyAlertWindow,
}));

vi.mock("../../src/main/windows/settings-window.js", () => ({
  destroySettingsWindow: mockDestroySettingsWindow,
}));

vi.mock("../../src/main/windows/about-window.js", () => ({
  destroyAboutWindow: mockDestroyAboutWindow,
}));

vi.mock("../../src/main/windows/update-window.js", () => ({
  destroyUpdateWindow: mockDestroyUpdateWindow,
  presentUpdateDialog: mockPresentUpdateDialog,
}));

import { initializeApp, shutdownApp } from "../../src/main/app/lifecycle.js";

const mockWindow = {}.As<import("electron").BrowserWindow>();

function latestPowerCallback(): (reason: PowerChangeReason) => void {
  const callback = powerCallbacks.at(-1);
  if (!callback) throw new Error("Expected lifecycle to register a power callback");
  return callback;
}

function latestDisplayHorizonListener(): () => void {
  const listener = displayHorizonListeners.at(-1);
  if (!listener) throw new Error("Expected lifecycle to register a display-horizon listener");
  return listener;
}

/** Let everything run that waits for nothing outside the process. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    displayHorizonListeners.length = 0;
    powerCallbacks.length = 0;
    mockGraph.calendar.getPermissionStatus.mockResolvedValue("granted");
    mockGraph.calendar.requestPermission.mockResolvedValue("granted");
    mockGraph.calendar.shouldAutoRequestPermission.mockReturnValue(true);
    mockGraph.calendar.warmup.mockResolvedValue(undefined);
    mockGraph.settings.load.mockResolvedValue({ ok: true, value: createMockSettings() });
    mockGraph.settings.get.mockReturnValue(createMockSettings());
    mockGraph.settings.update.mockResolvedValue(createMockSettings());
    mockGetAutoLaunchStatus.mockReturnValue(false);
    mockPresentUpdateDialog.mockResolvedValue({ response: 0 });
    mockGraph.scheduler.forcePoll.mockResolvedValue(null);
  });

  afterEach(() => {
    shutdownApp();
  });

  describe("initializeApp", () => {
    it("initializes every graph-owned subsystem through the created graph", async () => {
      await initializeApp(mockWindow);

      expect(mockCreateAppGraph).toHaveBeenCalledOnce();
      expect(mockGraph.calendar.warmup).toHaveBeenCalledOnce();
      expect(mockRegisterIpcHandlers).toHaveBeenCalledWith(mockWindow, mockGraph);
      expect(mockGraph.settings.load).toHaveBeenCalledOnce();
      expect(mockGraph.calendar.getPermissionStatus).toHaveBeenCalledOnce();
      expect(mockSetupTray).toHaveBeenCalledWith(mockWindow, mockGraph);
      expect(mockGraph.scheduler.setTrayTitleCallback).toHaveBeenCalledWith(mockUpdateTrayTitle);
      expect(mockGraph.scheduler.setWindow).toHaveBeenCalledWith(mockWindow);
      expect(mockGraph.scheduler.initPowerCallbacks).toHaveBeenCalledWith({
        getPollInterval: mockGetPollInterval,
        preventSleep: mockPreventSleep,
        allowSleep: mockAllowSleep,
      });
      expect(mockGraph.scheduler.start).toHaveBeenCalledOnce();
      expect(mockGraph.watcher.start).toHaveBeenCalledOnce();
      expect(mockRegisterShortcuts).toHaveBeenCalledWith(mockGraph);
      expect(mockSyncAutoLaunch).toHaveBeenCalledWith(false);
      expect(mockInitAutoUpdater).toHaveBeenCalledOnce();
      await settle();
      expect(mockCheckNotificationPermission).toHaveBeenCalledOnce();
    });

    it("asks about notifications after the question about the calendar, not beside it", async () => {
      mockGraph.calendar.getPermissionStatus.mockResolvedValueOnce("not-determined");
      const answer = Promise.withResolvers<CalendarPermission>();
      mockGraph.calendar.requestPermission.mockReturnValueOnce(answer.promise);

      await initializeApp(mockWindow);
      await settle();
      expect(mockGraph.calendar.requestPermission).toHaveBeenCalledOnce();
      expect(mockCheckNotificationPermission).not.toHaveBeenCalled();

      answer.resolve("denied");
      await settle();
      expect(mockCheckNotificationPermission).toHaveBeenCalledOnce();
    });

    it("requests calendar permission when not determined and auto-request is allowed", async () => {
      mockGraph.calendar.getPermissionStatus.mockResolvedValueOnce("not-determined");
      const answer = Promise.withResolvers<CalendarPermission>();
      mockGraph.calendar.requestPermission.mockReturnValueOnce(answer.promise);

      await initializeApp(mockWindow);
      await settle();

      expect(mockGraph.calendar.requestPermission).toHaveBeenCalledOnce();
      expect(mockGraph.scheduler.start).toHaveBeenCalledOnce();
      expect(mockGraph.scheduler.forcePoll).not.toHaveBeenCalled();

      answer.resolve("granted");
      await settle();
      expect(mockGraph.scheduler.forcePoll).toHaveBeenCalledExactlyOnceWith({ reason: "user" });
    });

    it("polls nothing extra when the user refuses", async () => {
      mockGraph.calendar.getPermissionStatus.mockResolvedValueOnce("not-determined");
      mockGraph.calendar.requestPermission.mockResolvedValueOnce("denied");

      await initializeApp(mockWindow);
      await settle();

      expect(mockGraph.calendar.requestPermission).toHaveBeenCalledOnce();
      expect(mockGraph.scheduler.forcePoll).not.toHaveBeenCalled();
    });

    it("shows a usable tray and starts the rest while the permission check never answers", async () => {
      const electron = await import("electron");
      const { setupTray, destroyTray } =
        await vi.importActual<typeof import("../../src/main/tray.js")>("../../src/main/tray.js");
      Object.assign(electron.app, { once: vi.fn() });
      Object.assign(electron.nativeTheme, { removeListener: vi.fn() });
      const setContextMenu = vi.fn();
      vi.mocked(electron.Tray).mockImplementationOnce(function () {
        return {
          setToolTip: vi.fn(),
          setContextMenu,
          on: vi.fn(),
          destroy: vi.fn(),
        }.As<import("electron").Tray>();
      });
      mockSetupTray.mockImplementationOnce(setupTray);
      mockGraph.calendar.getUiState.mockReturnValue(defaultCalendarUiState());
      mockGraph.calendar.getPermissionStatus.mockReturnValueOnce(new Promise(() => undefined));

      await initializeApp(mockWindow);
      await settle();

      expect(setContextMenu).toHaveBeenCalledOnce();
      const template = vi.mocked(electron.Menu.buildFromTemplate).mock.lastCall?.[0] ?? [];
      const usable = template.filter((item) => item.enabled !== false).map((item) => item.label);
      expect(usable).toEqual(expect.arrayContaining(["Settings...", "Quit"]));
      expect(template[0]).toMatchObject({ label: "Checking your calendar…", enabled: false });
      expect(mockGraph.scheduler.start).toHaveBeenCalledOnce();
      expect(mockGraph.watcher.start).toHaveBeenCalledOnce();
      expect(mockRegisterShortcuts).toHaveBeenCalledOnce();
      expect(mockInitAutoUpdater).toHaveBeenCalledOnce();
      destroyTray();
    });

    it("registers IPC, loads the settings and creates the tray, in that order", async () => {
      const load = Promise.withResolvers<Result<AppSettings, string>>();
      mockGraph.settings.load.mockReturnValueOnce(load.promise);

      const starting = initializeApp(mockWindow);
      await settle();
      expect(mockRegisterIpcHandlers).toHaveBeenCalledOnce();
      expect(mockGraph.settings.load).toHaveBeenCalledOnce();
      expect(mockSetupTray).not.toHaveBeenCalled();

      load.resolve({ ok: true, value: createMockSettings() });
      await starting;
      expect(mockSetupTray).toHaveBeenCalledOnce();
    });

    it("reports a permission check that fails and keeps running", async () => {
      const electron = await import("electron");
      const lines = captureLog();
      mockGraph.calendar.getPermissionStatus.mockRejectedValueOnce(new Error("helper gone"));

      await initializeApp(mockWindow);
      await settle();

      expect(lines).toEqual([
        "[error] (main) startup-step-failed part=calendar-permission error=Error message=[redacted]",
      ]);
      expect(electron.dialog.showErrorBox).not.toHaveBeenCalled();
      expect(electron.app.quit).not.toHaveBeenCalled();
    });

    it("starts no poll and asks nothing more when the answer comes after the app has quit", async () => {
      mockGraph.calendar.getPermissionStatus.mockResolvedValueOnce("not-determined");
      const answer = Promise.withResolvers<CalendarPermission>();
      mockGraph.calendar.requestPermission.mockReturnValueOnce(answer.promise);
      await initializeApp(mockWindow);
      await settle();

      shutdownApp();
      answer.resolve("granted");
      await settle();

      expect(mockGraph.scheduler.forcePoll).not.toHaveBeenCalled();
      expect(mockCheckNotificationPermission).not.toHaveBeenCalled();
    });

    it("asks macOS once although the first poll runs at the same time", async () => {
      const { createAppGraph } = await vi.importActual<
        typeof import("../../src/main/composition/app-graph.js")
      >("../../src/main/composition/app-graph.js");
      const { createDarwinEventKitProvider } =
        await import("../../src/main/calendar/providers/darwin-eventkit.js");
      const provider = createDarwinEventKitProvider();
      mockGetActiveCalendarProvider.mockResolvedValue(provider);
      const answer = Promise.withResolvers<string>();
      const runs: string[] = [];
      mockRunSwiftHelper.mockImplementation(async (_signal, mode = "events") => {
        runs.push(mode);
        if (mode === "status") return "not-determined";
        return mode === "request-access" ? answer.promise : "";
      });
      const graph = createAppGraph({
        calendar: { shouldAutoRequestPermission: () => true },
        settings: { ...mockGraph.settings },
        watcher: mockGraph.watcher,
      });
      mockCreateAppGraph.mockReturnValueOnce(graph.As<typeof mockGraph>());

      await initializeApp({ isDestroyed: () => true }.As<import("electron").BrowserWindow>());
      await vi.waitFor(() => expect(graph.calendar.getUiState().phase).toBe("connecting"));
      await vi.waitFor(() => expect(runs).toContain("request-access"));

      answer.resolve("full-access");
      await vi.waitFor(() => expect(graph.scheduler.getLastKnownEvents()?.kind).toBe("ok"));
      expect(runs.filter((mode) => mode === "request-access")).toHaveLength(1);
    });

    it("does not auto-request calendar permission when the graph disallows it", async () => {
      mockGraph.calendar.getPermissionStatus.mockResolvedValueOnce("not-determined");
      mockGraph.calendar.shouldAutoRequestPermission.mockReturnValueOnce(false);

      await initializeApp(mockWindow);
      await settle();

      expect(mockGraph.calendar.requestPermission).not.toHaveBeenCalled();
      expect(mockGraph.scheduler.start).toHaveBeenCalledOnce();
    });

    it.each(["granted", "denied"] as const)(
      "does not request calendar permission when status is %s",
      async (permission) => {
        mockGraph.calendar.getPermissionStatus.mockResolvedValueOnce(permission);

        await initializeApp(mockWindow);
        await settle();

        expect(mockGraph.calendar.requestPermission).not.toHaveBeenCalled();
      },
    );

    it("syncs auto-launch with graph settings", async () => {
      mockGraph.settings.get.mockReturnValueOnce(createMockSettings({ launchAtLogin: true }));

      await initializeApp(mockWindow);

      expect(mockSyncAutoLaunch).toHaveBeenCalledWith(true);
      expect(mockPresentUpdateDialog).not.toHaveBeenCalled();
    });

    describe("when the settings could not be loaded", () => {
      const loadError =
        "Failed to parse settings JSON. The damaged file was kept as backup.json in /data";

      beforeEach(() => {
        mockGraph.settings.load.mockResolvedValue({ ok: false, error: loadError });
      });

      afterEach(() => {
        vi.restoreAllMocks();
      });

      it("starts as usual, leaves the login item alone and tells the user once", async () => {
        const electron = await import("electron");
        // The user may never answer; nothing may wait for it.
        mockPresentUpdateDialog.mockReturnValue(new Promise(() => undefined));
        const lines = captureLog();

        await initializeApp(mockWindow);
        await settle();

        expect(mockSyncAutoLaunch).not.toHaveBeenCalled();
        expect(mockGraph.settings.update).not.toHaveBeenCalled();
        // A question about notifications would take the window from this message.
        expect(mockCheckNotificationPermission).not.toHaveBeenCalled();
        expect(mockPresentUpdateDialog).toHaveBeenCalledOnce();
        expect(mockPresentUpdateDialog).toHaveBeenCalledWith(
          expect.objectContaining({
            message: "Settings could not be loaded",
            detail: `GogMeet is using its default settings. ${loadError}`,
          }),
        );
        expect(mockGraph.scheduler.start).toHaveBeenCalledOnce();
        expect(mockGraph.watcher.start).toHaveBeenCalledOnce();
        expect(mockInitAutoUpdater).toHaveBeenCalledOnce();
        expect(electron.app.quit).not.toHaveBeenCalled();
        // The store has logged the reason, which here names the user's folder.
        expect(lines).toEqual(["[warn] (main) default-settings-used"]);
      });

      it("carries an existing login item into the defaults so the next start keeps it", async () => {
        mockGetAutoLaunchStatus.mockReturnValue(true);

        await initializeApp(mockWindow);

        expect(mockGraph.settings.update).toHaveBeenCalledExactlyOnceWith({ launchAtLogin: true });
        expect(mockSyncAutoLaunch).not.toHaveBeenCalled();
      });

      it("keeps running when neither the message nor the login item can be handled", async () => {
        const electron = await import("electron");
        mockGetAutoLaunchStatus.mockReturnValue(true);
        mockGraph.settings.update.mockRejectedValue(new Error("Settings were not saved."));
        mockPresentUpdateDialog.mockRejectedValue(new Error("no window"));
        const lines = captureLog();

        await initializeApp(mockWindow);
        await settle();

        expect(lines).toEqual([
          "[warn] (main) default-settings-used",
          "[warn] (main) login-item-not-kept error=Error message=[redacted]",
          "[warn] (main) settings-message-failed error=Error message=[redacted]",
        ]);
        expect(electron.app.quit).not.toHaveBeenCalled();
      });

      it("stays silent and changes nothing in a measurement probe", async () => {
        mockGetAutoLaunchStatus.mockReturnValue(true);

        await initializeApp(mockWindow, { probeSafe: true });

        expect(mockPresentUpdateDialog).not.toHaveBeenCalled();
        expect(mockGraph.settings.update).not.toHaveBeenCalled();
      });
    });
    it("updates the popover on every display tick and leaves the tray menu to its signature", async () => {
      await initializeApp(mockWindow);

      latestDisplayHorizonListener()();
      latestDisplayHorizonListener()();

      expect(mockGraph.scheduler.republishUiForDisplayTick).toHaveBeenCalledTimes(2);
      expect(mockRequestTrayRebuild.mock.calls).toEqual([[mockWindow], [mockWindow]]);
      expect(mockGraph.join.byId).not.toHaveBeenCalled();
      expect(mockGraph.opener.open).not.toHaveBeenCalled();
    });
  });

  describe("trace of the startup phases", () => {
    beforeEach(() => {
      vi.stubEnv("GOGMEET_PERF_TRACE", "1");
      _resetPerfTraceForTests();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      _resetPerfTraceForTests();
    });

    const outcomes = (): (readonly [string | undefined, string])[] =>
      getPerfTraceRecords().map((row) => [row.phase, row.outcome]);

    const boom = (): never => {
      throw new Error("boom in /Users/somebody");
    };

    it("records every phase of a clean start as ok", async () => {
      await expect(initializeApp(mockWindow, { probeSafe: true })).resolves.toBe(mockGraph);

      expect(outcomes()).toEqual([
        ["app-graph", "ok"],
        ["warmup-dispatch", "ok"],
        ["ipc-register", "ok"],
        // The settings, and after the tray the permission check.
        ["settings-permission", "ok"],
        ["tray", "ok"],
        ["scheduler", "ok"],
        ["watcher", "ok"],
        ["settings-permission", "ok"],
      ]);
    });

    it("times the settings and the permission check without the tray between them", async () => {
      vi.useFakeTimers({ toFake: ["performance"] });
      mockGraph.settings.load.mockImplementationOnce(async () => {
        vi.advanceTimersByTime(40);
        return { ok: true, value: createMockSettings() };
      });
      mockSetupTray.mockImplementationOnce(() => vi.advanceTimersByTime(5));
      const answer = Promise.withResolvers<CalendarPermission>();
      mockGraph.calendar.getPermissionStatus.mockReturnValueOnce(answer.promise);

      await initializeApp(mockWindow);
      vi.advanceTimersByTime(3000);
      answer.resolve("granted");
      await settle();

      const durations = getPerfTraceRecords()
        .filter((row) => row.phase === "settings-permission" || row.phase === "tray")
        .map((row) => [row.phase, row.durationMs]);
      expect(durations).toEqual([
        ["settings-permission", 40],
        ["tray", 5],
        ["settings-permission", 3000],
      ]);
    });

    it.each<[string, string, () => void]>([
      [
        "the settings load throws",
        "settings-permission",
        () => mockGraph.settings.load.mockImplementationOnce(boom),
      ],
      [
        "the settings are unusable",
        "settings-permission",
        () => mockGraph.settings.load.mockResolvedValueOnce({ ok: false, error: "bad /Users/x" }),
      ],
      ["the tray throws", "tray", () => mockSetupTray.mockImplementationOnce(boom)],
      [
        "the scheduler throws",
        "scheduler",
        () => mockGraph.scheduler.start.mockImplementationOnce(boom),
      ],
      ["the watcher throws", "watcher", () => mockGraph.watcher.start.mockImplementationOnce(boom)],
      [
        "the permission check fails",
        "settings-permission",
        () => mockGraph.calendar.getPermissionStatus.mockImplementationOnce(boom),
      ],
    ])("tells a measurement that startup failed when %s", async (_case, phase, breakIt) => {
      const electron = await import("electron");
      breakIt();

      await expect(initializeApp(mockWindow, { probeSafe: true })).resolves.toBeNull();

      expect(outcomes().filter(([, outcome]) => outcome !== "ok")).toEqual([[phase, "error"]]);
      expect(JSON.stringify(getPerfTraceRecords())).not.toMatch(/boom|Users/);
      expect(electron.dialog.showErrorBox).not.toHaveBeenCalled();
      // The caller ends the process with its own exit code; a quit would end it with 0.
      expect(electron.app.quit).not.toHaveBeenCalled();
    });
  });

  describe("power callback", () => {
    it("invalidates, revives, and polls the created graph on resume", async () => {
      const callOrder: string[] = [];
      mockGraph.calendar.invalidatePermissionCache.mockImplementationOnce(() => {
        callOrder.push("invalidate");
      });
      mockGraph.watcher.revive.mockImplementationOnce(() => {
        callOrder.push("revive");
      });
      mockGraph.scheduler.forcePoll.mockImplementationOnce(async () => {
        callOrder.push("forcePoll");
        return null;
      });
      await initializeApp(mockWindow);

      latestPowerCallback()("resume");

      expect(mockGraph.scheduler.forcePoll).toHaveBeenCalledWith({ reason: "wake" });
      expect(mockGraph.scheduler.restart).not.toHaveBeenCalled();
      expect(callOrder).toEqual(["invalidate", "revive", "forcePoll"]);
    });

    it("polls the created graph on battery changes without invalidating permission", async () => {
      await initializeApp(mockWindow);

      latestPowerCallback()("battery");

      expect(mockGraph.scheduler.forcePoll).toHaveBeenCalledWith({ reason: "power" });
      expect(mockGraph.calendar.invalidatePermissionCache).not.toHaveBeenCalled();
      expect(mockGraph.watcher.revive).not.toHaveBeenCalled();
      expect(mockGraph.scheduler.restart).not.toHaveBeenCalled();
    });
  });

  describe("waking up", () => {
    const at = (hours: number, minutes: number, seconds = 0): Date =>
      new Date(2026, 6, 30, hours, minutes, seconds);
    const meeting = (id: string, start: Date): MeetingEvent =>
      createMockEvent({
        id: asTestEventId(id),
        meetUrl: asTestMeetUrl(`https://meet.google.com/${id}`),
        startDate: asTestIsoUtc(start.toISOString()),
        endDate: asTestIsoUtc(new Date(start.getTime() + 30 * 60_000).toISOString()),
      });
    const early = meeting("eee-aaaa-rly", at(8, 1));
    const nine = meeting("nnn-iiii-nee", at(9, 0));
    const published = (result: CalendarResult): CalendarPublication => ({
      publicationGeneration: 1,
      result,
    });
    const complete = (): CalendarPublication =>
      published(calendarLiveOk([early, nine], "complete"));
    const offline = (): CalendarPublication =>
      published(calendarOfflineOk([early, nine], Date.now(), Date.now()));

    let fetchEvents: ReturnType<typeof vi.fn<AppGraph["calendar"]["getEvents"]>>;
    let open: ReturnType<typeof vi.fn<AppGraph["opener"]["open"]>>;
    const opened = (): string[] => open.mock.calls.map(([url]) => new URL(url).pathname.slice(1));

    function power(event: "suspend" | "resume" | "unlock-screen"): void {
      const calls = vi.mocked(powerMonitor.on).mock.calls as unknown as [string, () => void][];
      for (const [name, handler] of calls) if (name === event) handler();
    }

    /** The clock goes on while the machine sleeps, and no timer runs. */
    function sleepUntil(wake: Date): void {
      power("suspend");
      vi.setSystemTime(wake);
    }

    beforeEach(async () => {
      vi.useFakeTimers({ now: at(8, 0) });
      const { createAppGraph } = await vi.importActual<
        typeof import("../../src/main/composition/app-graph.js")
      >("../../src/main/composition/app-graph.js");
      const { initPowerManagement } = await vi.importActual<
        typeof import("../../src/main/system/power.js")
      >("../../src/main/system/power.js");
      fetchEvents = vi.fn<AppGraph["calendar"]["getEvents"]>(async () => complete());
      open = vi.fn<AppGraph["opener"]["open"]>().mockResolvedValue({ ok: true, value: undefined });
      const settings = createMockSettings({
        openBeforeMinutes: 0,
        lateJoinGraceMinutes: 10,
        windowAlert: false,
      });
      const graph = createAppGraph({
        calendar: { ...mockGraph.calendar, getEvents: fetchEvents },
        settings: { ...mockGraph.settings, get: () => settings },
        opener: { open },
        watcher: mockGraph.watcher,
      });
      mockCreateAppGraph.mockReturnValueOnce(graph.As<typeof mockGraph>());
      mockInitPowerManagement.mockImplementationOnce(initPowerManagement);

      await initializeApp({ isDestroyed: () => true }.As<import("electron").BrowserWindow>());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(opened()).toEqual([early.id]);
      open.mockClear();
      fetchEvents.mockClear();
    });

    afterEach(() => {
      shutdownApp();
      vi.useRealTimers();
    });

    it.each([
      ["resume", "unlock-screen"],
      ["unlock-screen", "resume"],
    ] as const)("asks once for %s and %s, and once more when the network is back", async (a, b) => {
      sleepUntil(at(8, 59));
      const slow = Promise.withResolvers<CalendarPublication>();
      fetchEvents.mockReturnValueOnce(slow.promise);

      power(a);
      await vi.advanceTimersByTimeAsync(3000);
      power(b);
      slow.resolve(offline());
      await vi.advanceTimersByTimeAsync(9999);

      expect(fetchEvents).toHaveBeenCalledOnce();
      expect(mockGraph.calendar.invalidatePermissionCache).toHaveBeenCalledOnce();
      expect(mockGraph.watcher.revive).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1);
      expect(fetchEvents).toHaveBeenCalledTimes(2);
      expect(open).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(47_000);

      expect(opened()).toEqual([nine.id]);
      expect(fetchEvents).toHaveBeenCalledTimes(2);
    });

    it("does not open a meeting again that it opened before a short sleep", async () => {
      sleepUntil(at(8, 3));
      power("resume");
      await vi.advanceTimersByTimeAsync(60_000);

      expect(fetchEvents).toHaveBeenCalledOnce();
      expect(opened()).toEqual([]);
    });
    it("opens nothing without a network and goes back to the regular interval", async () => {
      sleepUntil(at(8, 59));
      fetchEvents.mockImplementation(async () => offline());

      power("resume");
      await vi.advanceTimersByTimeAsync(70_000);
      expect(fetchEvents).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(fetchEvents).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(1);

      expect(fetchEvents).toHaveBeenCalledTimes(5);
      expect(open).not.toHaveBeenCalled();
    });

    it.each([
      ["the machine sleeps again", () => power("suspend")],
      ["the app quits", () => shutdownApp()],
    ])("drops the pending retry when %s", async (_, end) => {
      sleepUntil(at(8, 59));
      fetchEvents.mockImplementation(async () => offline());
      power("resume");
      await vi.advanceTimersByTimeAsync(0);

      end();
      await vi.advanceTimersByTimeAsync(119_999);

      expect(fetchEvents).toHaveBeenCalledOnce();
    });
  });
  describe("fail-fast", () => {
    it("aborts before scheduler start when tray setup throws", async () => {
      const electron = await import("electron");
      mockSetupTray.mockImplementationOnce(() => {
        throw new Error("tray boom");
      });
      const lines = captureLog();

      await initializeApp(mockWindow);

      expect(lines).toEqual([
        "[error] (main) startup-step-failed part=tray error=Error message=[redacted]",
        "[error] (main) startup-failed",
      ]);

      expect(electron.dialog.showErrorBox).toHaveBeenCalledWith(
        "GogMeet Startup Error",
        expect.stringContaining("setupTray"),
      );
      expect(electron.app.quit).toHaveBeenCalled();
      expect(mockGraph.scheduler.start).not.toHaveBeenCalled();
    });

    it("goes on after a step that startup survives, then shows the same dialog and quits", async () => {
      const electron = await import("electron");
      mockGraph.scheduler.start.mockImplementationOnce(() => {
        throw new Error("scheduler boom");
      });

      await initializeApp(mockWindow);

      expect(mockGraph.watcher.start).toHaveBeenCalledOnce();
      expect(mockInitAutoUpdater).toHaveBeenCalledOnce();
      expect(electron.dialog.showErrorBox).toHaveBeenCalledExactlyOnceWith(
        "GogMeet Startup Error",
        "One or more subsystems failed to initialize:\n• startScheduler: scheduler boom",
      );
      expect(electron.app.quit).toHaveBeenCalledOnce();
    });

    it("aborts before scheduler start when settings load throws", async () => {
      const electron = await import("electron");
      mockGraph.settings.load.mockRejectedValueOnce(new Error("fs boom"));

      await initializeApp(mockWindow);

      expect(electron.dialog.showErrorBox).toHaveBeenCalledWith(
        "GogMeet Startup Error",
        expect.stringContaining("loadSettings"),
      );
      expect(electron.app.quit).toHaveBeenCalled();
      expect(mockGraph.scheduler.start).not.toHaveBeenCalled();
    });
  });

  describe("shutdownApp", () => {
    it("stops the same graph after process and window cleanup", async () => {
      const callOrder: string[] = [];
      await initializeApp(mockWindow);
      mockCleanupPowerManagement.mockImplementationOnce(() => callOrder.push("power"));
      mockUnsubscribeDisplayHorizon.mockImplementationOnce(() =>
        callOrder.push("unsubscribe-horizon"),
      );
      mockClearDisplayHorizon.mockImplementationOnce(() => callOrder.push("clear-horizon"));
      mockDestroyAlertWindow.mockImplementationOnce(() => callOrder.push("destroy-alert"));
      mockDestroySettingsWindow.mockImplementationOnce(() => callOrder.push("destroy-settings"));
      mockDestroyAboutWindow.mockImplementationOnce(() => callOrder.push("destroy-about"));
      mockDestroyUpdateWindow.mockImplementationOnce(() => callOrder.push("destroy-update"));
      mockGraph.scheduler.stop.mockImplementationOnce(() => callOrder.push("stop-scheduler"));
      mockGraph.watcher.stop.mockImplementationOnce(() => callOrder.push("stop-watcher"));
      mockUnregisterShortcuts.mockImplementationOnce(() => callOrder.push("unregister-shortcuts"));

      shutdownApp();

      expect(callOrder).toEqual([
        "power",
        "unsubscribe-horizon",
        "clear-horizon",
        "destroy-alert",
        "destroy-settings",
        "destroy-about",
        "destroy-update",
        "stop-scheduler",
        "stop-watcher",
        "unregister-shortcuts",
      ]);
      expect(mockGraph.scheduler.stop).toHaveBeenCalledOnce();
      expect(mockGraph.watcher.stop).toHaveBeenCalledOnce();

      shutdownApp();
      expect(mockGraph.scheduler.stop).toHaveBeenCalledOnce();
      expect(mockGraph.watcher.stop).toHaveBeenCalledOnce();
    });

    it("keeps graph-owned teardown a no-op before initialization", () => {
      shutdownApp();

      expect(mockCleanupPowerManagement).toHaveBeenCalledOnce();
      expect(mockDestroyAlertWindow).toHaveBeenCalledOnce();
      expect(mockDestroySettingsWindow).toHaveBeenCalledOnce();
      expect(mockDestroyAboutWindow).toHaveBeenCalledOnce();
      expect(mockDestroyUpdateWindow).toHaveBeenCalledOnce();
      expect(mockGraph.scheduler.stop).not.toHaveBeenCalled();
      expect(mockGraph.watcher.stop).not.toHaveBeenCalled();
      expect(mockUnregisterShortcuts).toHaveBeenCalledOnce();
    });
  });
});
