import { app, BrowserWindow } from "electron";
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { CalendarPublication } from "../../src/domain/entities/calendar-publication.js";
import { PERF_PROBE_USER_DATA_PREFIX } from "../../src/main/app/performance-probe-contract.js";
import { DEFAULT_PROBE_TIMEOUT_MS } from "../../scripts/performance/helpers/packaged-probe.mjs";
import { parseAlertTrace } from "../../scripts/performance/measure-alert.mjs";
import { parseTrayTrace } from "../../scripts/performance/measure-tray.mjs";
import { calendarPublication, schedulerTestContext } from "../helpers/scheduler-runtime.js";

/** How long the fake page and window take for each step, in fake milliseconds. */
const LOAD_MS = 300;
const CLEAR_MS = 5;
const RENDER_MS = 20;

const {
  fake,
  timeline,
  graphParts,
  mockSetContextMenu,
  mockDestroyIcon,
  mockSaveTokens,
  mockLoadTokensResult,
  mockClearTokens,
  mockSaveCache,
  mockLoadCache,
  mockClearCache,
} = vi.hoisted(() => ({
  /** How the fake Electron behaves. Reset before each test. */
  fake: {
    userData: "",
    /** macOS reports a window some time after the call, Windows during it. */
    reportDelayMs: 0,
    /** Called instead of reporting `show` or `hide` when set and answering false. */
    reports: (_event: "show" | "hide"): boolean => true,
    afterHidden: (_win: { webContents: { emit(event: string, ...args: unknown[]): void } }) =>
      undefined as void,
  },
  /** What happened to alerts and their windows, in order. */
  timeline: [] as string[],
  /** The parts of the app graph that no probe may start. */
  graphParts: {
    scheduler: { start: vi.fn(), stop: vi.fn(), restart: vi.fn(), forcePoll: vi.fn() },
    watcher: { start: vi.fn(), stop: vi.fn(), revive: vi.fn() },
  },
  mockSetContextMenu: vi.fn(),
  mockDestroyIcon: vi.fn(),
  mockSaveTokens: vi.fn().mockResolvedValue(undefined),
  mockLoadTokensResult: vi.fn(),
  mockClearTokens: vi.fn().mockResolvedValue(undefined),
  mockSaveCache: vi.fn().mockResolvedValue(undefined),
  mockLoadCache: vi.fn(),
  mockClearCache: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    getPath: () => fake.userData,
    getAppPath: () => "/app",
  });

  class FakeWebContents extends EventEmitter {
    destroyed = false;
    isDestroyed = () => this.destroyed;
    send = () => undefined;
    setWindowOpenHandler = () => undefined;
    /** The alert window runs two scripts: one empties the page, one measures the new card. */
    executeJavaScript = (script: string) =>
      new Promise((resolve) => {
        if (script.includes('innerHTML = ""')) setTimeout(() => resolve(true), CLEAR_MS);
        else setTimeout(() => resolve(300), RENDER_MS);
      });
  }

  class FakeWindow extends EventEmitter {
    webContents = new FakeWebContents();
    isDestroyed = () => this.webContents.destroyed;
    isVisible = () => false;
    isFocused = () => false;
    loadFile = () => Promise.resolve();
    removeMenu = () => undefined;
    setSize = () => undefined;
    setContentSize = () => undefined;
    setAlwaysOnTop = () => undefined;
    setVisibleOnAllWorkspaces = () => undefined;

    constructor() {
      super();
      timeline.push("window created");
      app.emit("browser-window-created", {}, this);
      setTimeout(() => this.emit("ready-to-show"), LOAD_MS);
    }

    show = () => this.report("show", "visible");
    hide = () => this.report("hide", "hidden");
    destroy = () => {
      if (this.webContents.destroyed) return;
      this.webContents.destroyed = true;
      timeline.push("window destroyed");
      this.emit("closed");
    };

    private report(event: "show" | "hide", note: string): void {
      if (!fake.reports(event)) return;
      const now = () => {
        timeline.push(note);
        this.emit(event);
        if (event === "hide") fake.afterHidden(this);
      };
      if (fake.reportDelayMs === 0) now();
      else setTimeout(now, fake.reportDelayMs);
    }
  }

  class FakeTray extends EventEmitter {
    setContextMenu = mockSetContextMenu;
    destroy = mockDestroyIcon;
    setToolTip = () => undefined;
  }

  const image = {
    isEmpty: () => false,
    toPNG: () => Buffer.alloc(0),
    addRepresentation: () => undefined,
  };

  return {
    BrowserWindow: vi.fn(FakeWindow),
    app,
    ipcMain: { handle: vi.fn(), on: vi.fn() },
    session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
    Menu: { buildFromTemplate: vi.fn(() => ({})) },
    Tray: FakeTray,
    nativeImage: { createFromPath: () => image, createEmpty: () => image },
    nativeTheme: { shouldUseDarkColors: false, on: vi.fn(), removeListener: vi.fn() },
  };
});

