import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindowConstructorOptions } from "electron";
import type { AppGraph } from "../../src/main/composition/app-graph.js";
import { PERF_PROBE_USER_DATA_PREFIX } from "../../src/main/app/performance-probe-contract.js";
import { PERF_TRACE_FILENAME } from "../../scripts/performance/helpers/packaged-probe.mjs";
import { parseStartupTrace } from "../../scripts/performance/measure-startup.mjs";

const {
  requestSingleInstanceLock,
  whenReady,
  onHandlers,
  onceHandlers,
  quit,
  exit,
  isPackaged,
  initializeApp,
  shutdownApp,
  getPackageInfo,
  loadWindowContent,
  configureMainLogging,
  mainLog,
  showErrorBox,
  setupTray,
  enableSandbox,
  setAboutPanelOptions,
  dockHide,
  probe,
} = vi.hoisted(() => {
  const onHandlers = new Map<string, (...args: unknown[]) => void>();
  const onceHandlers = new Map<string, (...args: unknown[]) => void>();
  return {
    requestSingleInstanceLock: vi.fn(() => true),
    whenReady: vi.fn(() => Promise.resolve()),
    onHandlers,
    onceHandlers,
    quit: vi.fn(),
    exit: vi.fn(),
    isPackaged: { value: false },
    initializeApp: vi.fn(),
    shutdownApp: vi.fn(),
    getPackageInfo: vi.fn(() => ({ author: "Test", version: "1.0.0", name: "gogmeet" })),
    loadWindowContent: vi.fn(),
    configureMainLogging: vi.fn(),
    mainLog: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
    showErrorBox: vi.fn(),
    setupTray: vi.fn(),
    enableSandbox: vi.fn(),
    setAboutPanelOptions: vi.fn(),
    dockHide: vi.fn(),
    /** For the startup measurement, which runs the real lifecycle. */
    probe: {
      userData: "",
      createGraph: (): AppGraph => {
        throw new Error("only a startup measurement needs a graph");
      },
      breakGraph: (_graph: { -readonly [K in keyof AppGraph]: AppGraph[K] }): void => undefined,
      stop: (): void => undefined,
    },
  };
});

vi.mock("electron", () => {
  const BrowserWindow = vi.fn().mockImplementation(function (this: {
    on: ReturnType<typeof vi.fn>;
    hide: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    isDestroyed: ReturnType<typeof vi.fn>;
    webContents: { send: ReturnType<typeof vi.fn>; isDestroyed: () => boolean };
  }) {
    this.webContents = { send: vi.fn(), isDestroyed: () => false };
    this.on = vi.fn();
    this.hide = vi.fn();
    this.destroy = vi.fn();
    this.isDestroyed = vi.fn(() => false);
  });
  return {
    app: {
      commandLine: { appendSwitch: vi.fn() },
      enableSandbox,
      requestSingleInstanceLock,
      whenReady,
      quit,
      exit,
      get isPackaged() {
        return isPackaged.value;
      },
      getVersion: () => "1.0.0",
      getPath: () => probe.userData,
      setAboutPanelOptions,
      dock: { hide: dockHide },
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        onHandlers.set(event, handler);
      }),
      once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        onceHandlers.set(event, handler);
      }),
    },
    BrowserWindow,
    dialog: { showErrorBox },
    globalShortcut: { unregister: vi.fn(), unregisterAll: vi.fn() },
    powerMonitor: { onBatteryPower: false, on: vi.fn(), removeAllListeners: vi.fn() },
  };
});

vi.mock("../../src/main/app/lifecycle.js", () => ({
  initializeApp,
  shutdownApp,
}));
vi.mock("../../src/main/app/ipc.js", () => ({ registerIpcHandlers: vi.fn() }));
vi.mock("../../src/main/tray.js", () => ({
  setupTray,
  requestTrayRebuild: vi.fn(),
  updateTrayTitle: vi.fn(),
}));
vi.mock("../../src/main/composition/app-graph.js", () => ({
  createAppGraph: () => {
    const graph = probe.createGraph();
    probe.breakGraph(graph);
    return graph;
  },
}));
vi.mock("../../src/main/utils/packageInfo.js", () => ({ getPackageInfo }));
vi.mock("../../src/main/utils/browser-window.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/main/utils/browser-window.js")>()),
  getPreloadPath: () => "/preload.js",
  loadWindowContent,
}));
vi.mock("../../src/main/utils/window-chrome.js", () => ({
  platformWindowChrome: (surface: string) => ({ title: `chrome for ${surface}` }),
}));
vi.mock("../../src/main/utils/log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/main/utils/log.js")>()),
  configureMainLogging,
  mainLog,
}));