vi.mock("../../src/main/windows/alert-window.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/main/windows/alert-window.js")>();
  const noted: Pick<typeof actual, "showAlert" | "handleAlertDismissal"> = {
    showAlert: (...args) => {
      timeline.push("showAlert");
      actual.showAlert(...args);
    },
    handleAlertDismissal: (...args) => {
      timeline.push(`dismissal ${args[1]}`);
      actual.handleAlertDismissal(...args);
    },
  };
  return { ...actual, ...noted };
});

vi.mock("../../src/main/calendar/auth/google-token-store.js", () => ({
  saveGoogleTokens: mockSaveTokens,
  loadGoogleTokensResult: mockLoadTokensResult,
  clearGoogleTokens: mockClearTokens,
}));

vi.mock("../../src/main/calendar/offline-cache.js", () => ({
  saveOfflineCache: mockSaveCache,
  loadOfflineCache: mockLoadCache,
  clearOfflineCache: mockClearCache,
}));

vi.mock("../../src/main/composition/app-graph.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/main/composition/app-graph.js")>();
  return { ...actual, createAppGraph: vi.fn(() => actual.createAppGraph(graphParts)) };
});

describe("performance probe drivers", () => {
  let userData: string;
  const traceFile = (): string => join(userData, "gogmeet-perf-trace-v1.jsonl");

  beforeEach(() => {
    vi.stubEnv("GOGMEET_PERF_TRACE", "1");
    vi.resetModules();
    userData = mkdtempSync(join(tmpdir(), PERF_PROBE_USER_DATA_PREFIX));
    fake.userData = userData;
    fake.reportDelayMs = 0;
    fake.reports = () => true;
    fake.afterHidden = () => undefined;
    timeline.length = 0;
    mockSaveTokens.mockClear().mockResolvedValue(undefined);
    mockLoadTokensResult.mockReset().mockResolvedValue({
      kind: "ok",
      tokens: {
        authSchemaVersion: 1,
        clientId: "c",
        accessToken: "a",
        refreshToken: "r",
        expiryMs: Date.now() + 1000,
      },
    });
    mockClearTokens.mockClear().mockResolvedValue(undefined);
    mockSaveCache.mockClear().mockResolvedValue(undefined);
    mockLoadCache.mockReset().mockResolvedValue({
      version: 1,
      observedAt: Date.now(),
      cachedAt: Date.now(),
      events: [],
    });
    mockClearCache.mockClear().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    try {
      rmSync(userData, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  describe("runTrayProbe", () => {
    const SIZES = [20, 200, 1000];
    /**
     * What becomes of the signals for one size. A refresh sends two. Ten refreshes space them like
     * a poll and ten send them at once; in both, every other refresh brings the same meetings.
     * - spaced, new meetings: one built, one skipped
     * - spaced, same meetings: two skipped
     * - at once, new meetings: one merged, one built
     * - at once, same meetings: one merged, one skipped
     */
    const SIGNALS = { signalsSent: 40, merged: 10, skipped: 20, installed: 10 };
    const FORCED = 30;

    beforeEach(() => {
      vi.mocked(BrowserWindow).mockClear();
      mockSetContextMenu.mockClear();
      mockDestroyIcon.mockClear();
      // The menu changes at midnight and when a meeting starts.
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 15, 10) });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function runTrayProbe(): Promise<string> {
      const probe = await import("../../src/main/app/performance-probes/tray-probe.js");
      await probe.runTrayProbe(userData);
      return readFileSync(traceFile(), "utf8");
    }

    it("runs on one graph whose scheduler and watcher stay off, and removes the tray", async () => {
      const { createAppGraph } = await import("../../src/main/composition/app-graph.js");
      vi.mocked(createAppGraph).mockClear();
      await runTrayProbe();
      expect(createAppGraph).toHaveBeenCalledOnce();
      expect(BrowserWindow).toHaveBeenCalledOnce();
      for (const call of Object.values({ ...graphParts.scheduler, ...graphParts.watcher })) {
        expect(call).not.toHaveBeenCalled();
      }
      expect(mockDestroyIcon).toHaveBeenCalledOnce();
      expect(timeline).toEqual(["window created", "window destroyed"]);
    }, 30_000);

    it("leaves one row for each rebuild, and the rows say where every signal went", async () => {
      const trace = await runTrayProbe();
      const rebuilds = trace
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.operation === "tray-rebuild");
      const built = rebuilds.filter((row) => row.count !== 0 || row.durationMs !== 0);

      expect(built).toHaveLength(mockSetContextMenu.mock.calls.length);
      // The tray builds its first menu without being asked.
      expect(built).toHaveLength(1 + SIZES.length * (SIGNALS.installed + FORCED));
      expect(rebuilds.length - built.length).toBe(SIZES.length * SIGNALS.skipped);

      const perSize = { ...SIGNALS, forcedMs: expect.objectContaining({ length: FORCED }) };
      expect(parseTrayTrace(trace)).toEqual({
        ok: true,
        sizes: Object.fromEntries(SIZES.map((size) => [size, perSize])),
      });
      expect(trace).not.toMatch(/syn-|m-\d/);
    }, 30_000);

    it("fails when the settings of the menu cannot be read", async () => {
      writeFileSync(join(userData, "settings.json"), "{");
      await expect(runTrayProbe()).rejects.toThrow("Failed to parse settings");
      expect(mockSetContextMenu).not.toHaveBeenCalled();
      expect(existsSync(traceFile())).toBe(false);
    });
  });

  describe("runAlertProbe", () => {
    const SAMPLES = 20;

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Let fake time pass until the probe has ended, one timer after the other. */
    async function finished<T>(probe: Promise<T>): Promise<T> {
      let running = true;
      const end = probe.finally(() => {
        running = false;
      });
      end.catch(() => undefined);
      while (running) await vi.advanceTimersToNextTimerAsync();
      return end;
    }

    async function runAlertProbe(): Promise<void> {
      const probe = await import("../../src/main/app/performance-probes/alert-probe.js");
      await finished(probe.runAlertProbe(userData));
    }

    const times = <T>(count: number, steps: T[]): T[] =>
      Array.from({ length: count }, () => steps).flat();

    it.each([
      ["Windows, where a window reports at once", 0],
      ["macOS, where it reports later", 15],
    ])("shows, dismisses and hides each alert before the next one: %s", async (_system, delay) => {
      fake.reportDelayMs = delay;
      await runAlertProbe();

      const answered = ["visible", "dismissal begin", "dismissal finish", "hidden"];
      expect(timeline).toEqual([
        // One window for all alerts. The first alert opens it and is not a sample.
        ...["showAlert", "window created", ...answered],
        ...times(SAMPLES, ["showAlert", ...answered]),
        "window destroyed",
        // The same steps with a new window each time.
        ...times(SAMPLES + 1, ["showAlert", "window created", ...answered, "window destroyed"]),
      ]);
    });

    it("times each alert from the call until it is visible, and nothing else", async () => {
      fake.reportDelayMs = 15;
      await runAlertProbe();

      const trace = readFileSync(traceFile(), "utf8");
      expect(parseAlertTrace(trace)).toEqual({
        ok: true,
        reuse: times(SAMPLES, [CLEAR_MS + RENDER_MS + 15]),
        destroyBetween: times(SAMPLES, [LOAD_MS + RENDER_MS + 15]),
      });
      expect(trace).not.toMatch(/syn-|会議|漢/);
    });

    it("fails when the kept window had to be replaced", async () => {
      let hidden = 0;
      fake.afterHidden = (win) => {
        hidden += 1;
        if (hidden === 3) win.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      };
      await expect(runAlertProbe()).rejects.toThrow("2 windows instead of 1");
      expect(existsSync(traceFile())).toBe(false);
    });

    it.each(["show", "hide"] as const)(
      "ends with an error in time when a window never reports %s",
      async (missing) => {
        let seen = 0;
        fake.reports = (event) => event !== missing || ++seen !== SAMPLES + 5;
        const { runNamedProbeSurface } = await import("../../src/main/app/performance-probe.js");
        const surface = runNamedProbeSurface("alert", userData);
        // Its driver is loaded on demand, and the budget must not run out meanwhile.
        await vi.dynamicImportSettled();
        const result = await finished(surface);

        expect(result).toEqual({
          status: "fatal",
          reason: `alert window: no ${missing} within 10000 ms`,
        });
        expect(timeline.filter((step) => step === "showAlert")).toHaveLength(SAMPLES + 5);
        expect(performance.now()).toBeLessThan(75_000);
        // The part that was measured is on disk, and no harness may take it for a whole run.
        expect(parseAlertTrace(readFileSync(traceFile(), "utf8"))).toMatchObject({
          ok: false,
          kind: "failure",
        });
      },
    );
  });

  describe("runSafeStorageProbe", () => {
    it("fails when a sign-in save stored nothing", async () => {
      mockLoadTokensResult.mockImplementation(async () => ({
        kind: "ok",
        tokens: mockSaveTokens.mock.calls[0]?.[0],
      }));
      mockLoadCache.mockImplementation(async () => ({ events: mockSaveCache.mock.lastCall?.[0] }));
      const { runSafeStorageProbe } =
        await import("../../src/main/app/performance-probes/safe-storage-probe.js");
      await expect(runSafeStorageProbe(userData)).rejects.toThrow("auth-load");
      expect(mockSaveTokens).toHaveBeenCalledTimes(2);
      expect(existsSync(traceFile())).toBe(false);
    });

    // The cache store logs a failed save and carries on.
    it("fails when a cache save stored nothing", async () => {
      mockLoadTokensResult.mockImplementation(async () => ({
        kind: "ok",
        tokens: mockSaveTokens.mock.lastCall?.[0],
      }));
      mockLoadCache.mockImplementation(async () => ({ events: mockSaveCache.mock.calls[0]?.[0] }));
      const { runSafeStorageProbe } =
        await import("../../src/main/app/performance-probes/safe-storage-probe.js");
      await expect(runSafeStorageProbe(userData)).rejects.toThrow("cache-load");
      expect(mockSaveCache).toHaveBeenCalledTimes(2);
      expect(existsSync(traceFile())).toBe(false);
    });
  });

  describe("runStartupProbe", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** The real scheduler, with a calendar that answers when the test says so. */
    async function startedScheduler() {
      const { createSchedulerFacade } = await import("../../src/main/scheduler/facade.js");
      const context = schedulerTestContext();
      const answer = Promise.withResolvers<CalendarPublication>();
      context.refresh.mockReturnValueOnce(answer.promise);
      const scheduler = createSchedulerFacade(context.dependencies);
      scheduler.start();
      onTestFinished(() => scheduler.stop());
      return { scheduler, answer };
    }

    const phaseRows = (): string[] =>
      readFileSync(traceFile(), "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.outcome !== "not-exercised")
        .map((row) => `${row.phase ?? row.operation} ${row.outcome}`);

    it("writes the trace when the first poll has ended, and not before", async () => {
      const { runStartupProbe } = await import("../../src/main/app/performance-probe.js");
      const { scheduler, answer } = await startedScheduler();
      const probe = runStartupProbe(userData, Promise.resolve({ scheduler }));
      await new Promise((resolve) => setImmediate(resolve));
      expect(existsSync(traceFile())).toBe(false);

      answer.resolve(calendarPublication());

      await expect(probe).resolves.toEqual({ status: "ok", mode: "startup" });
      expect(phaseRows()).toEqual(["first-poll ok", "probe-terminal ok"]);
    });

    it("writes a first poll that failed as failed, and fails", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { runStartupProbe } = await import("../../src/main/app/performance-probe.js");
      const { scheduler, answer } = await startedScheduler();
      answer.reject(new Error("Salary talk"));

      const result = await runStartupProbe(userData, Promise.resolve({ scheduler }));

      expect(result).toEqual({ status: "fatal", reason: "first-poll-failed" });
      expect(phaseRows()).toEqual(["first-poll error", "probe-terminal ok"]);
      expect(readFileSync(traceFile(), "utf8")).not.toContain("Salary");
    });

    it("gives up on a poll that never ends and leaves no trace", async () => {
      vi.useFakeTimers();
      const { runStartupProbe, FIRST_POLL_LIMIT_MS } =
        await import("../../src/main/app/performance-probe.js");
      expect(FIRST_POLL_LIMIT_MS).toBeLessThan(DEFAULT_PROBE_TIMEOUT_MS);
      const { scheduler } = await startedScheduler();
      const ended = vi.fn<(result: unknown) => void>();
      const probe = runStartupProbe(userData, Promise.resolve({ scheduler })).then(ended);

      await vi.advanceTimersByTimeAsync(FIRST_POLL_LIMIT_MS - 1);
      expect(ended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await probe;

      expect(ended).toHaveBeenCalledWith({ status: "fatal", reason: "first-poll-timeout" });
      // Quitting must not write it either.
      app.emit("before-quit");
      expect(existsSync(traceFile())).toBe(false);
    });

    it("writes what a failed start recorded, and fails without waiting for a poll", async () => {
      const { runStartupProbe } = await import("../../src/main/app/performance-probe.js");
      const { perfTrace } = await import("../../src/main/utils/performance-trace.js");
      perfTrace({
        operation: "startup-phase",
        phase: "tray",
        outcome: "error",
        startMs: 1,
        durationMs: 2,
      });

      await expect(runStartupProbe(userData, Promise.resolve(null))).resolves.toEqual({
        status: "fatal",
        reason: "startup-failed",
      });
      expect(phaseRows()).toEqual(["tray error", "probe-terminal ok"]);
    });
  });

  it("runNamedProbeSurface dispatches tray mode", async () => {
    const { runNamedProbeSurface } = await import("../../src/main/app/performance-probe.js");
    const result = await runNamedProbeSurface("tray", userData);
    expect(result.status).toBe("ok");
    expect(result).toMatchObject({ mode: "tray" });
  }, 30_000);
});