describe("main index bootstrap", () => {
  /** Handlers installed by the module under test in this file (for cleanup). */
  let addedUncaught: NodeJS.UncaughtExceptionListener[] = [];
  let addedRejection: NodeJS.UnhandledRejectionListener[] = [];

  beforeEach(() => {
    vi.resetModules();
    onHandlers.clear();
    onceHandlers.clear();
    requestSingleInstanceLock.mockReset().mockReturnValue(true);
    whenReady.mockReset().mockResolvedValue(undefined);
    initializeApp.mockReset().mockResolvedValue(undefined);
    shutdownApp.mockReset();
    quit.mockReset();
    exit.mockReset();
    isPackaged.value = false;
    configureMainLogging.mockClear();
    mainLog.error.mockClear();
    showErrorBox.mockClear();
    loadWindowContent.mockClear();
    enableSandbox.mockClear();
    setAboutPanelOptions.mockClear();
    dockHide.mockClear();
    addedUncaught = [];
    addedRejection = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const h of addedUncaught) {
      process.removeListener("uncaughtException", h);
    }
    for (const h of addedRejection) {
      process.removeListener("unhandledRejection", h);
    }
    addedUncaught = [];
    addedRejection = [];
  });

  async function importIndex(): Promise<void> {
    const beforeUncaught = new Set(process.listeners("uncaughtException"));
    const beforeRejection = new Set(process.listeners("unhandledRejection"));
    await import("../../src/main/index.js");
    for (const h of process.listeners("uncaughtException")) {
      if (!beforeUncaught.has(h)) {
        addedUncaught.push(h as NodeJS.UncaughtExceptionListener);
      }
    }
    for (const h of process.listeners("unhandledRejection")) {
      if (!beforeRejection.has(h)) {
        addedRejection.push(h as NodeJS.UnhandledRejectionListener);
      }
    }
  }

  it("quits and starts nothing when single-instance lock is not acquired", async () => {
    requestSingleInstanceLock.mockReturnValue(false);
    await importIndex();
    expect(quit).toHaveBeenCalled();
    expect(configureMainLogging).toHaveBeenCalled();
    expect(whenReady).not.toHaveBeenCalled();
    expect(initializeApp).not.toHaveBeenCalled();
  });

  it("sandboxes every renderer first and opens no window before Electron is ready", async () => {
    const { BrowserWindow } = await import("electron");
    vi.mocked(BrowserWindow).mockClear();
    const ready = Promise.withResolvers<undefined>();
    whenReady.mockReturnValue(ready.promise);
    await importIndex();
    await Promise.resolve();
    expect(enableSandbox).toHaveBeenCalledOnce();
    expect(BrowserWindow).not.toHaveBeenCalled();
    expect(initializeApp).not.toHaveBeenCalled();

    ready.resolve(undefined);
    await vi.waitFor(() => expect(initializeApp).toHaveBeenCalledOnce());
    expect(BrowserWindow).toHaveBeenCalledOnce();
    expect(dockHide).toHaveBeenCalledOnce();
  });

  it("puts the package version and author in the about panel", async () => {
    await importIndex();
    expect(setAboutPanelOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        applicationVersion: "1.0.0",
        copyright: expect.stringContaining("Test"),
      }),
    );
  });

  it("shows the error and quits when startup fails", async () => {
    initializeApp.mockRejectedValue(new Error("boom"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await importIndex();
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
    expect(showErrorBox).toHaveBeenCalledWith(expect.any(String), "boom");
  });

  it("stays in the tray when every window is closed", async () => {
    await importIndex();
    // Electron quits by itself when nothing listens to this event.
    const allClosed = onHandlers.get("window-all-closed");
    expect(allClosed).toBeTypeOf("function");
    allClosed?.();
    expect(quit).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it("boots window and initializeApp when lock acquired", async () => {
    await importIndex();
    expect(configureMainLogging).toHaveBeenCalled();
    expect(whenReady).toHaveBeenCalled();
    await Promise.resolve();
    await Promise.resolve();
    expect(initializeApp).toHaveBeenCalled();
  });

  it("shutdownApp on before-quit", async () => {
    await importIndex();
    await Promise.resolve();
    await Promise.resolve();
    const beforeQuit = onHandlers.get("before-quit");
    expect(beforeQuit).toBeTypeOf("function");
    beforeQuit?.();
    expect(shutdownApp).toHaveBeenCalled();
  });

  describe("popover", () => {
    async function openPopover(): Promise<{
      win: {
        on: ReturnType<typeof vi.fn>;
        hide: ReturnType<typeof vi.fn>;
        destroy: ReturnType<typeof vi.fn>;
        isDestroyed: ReturnType<typeof vi.fn>;
      };
      options: BrowserWindowConstructorOptions;
      emit: (name: string, event?: { preventDefault: () => void }) => void;
      setUpdateInstalling: (installing: boolean) => void;
    }> {
      await importIndex();
      await vi.waitFor(() => expect(initializeApp).toHaveBeenCalled());
      const { BrowserWindow } = await import("electron");
      const { setUpdateInstalling } = await import("../../src/main/windows/update-install.js");
      const win = vi.mocked(BrowserWindow).mock.results.at(-1)!.value;
      const options = vi.mocked(BrowserWindow).mock.calls.at(-1)![0]!;
      const emit = (name: string, event?: { preventDefault: () => void }): void =>
        win.on.mock.calls.find((c: unknown[]) => c[0] === name)![1](event);
      return { win, options, emit, setUpdateInstalling };
    }

    it("opens hidden and isolated, with its own chrome, preload and page", async () => {
      const { win, options } = await openPopover();
      expect(options).toMatchObject({
        show: false,
        frame: false,
        title: "chrome for popover",
        webPreferences: {
          preload: "/preload.js",
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      expect(loadWindowContent).toHaveBeenCalledExactlyOnceWith(win, "index");
      expect(initializeApp).toHaveBeenCalledExactlyOnceWith(win);
    });

    it("closes only while an update is being installed", async () => {
      const { win, emit, setUpdateInstalling } = await openPopover();
      setUpdateInstalling(true);
      const event = { preventDefault: vi.fn() };
      emit("close", event);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(win.hide).not.toHaveBeenCalled();

      setUpdateInstalling(false);
      emit("close", event);
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(win.hide).toHaveBeenCalledOnce();
    });

    it("hides instead of minimizing", async () => {
      const { win, emit } = await openPopover();
      emit("minimize");
      expect(win.hide).toHaveBeenCalledOnce();
    });

    it.each([
      ["hides", "the packaged app", true, 1],
      ["stays", "a development run", false, 0],
    ])("%s when it loses focus in %s", async (_action, _app, packaged, hides) => {
      isPackaged.value = packaged;
      const { win, emit } = await openPopover();
      emit("blur");
      expect(win.hide).toHaveBeenCalledTimes(hides);
    });

    it("is destroyed on before-quit", async () => {
      const { win } = await openPopover();
      onHandlers.get("before-quit")!();
      expect(win.destroy).toHaveBeenCalledOnce();
    });

    it("leaves before-quit working after the updater closed the popover", async () => {
      const { win } = await openPopover();
      const beforeQuit = onHandlers.get("before-quit")!;
      win.isDestroyed.mockReturnValue(true);
      win.destroy.mockImplementation(() => {
        throw new TypeError("Object has been destroyed");
      });
      expect(() => beforeQuit()).not.toThrow();
      expect(shutdownApp).toHaveBeenCalledOnce();
    });
  });

  it("handles uncaughtException in unpackaged without exit", async () => {
    await importIndex();
    expect(addedUncaught.length).toBeGreaterThanOrEqual(1);
    const handler = addedUncaught[addedUncaught.length - 1]!;
    handler(new Error("boom"), "uncaughtException");
    expect(mainLog.error).toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it("exits on uncaughtException when packaged", async () => {
    isPackaged.value = true;
    await importIndex();
    expect(addedUncaught.length).toBeGreaterThanOrEqual(1);
    const handler = addedUncaught[addedUncaught.length - 1]!;
    handler(new Error("fatal"), "uncaughtException");
    expect(showErrorBox).toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("logs unhandledRejection without exiting", async () => {
    await importIndex();
    expect(addedRejection.length).toBeGreaterThanOrEqual(1);
    const handler = addedRejection[addedRejection.length - 1]!;
    handler("why", Promise.resolve());
    expect(mainLog.error).toHaveBeenCalled();
  });

  it("loads the lifecycle and its graph without the Swift helper, which only macOS can run", async () => {
    const swiftLoaded = vi.fn();
    vi.doMock("../../src/main/swift/binary-manager.js", () => {
      swiftLoaded();
      return {};
    });
    try {
      await vi.importActual("../../src/main/app/lifecycle.js");
      await vi.importActual("../../src/main/composition/app-graph.js");
      expect(swiftLoaded).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("../../src/main/swift/binary-manager.js");
    }
  });

  describe("startup measurement", () => {
    let userData: string;

    beforeEach(() => {
      userData = mkdtempSync(join(tmpdir(), PERF_PROBE_USER_DATA_PREFIX));
      probe.userData = userData;
      probe.breakGraph = () => undefined;
      isPackaged.value = true;
      vi.stubEnv("GOGMEET_PERF_PROBE", "startup");
      vi.stubEnv("GOGMEET_PERF_TRACE", "1");
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(console, "log").mockImplementation(() => undefined);
    });

    afterEach(() => {
      probe.stop();
      vi.unstubAllEnvs();
      setupTray.mockReset();
      rmSync(userData, { recursive: true, force: true });
    });

    /** Start index.ts with the real lifecycle, graph and scheduler, and wait for the exit code. */
    async function runProbe(): Promise<{ exitCode: unknown; trace: string }> {
      const lifecycle = await vi.importActual<typeof import("../../src/main/app/lifecycle.js")>(
        "../../src/main/app/lifecycle.js",
      );
      const { createAppGraph } = await vi.importActual<
        typeof import("../../src/main/composition/app-graph.js")
      >("../../src/main/composition/app-graph.js");
      probe.createGraph = createAppGraph;
      initializeApp.mockImplementation(lifecycle.initializeApp);
      probe.stop = lifecycle.shutdownApp;
      const exited = new Promise<unknown>((resolve) => {
        exit.mockImplementation(resolve);
      });
      await importIndex();
      const exitCode = await exited;
      expect(exit).toHaveBeenCalledOnce();
      expect(quit).not.toHaveBeenCalled();
      expect(showErrorBox).not.toHaveBeenCalled();
      return { exitCode, trace: readFileSync(join(userData, PERF_TRACE_FILENAME), "utf8") };
    }

    it("ends with 0 and a trace that has every phase of the launch", async () => {
      const { exitCode, trace } = await runProbe();
      expect(parseStartupTrace(trace).reason).toBeUndefined();
      expect(exitCode).toBe(0);
    });

    it.each([
      [
        "a critical step fails",
        "tray",
        () => {
          setupTray.mockImplementationOnce(() => {
            throw new Error("boom");
          });
        },
      ],
      [
        "a step fails that startup survives",
        "watcher",
        () => {
          probe.breakGraph = (graph) => {
            graph.watcher.start = () => {
              throw new Error("boom");
            };
          };
        },
      ],
    ])("ends with 1 and names the phase when %s", async (_case, phase, breakIt) => {
      breakIt();
      const { exitCode, trace } = await runProbe();
      expect(exitCode).toBe(1);
      expect(parseStartupTrace(trace)).toMatchObject({
        ok: false,
        reason: `failed-startup-phase:${phase}`,
      });
      expect(trace).not.toContain("boom");
    });
  });
});
