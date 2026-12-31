import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Logger } from "electron-updater";
import { captureLog } from "../helpers/main-log.js";

const {
  mockAutoUpdater,
  mockNativeUpdater,
  mockExecFile,
  mockShowMessageBox,
  mockOpenExternal,
} = vi.hoisted(() => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const mockAutoUpdater = {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    logger: null as unknown,
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      listeners.set(event, handler);
      return mockAutoUpdater;
    }),
    checkForUpdates: vi.fn().mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: "1.0.0" },
      downloadPromise: null,
    }),
    quitAndInstall: vi.fn(),
    netSession: { closeAllConnections: vi.fn(async () => undefined) },
    _emit(event: string, ...args: unknown[]) {
      listeners.get(event)?.(...args);
    },
    _clearListeners() {
      listeners.clear();
    },
  };
  const nativeListeners = new Map<string, () => void>();
  const mockNativeUpdater = {
    on: vi.fn((event: string, handler: () => void) => {
      nativeListeners.set(event, handler);
    }),
    _emit(event: string) {
      nativeListeners.get(event)?.();
    },
    _clearListeners() {
      nativeListeners.clear();
    },
  };
  return {
    mockAutoUpdater,
    mockNativeUpdater,
    mockExecFile: vi.fn(),
    mockShowMessageBox: vi.fn().mockResolvedValue({ response: 0 }),
    mockOpenExternal: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("electron", () => ({
  autoUpdater: mockNativeUpdater,
  app: {
    isPackaged: true,
    getVersion: vi.fn().mockReturnValue("1.0.0"),
    getPath: vi.fn().mockReturnValue("/Applications/GogMeet.app/Contents/MacOS/GogMeet"),
    quit: vi.fn(),
    dock: { hide: vi.fn(), show: vi.fn() },
    setAboutPanelOptions: vi.fn(),
    whenReady: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    showAboutPanel: vi.fn(),
    getAppPath: vi.fn().mockReturnValue("/tmp/test"),
    commandLine: { appendSwitch: vi.fn() },
  },
  dialog: {
    showMessageBox: mockShowMessageBox,
  },
  shell: {
    openExternal: mockOpenExternal,
  },
}));

vi.mock("node:child_process", () => ({ execFile: mockExecFile }));

vi.mock("electron-updater", () => ({
  autoUpdater: mockAutoUpdater,
}));

vi.mock("../../src/main/platform/os.js", () => ({
  isDarwin: vi.fn(() => false),
  isWin32: vi.fn(() => true),
}));

vi.mock("../../src/main/utils/packageInfo.js", () => ({
  getPackageInfo: vi.fn(() => ({
    name: "gogmeet",
    productName: "GogMeet",
    version: "1.0.0",
    description: "test",
    repository: "https://github.com/iWorkforces/GogMeet",
    homepage: "https://github.com/iWorkforces/GogMeet",
    author: "test",
  })),
}));

vi.mock("../../src/main/windows/update-window.js", () => ({
  presentUpdateDialog: vi.fn().mockResolvedValue({ response: 0 }),
  beginUpdateDialogSession: vi.fn(),
  isUpdateSessionDismissed: vi.fn(() => false),
  destroyUpdateWindow: vi.fn(),
  isUpdateDialogOpen: vi.fn(() => false),
}));

import {
  initAutoUpdater,
  isPortableInstall,
  checkForUpdatesManual,
  getUpdaterAvailability,
  getUpdaterUiState,
  getUpdaterMenuPresentation,
  getInstallModeForTests,
  macAppBundlePathFromExe,
  parseMacDeveloperIdFromCodesignDvv,
  releasesUrl,
  CANONICAL_RELEASES_URL,
  LIBRARY_REPORTS,
  getUpdateInstallPolicy,
  _resetAutoUpdaterForTests,
  _setAutoUpdaterTestHooks,
  setUpdaterUiStateListener,
} from "../../src/main/system/auto-updater.js";
import { isDarwin, isWin32 } from "../../src/main/platform/os.js";
import { getPackageInfo } from "../../src/main/utils/packageInfo.js";
import {
  beginUpdateDialogSession,
  isUpdateSessionDismissed,
} from "../../src/main/windows/update-window.js";
import { isUpdateInstalling } from "../../src/main/windows/update-install.js";

describe("isPortableInstall", () => {
  const keys = [
    "PORTABLE_EXECUTABLE_DIR",
    "PORTABLE_EXECUTABLE_FILE",
    "GOGMEET_PORTABLE",
  ] as const;

  afterEach(() => {
    for (const k of keys) {
      delete process.env[k];
    }
  });

  it("is false when portable env vars are unset (NSIS-style)", () => {
    for (const k of keys) {
      delete process.env[k];
    }
    expect(isPortableInstall()).toBe(false);
  });

  it("is true when PORTABLE_EXECUTABLE_DIR is set", () => {
    process.env["PORTABLE_EXECUTABLE_DIR"] = "C:\\GogMeet";
    expect(isPortableInstall()).toBe(true);
  });

  it("is true when PORTABLE_EXECUTABLE_FILE is set", () => {
    process.env["PORTABLE_EXECUTABLE_FILE"] = "C:\\GogMeet\\GogMeet.exe";
    expect(isPortableInstall()).toBe(true);
  });

  it("is true when GOGMEET_PORTABLE=1", () => {
    process.env["GOGMEET_PORTABLE"] = "1";
    expect(isPortableInstall()).toBe(true);
  });
});

describe("macAppBundlePathFromExe / parseMacDeveloperIdFromCodesignDvv", () => {
  it("resolves .app bundle from Contents/MacOS/exe", () => {
    expect(
      macAppBundlePathFromExe("/Applications/GogMeet.app/Contents/MacOS/GogMeet"),
    ).toBe("/Applications/GogMeet.app");
  });

  it("returns null when path is not under .app", () => {
    expect(macAppBundlePathFromExe("/usr/local/bin/gogmeet")).toBeNull();
  });

  it("accepts Developer ID Application authority", () => {
    expect(
      parseMacDeveloperIdFromCodesignDvv(
        "Authority=Developer ID Application: Example Org (TEAMID)\nTeamIdentifier=TEAMID\n",
      ),
    ).toBe(true);
  });

  it("rejects ad-hoc signatures", () => {
    expect(parseMacDeveloperIdFromCodesignDvv("Signature=adhoc\nflags=0x2(adhoc)\n")).toBe(
      false,
    );
  });

  it("rejects bare verify-style output without Developer ID", () => {
    expect(parseMacDeveloperIdFromCodesignDvv("Authority=Apple Development: Foo\n")).toBe(
      false,
    );
  });
});

describe("releasesUrl", () => {
  it("uses package repository when iWorkforces host/path match", () => {
    expect(releasesUrl()).toBe("https://github.com/iWorkforces/GogMeet/releases");
  });

  it("falls back to canonical constant", () => {
    expect(CANONICAL_RELEASES_URL).toContain("iWorkforces/GogMeet/releases");
  });
});

describe("initAutoUpdater", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockAutoUpdater.autoDownload = false;
    mockAutoUpdater.autoInstallOnAppQuit = false;
    mockAutoUpdater._clearListeners();
    delete process.env["PORTABLE_EXECUTABLE_DIR"];
    delete process.env["PORTABLE_EXECUTABLE_FILE"];
    delete process.env["GOGMEET_PORTABLE"];
    delete process.env["GOGMEET_UNSIGNED"];
    _resetAutoUpdaterForTests();
    _setAutoUpdaterTestHooks({
      showMessageBox: mockShowMessageBox,
      openExternal: mockOpenExternal,
    });
    vi.mocked(isDarwin).mockReturnValue(false);
    vi.mocked(isWin32).mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env["PORTABLE_EXECUTABLE_DIR"];
    delete process.env["PORTABLE_EXECUTABLE_FILE"];
    delete process.env["GOGMEET_PORTABLE"];
    delete process.env["GOGMEET_UNSIGNED"];
    _resetAutoUpdaterForTests();
  });

  it("returns early when app is not packaged", async () => {
    const electron = await import("electron");
    Object.defineProperty(electron.app, "isPackaged", { value: false, writable: true });

    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(5000);

    expect(mockAutoUpdater.on).not.toHaveBeenCalled();
    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();

    Object.defineProperty(electron.app, "isPackaged", { value: true, writable: true });
  });

  it("skips updates for portable installs", async () => {
    process.env["PORTABLE_EXECUTABLE_DIR"] = "C:\\portable";
    const lines = captureLog();
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(5000);
    expect(mockAutoUpdater.on).not.toHaveBeenCalled();
    expect(lines).toEqual(["[info] (updater) updates-disabled reason=portable"]);
  });

  it("configures full install mode on Windows and checks after 5s", async () => {
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(5000);

    expect(mockAutoUpdater.autoDownload).toBe(true);
    expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(true);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledOnce();
    expect(getInstallModeForTests()).toBe("full");
  });

  it("registers event listeners once across double init", async () => {
    initAutoUpdater();
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(5000);

    expect(mockAutoUpdater.on.mock.calls.filter((c) => c[0] === "error")).toHaveLength(1);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledOnce();
  });

  it("logs update events without dialog when no user session", async () => {
    const lines = captureLog();
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(5000);

    mockAutoUpdater._emit("update-available", { version: "2.0.0" });
    mockAutoUpdater._emit("update-downloaded", { version: "2.0.0" });
    mockAutoUpdater._emit("update-not-available", { version: "latest <b>" });
    mockAutoUpdater._emit("error", new Error("404 https://github.com/secret/latest.yml"));

    expect(lines).toEqual([
      "[info] (updater) configured part=full",
      "[info] (updater) update-available version=2.0.0",
      "[info] (updater) update-downloaded version=2.0.0",
      "[info] (updater) no-update",
      "[warn] (updater) update-failed error=Error message=[redacted]",
    ]);
    expect(mockShowMessageBox).not.toHaveBeenCalled();
    expect(getUpdaterUiState()).toBe("ready-to-install");
  });

  it("keeps our word for what electron-updater reports, never its own text", async () => {
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(5000);
    const lines = captureLog();
    const { info, warn, error } = mockAutoUpdater.logger.As<Required<Logger>>();

    info("Checking for update");
    info("Found version 2.0.0 (url: https://github.com/secret/GogMeet-2.0.0.exe)");
    info("Staging percentage: 0.5, percentage: 0.1, user id: 7f3c-secret");
    info("New version 2.0.0 has been downloaded to C:\\Users\\jane\\pending\\GogMeet.exe");
    error("Error: net::ERR_FAILED\n    at C:\\Users\\jane\\app.asar\\main.js:1:1");
    expect(lines).toEqual([]);

    error("Cannot download differentially, fallback to full download: Error: https://secret");
    warn("sha512 checksum mismatch after full download of C:\\Users\\jane\\GogMeet.exe: broken");
    warn("Sign verification failed, installer signed with incorrect certificate: jane");
    warn("Cannot execute ConvertTo-Json: jane. Ignoring signature validation due to unsupported");
    info('Cannot run installer: error code: EACCES, error message: "spawn C:\\Users\\jane"');
    info("Auto install update on quit");
    expect(lines).toEqual([
      "[error] (updater) library-report reason=differential-download-failed",
      "[warn] (updater) library-report reason=checksum-mismatch",
      "[warn] (updater) library-report reason=signature-wrong",
      "[warn] (updater) library-report reason=signature-not-checked",
      "[info] (updater) library-report reason=installer-not-started",
      "[info] (updater) library-report reason=installing-on-quit",
    ]);
  });

  it("looks for words that the installed electron-updater still uses", async () => {
    const folder = dirname(createRequire(import.meta.url).resolve("electron-updater"));
    const files = (await readdir(folder)).filter((name) => name.endsWith(".js"));
    const sources = await Promise.all(files.map((name) => readFile(join(folder, name), "utf8")));
    const library = sources.join("\n");
    for (const [, words] of LIBRARY_REPORTS) expect(library).toContain(words);
  });

  it("skips background check when manual session is active", async () => {    let resolveCheck: (v: unknown) => void = () => {};
    mockAutoUpdater.checkForUpdates.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        }),
    );

    // Start manual first (holds gate)
    const manual = checkForUpdatesManual();
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(5000);

    // Manual already called check; background must not add another
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    resolveCheck({
      isUpdateAvailable: false,
      updateInfo: { version: "1.0.0" },
      downloadPromise: null,
    });
    await manual;
  });
});

describe("getUpdaterAvailability / menu presentation", () => {
  beforeEach(async () => {
    _resetAutoUpdaterForTests();
    delete process.env["PORTABLE_EXECUTABLE_DIR"];
    const electron = await import("electron");
    Object.defineProperty(electron.app, "isPackaged", { value: true, writable: true });
  });

  it("reports ready for packaged non-portable", () => {
    expect(getUpdaterAvailability()).toEqual({ kind: "ready" });
    expect(getUpdaterMenuPresentation()).toEqual({
      label: "Check for Updates…",
      enabled: true,
    });
  });

  it("reports portable", () => {
    process.env["PORTABLE_EXECUTABLE_DIR"] = "C:\\p";
    expect(getUpdaterAvailability()).toEqual({ kind: "portable" });
    delete process.env["PORTABLE_EXECUTABLE_DIR"];
  });

  it("reports unpackaged", async () => {
    const electron = await import("electron");
    Object.defineProperty(electron.app, "isPackaged", { value: false, writable: true });
    expect(getUpdaterAvailability()).toEqual({ kind: "unpackaged" });
    Object.defineProperty(electron.app, "isPackaged", { value: true, writable: true });
  });
});

describe("checkForUpdatesManual", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockAutoUpdater.autoDownload = true;
    mockAutoUpdater.autoInstallOnAppQuit = true;
    mockAutoUpdater._clearListeners();
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: "1.0.0" },
      downloadPromise: null,
    });
    mockShowMessageBox.mockResolvedValue({ response: 0 });
    delete process.env["PORTABLE_EXECUTABLE_DIR"];
    delete process.env["PORTABLE_EXECUTABLE_FILE"];
    delete process.env["GOGMEET_PORTABLE"];
    delete process.env["GOGMEET_UNSIGNED"];
    _resetAutoUpdaterForTests();
    _setAutoUpdaterTestHooks({
      showMessageBox: mockShowMessageBox,
      openExternal: mockOpenExternal,
      isMacInstallEligible: async () => true,
    });
    vi.mocked(isDarwin).mockReturnValue(false);
    vi.mocked(isWin32).mockReturnValue(true);
    const electron = await import("electron");
    Object.defineProperty(electron.app, "isPackaged", { value: true, writable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    _resetAutoUpdaterForTests();
  });

  it("shows unpackaged dialog without calling checkForUpdates", async () => {
    const electron = await import("electron");
    Object.defineProperty(electron.app, "isPackaged", { value: false, writable: true });

    await checkForUpdatesManual();

    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(mockShowMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("packaged"),
      }),
    );
    Object.defineProperty(electron.app, "isPackaged", { value: true, writable: true });
  });

  it("shows portable dialog and can open releases", async () => {
    process.env["PORTABLE_EXECUTABLE_DIR"] = "C:\\portable";
    mockShowMessageBox.mockResolvedValue({ response: 0 });

    await checkForUpdatesManual();

    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(mockOpenExternal).toHaveBeenCalledWith(
      "https://github.com/iWorkforces/GogMeet/releases",
    );
    delete process.env["PORTABLE_EXECUTABLE_DIR"];
  });

  it("shows up-to-date dialog when no update available", async () => {
    await checkForUpdatesManual();

    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalled();
    expect(mockShowMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("up to date"),
      }),
    );
    expect(getUpdaterUiState()).toBe("idle");
  });

  it("downloads update and offers Restart Now", async () => {
    let resolveDownload!: () => void;
    const downloadPromise = new Promise<string[]>((resolve) => {
      resolveDownload = () => resolve(["/tmp/update.exe"]);
    });
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: "2.0.0" },
      downloadPromise,
    });
    mockShowMessageBox.mockResolvedValue({ response: 0 }); // Restart Now

    const manual = checkForUpdatesManual();
    // Wait until download await is active
    await vi.waitFor(() => {
      expect(getUpdaterUiState()).toBe("downloading");
    });

    mockAutoUpdater._emit("update-downloaded", { version: "2.0.0" });
    resolveDownload();
    await manual;

    expect(mockShowMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("2.0.0"),
        buttons: expect.arrayContaining(["Restart Now", "Later"]),
      }),
    );
    expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
  });

  it("Later leaves ready-to-install; second click re-offers without re-check", async () => {
    let resolveDownload!: () => void;
    const downloadPromise = new Promise<string[]>((resolve) => {
      resolveDownload = () => resolve(["/tmp/update.exe"]);
    });
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: "2.0.0" },
      downloadPromise,
    });
    mockShowMessageBox.mockResolvedValue({ response: 1 }); // Later

    const manual = checkForUpdatesManual();
    await vi.waitFor(() => {
      expect(getUpdaterUiState()).toBe("downloading");
    });
    mockAutoUpdater._emit("update-downloaded", { version: "2.0.0" });
    resolveDownload();
    await manual;

    expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();
    expect(getUpdaterUiState()).toBe("ready-to-install");
    expect(getUpdaterMenuPresentation().label).toBe("Restart to Update…");

    mockAutoUpdater.checkForUpdates.mockClear();
    mockShowMessageBox.mockResolvedValue({ response: 1 }); // Later again
    await checkForUpdatesManual();
    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(mockShowMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        buttons: expect.arrayContaining(["Restart Now", "Later"]),
      }),
    );
  });

  it("no-ops concurrent manual while checking", async () => {
    let resolveCheck!: (v: unknown) => void;
    mockAutoUpdater.checkForUpdates.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        }),
    );

    const first = checkForUpdatesManual();
    // Wait until the in-flight check has actually started (after checking dialog).
    await vi.waitFor(() => {
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    });
    expect(getUpdaterMenuPresentation().enabled).toBe(false);

    await checkForUpdatesManual(); // should no-op
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    resolveCheck({
      isUpdateAvailable: false,
      updateInfo: { version: "1.0.0" },
      downloadPromise: null,
    });
    await first;
  });

  it("feed-only mac (not Developer ID) opens Releases without quitAndInstall", async () => {
    vi.mocked(isDarwin).mockReturnValue(true);
    vi.mocked(isWin32).mockReturnValue(false);
    _setAutoUpdaterTestHooks({
      showMessageBox: mockShowMessageBox,
      openExternal: mockOpenExternal,
      isMacInstallEligible: async () => false,
    });
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: "2.0.0" },
      downloadPromise: null,
    });
    mockShowMessageBox.mockResolvedValue({ response: 0 });

    await checkForUpdatesManual();

    expect(getInstallModeForTests()).toBe("feed-only");
    expect(mockAutoUpdater.autoDownload).toBe(false);
    expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(mockShowMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("2.0.0"),
        detail: expect.stringContaining("Automatic install isn’t available"),
      }),
    );
    expect(mockOpenExternal).toHaveBeenCalled();
    expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  it("mac Developer ID uses full download path", async () => {
    vi.mocked(isDarwin).mockReturnValue(true);
    vi.mocked(isWin32).mockReturnValue(false);
    _setAutoUpdaterTestHooks({
      showMessageBox: mockShowMessageBox,
      openExternal: mockOpenExternal,
      isMacInstallEligible: async () => true,
    });
    let resolveDownload!: () => void;
    const downloadPromise = new Promise<string[]>((resolve) => {
      resolveDownload = () => resolve(["/tmp/update.zip"]);
    });
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: "2.0.0" },
      downloadPromise,
    });
    mockShowMessageBox.mockResolvedValue({ response: 0 });

    const manual = checkForUpdatesManual();
    await vi.waitFor(() => {
      expect(getInstallModeForTests()).toBe("full");
    });
    mockAutoUpdater._emit("update-downloaded", { version: "2.0.0" });
    resolveDownload();
    await manual;

    expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalled();
  });

  it("shows single error dialog when check rejects (event + promise)", async () => {
    mockAutoUpdater.checkForUpdates.mockImplementation(async () => {
      mockAutoUpdater._emit("error", new Error("network down"));
      throw new Error("network down");
    });

    await checkForUpdatesManual();

    // May be 1 dialog from event or catch (userErrorDialogShown de-dupes)
    const errorDialogs = mockShowMessageBox.mock.calls.filter((c) =>
      String(c[0]?.message ?? "").includes("Couldn’t"),
    );
    expect(errorDialogs.length).toBe(1);
    expect(getUpdaterUiState()).toBe("idle");
  });

  it("GOGMEET_UNSIGNED overrides Windows signature verify when packaged", async () => {
    process.env["GOGMEET_UNSIGNED"] = "1";
    const nsis = mockAutoUpdater as unknown as {
      verifyUpdateCodeSignature?: unknown;
    };
    await checkForUpdatesManual(); // ensureConfigured
    expect(typeof nsis.verifyUpdateCodeSignature).toBe("function");
    delete process.env["GOGMEET_UNSIGNED"];
  });

  it("notifies ui listener when state changes", async () => {
    const listener = vi.fn();
    setUpdaterUiStateListener(listener);
    await checkForUpdatesManual(); // up to date
    expect(listener).toHaveBeenCalled();
  });

  it("downloadPromise reject shows download error dialog", async () => {
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: "2.0.0" },
      downloadPromise: Promise.reject(new Error("disk full")),
    });

    await checkForUpdatesManual();

    expect(mockShowMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("Couldn’t download"),
      }),
    );
  });

  it("null checkForUpdates result shows unavailable dialog", async () => {
    mockAutoUpdater.checkForUpdates.mockResolvedValue(null);

    await checkForUpdatesManual();

    expect(mockShowMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("not available"),
      }),
    );
  });

  it("full mode without downloadPromise falls back to Open Releases", async () => {
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: "3.0.0" },
      downloadPromise: null,
    });
    mockShowMessageBox.mockResolvedValue({ response: 0 });

    await checkForUpdatesManual();

    expect(mockShowMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("3.0.0"),
        detail: expect.stringContaining("GitHub Releases"),
      }),
    );
    expect(mockOpenExternal).toHaveBeenCalled();
  });

  it("quitAndInstall throw shows install-failed dialog", async () => {
    let resolveDownload!: () => void;
    const downloadPromise = new Promise<string[]>((resolve) => {
      resolveDownload = () => resolve(["/tmp/update.exe"]);
    });
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: "2.1.0" },
      downloadPromise,
    });
    mockAutoUpdater.quitAndInstall.mockImplementation(() => {
      throw new Error("install boom");
    });
    mockShowMessageBox.mockResolvedValue({ response: 0 }); // Restart Now, then Open Releases
    const lines = captureLog();

    const manual = checkForUpdatesManual();
    await vi.waitFor(() => {
      expect(getUpdaterUiState()).toBe("downloading");
    });
    mockAutoUpdater._emit("update-downloaded", { version: "2.1.0" });
    resolveDownload();
    await manual;

    expect(lines.at(-1)).toBe("[error] (updater) install-failed error=Error message=[redacted]");
    expect(mockShowMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("Couldn’t install"),
      }),
    );
  });

  it("feed-only up-to-date path", async () => {
    vi.mocked(isDarwin).mockReturnValue(true);
    vi.mocked(isWin32).mockReturnValue(false);
    _setAutoUpdaterTestHooks({
      showMessageBox: mockShowMessageBox,
      openExternal: mockOpenExternal,
      isMacInstallEligible: async () => false,
    });
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: "1.0.0" },
      downloadPromise: null,
    });

    await checkForUpdatesManual();

    expect(mockShowMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("up to date"),
      }),
    );
  });

  it("feed-only check error path", async () => {
    vi.mocked(isDarwin).mockReturnValue(true);
    vi.mocked(isWin32).mockReturnValue(false);
    _setAutoUpdaterTestHooks({
      showMessageBox: mockShowMessageBox,
      openExternal: mockOpenExternal,
      isMacInstallEligible: async () => false,
    });
    mockAutoUpdater.checkForUpdates.mockRejectedValue(new Error("feed down"));

    await checkForUpdatesManual();

    expect(mockShowMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("Couldn’t check"),
      }),
    );
  });

  it("background update-downloaded arms ready without dialog", async () => {
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(5000);
    mockAutoUpdater._emit("update-downloaded", { version: "9.9.9" });
    expect(getUpdaterUiState()).toBe("ready-to-install");
    // No user dialog from quiet background
    expect(mockShowMessageBox).not.toHaveBeenCalled();
  });

  it("getUpdateInstallPolicy returns portable when env set", async () => {
    process.env["PORTABLE_EXECUTABLE_DIR"] = "C:\\p";
    await expect(getUpdateInstallPolicy()).resolves.toEqual({ kind: "disabled-portable" });
    delete process.env["PORTABLE_EXECUTABLE_DIR"];
  });

  it("getUpdateInstallPolicy returns unpackaged when not packaged", async () => {
    const electron = await import("electron");
    Object.defineProperty(electron.app, "isPackaged", { value: false, writable: true });
    await expect(getUpdateInstallPolicy()).resolves.toEqual({ kind: "disabled-unpackaged" });
    Object.defineProperty(electron.app, "isPackaged", { value: true, writable: true });
  });

  it("releasesUrl falls back when repository is not iWorkforces", () => {
    vi.mocked(getPackageInfo).mockReturnValueOnce({
      name: "gogmeet",
      productName: "GogMeet",
      version: "1.0.0",
      description: "test",
      repository: "https://github.com/other-org/GogMeet",
      homepage: "https://github.com/other-org/GogMeet",
      author: "test",
    });
    expect(releasesUrl()).toBe(CANONICAL_RELEASES_URL);
  });

  it("ignores feed-only update-downloaded for install arming", async () => {
    vi.mocked(isDarwin).mockReturnValue(true);
    vi.mocked(isWin32).mockReturnValue(false);
    _setAutoUpdaterTestHooks({
      showMessageBox: mockShowMessageBox,
      openExternal: mockOpenExternal,
      isMacInstallEligible: async () => false,
    });
    // Configure via a no-update manual check
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: "1.0.0" },
      downloadPromise: null,
    });
    await checkForUpdatesManual();
    expect(getInstallModeForTests()).toBe("feed-only");

    mockAutoUpdater._emit("update-downloaded", { version: "2.0.0" });
    // Should not switch to ready-to-install under feed-only
    expect(getUpdaterUiState()).not.toBe("ready-to-install");
  });

  it("ui listener errors are swallowed", async () => {
    setUpdaterUiStateListener(() => {
      throw new Error("listener boom");
    });
    const lines = captureLog();
    await checkForUpdatesManual();
    expect(lines).toContain("[error] (updater) menu-update-failed error=Error message=[redacted]");
  });

  it("begins a fresh dialog session on every manual check", async () => {
    await checkForUpdatesManual();
    expect(beginUpdateDialogSession).toHaveBeenCalled();
  });

  it("up-to-date path is dismiss-only (no OK) after a checking phase", async () => {
    await checkForUpdatesManual();
    const calls = mockShowMessageBox.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(calls.some((o) => o["phase"] === "checking")).toBe(true);
    const result = calls.find((o) => String(o["message"] ?? "").includes("up to date"));
    expect(result).toBeDefined();
    expect(result?.["buttons"]).toEqual([]);
    expect(result?.["phase"]).toBe("result");
  });

  it("skips terminal dialog when session dismissed mid-check", async () => {
    vi.mocked(isUpdateSessionDismissed).mockReturnValue(true);
    mockShowMessageBox.mockClear();
    // beginUpdateDialogSession still runs, then showCheckingDialog, then early-outs
    mockAutoUpdater.checkForUpdates.mockClear();
    await checkForUpdatesManual();
    // Checking presentation may still run; result "up to date" must not.
    const resultDialogs = mockShowMessageBox.mock.calls.filter((c) =>
      String((c[0] as { message?: string }).message ?? "").includes("up to date"),
    );
    expect(resultDialogs.length).toBe(0);
    expect(getUpdaterUiState()).toBe("idle");
    expect(getUpdaterMenuPresentation().enabled).toBe(true);
    vi.mocked(isUpdateSessionDismissed).mockReturnValue(false);
  });

  it("portable dismiss (cancelId beyond button) does not open Releases", async () => {
    process.env["PORTABLE_EXECUTABLE_DIR"] = "C:\\portable";
    mockShowMessageBox.mockImplementation(async (opts: { cancelId?: number; buttons?: string[] }) => {
      expect(opts.buttons).toEqual(["Open Releases"]);
      expect(opts.cancelId).toBe(1);
      return { response: 1 }; // Escape / dismiss
    });
    mockOpenExternal.mockClear();
    await checkForUpdatesManual();
    expect(mockOpenExternal).not.toHaveBeenCalled();
    delete process.env["PORTABLE_EXECUTABLE_DIR"];
  });

  it("ready-to-install re-offer still shows after a prior dismissed session", async () => {
    // Arm ready state via download path first
    let resolveDownload!: () => void;
    const downloadPromise = new Promise<string[]>((resolve) => {
      resolveDownload = () => resolve(["/tmp/update.exe"]);
    });
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: "2.0.0" },
      downloadPromise,
    });
    mockShowMessageBox.mockResolvedValue({ response: 1 }); // Later

    const first = checkForUpdatesManual();
    await vi.waitFor(() => {
      expect(getUpdaterUiState()).toBe("downloading");
    });
    mockAutoUpdater._emit("update-downloaded", { version: "2.0.0" });
    resolveDownload();
    await first;
    expect(getUpdaterUiState()).toBe("ready-to-install");

    // Simulate sticky dismiss from a previous bug, then re-offer must still dialog
    vi.mocked(isUpdateSessionDismissed).mockReturnValue(true);
    mockShowMessageBox.mockClear();
    mockShowMessageBox.mockResolvedValue({ response: 1 });
    // beginUpdateDialogSession is called at entry — mock it to clear dismiss flag
    vi.mocked(beginUpdateDialogSession).mockImplementation(() => {
      vi.mocked(isUpdateSessionDismissed).mockReturnValue(false);
    });
    mockAutoUpdater.checkForUpdates.mockClear();
    await checkForUpdatesManual();
    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(mockShowMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        buttons: expect.arrayContaining(["Restart Now", "Later"]),
      }),
    );
    vi.mocked(isUpdateSessionDismissed).mockReturnValue(false);
    vi.mocked(beginUpdateDialogSession).mockImplementation(() => undefined);
  });

  it("dismiss during download arms ready without result dialog and clears session", async () => {
    let resolveDownload!: () => void;
    const downloadPromise = new Promise<string[]>((resolve) => {
      resolveDownload = () => resolve(["/tmp/update.exe"]);
    });
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: "2.5.0" },
      downloadPromise,
    });

    let dismissed = false;
    vi.mocked(isUpdateSessionDismissed).mockImplementation(() => dismissed);
    mockShowMessageBox.mockImplementation(async (opts: { phase?: string; message?: string }) => {
      if (opts.phase === "checking" && String(opts.message ?? "").includes("Downloading")) {
        dismissed = true; // user closes during download UI
      }
      return { response: -1 };
    });

    const manual = checkForUpdatesManual();
    await vi.waitFor(() => {
      expect(getUpdaterUiState()).toBe("downloading");
    });
    mockAutoUpdater._emit("update-downloaded", { version: "2.5.0" });
    resolveDownload();
    await manual;

    const restartDialogs = mockShowMessageBox.mock.calls.filter((c) =>
      String((c[0] as { message?: string }).message ?? "").includes("ready to install"),
    );
    expect(restartDialogs.length).toBe(0);
    expect(getUpdaterUiState()).toBe("ready-to-install");
    expect(getUpdaterMenuPresentation().enabled).toBe(true);
    vi.mocked(isUpdateSessionDismissed).mockReturnValue(false);
  });
});

describe("installing an update", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockAutoUpdater._clearListeners();
    mockNativeUpdater._clearListeners();
    mockAutoUpdater.quitAndInstall.mockReset();
    _resetAutoUpdaterForTests();
    _setAutoUpdaterTestHooks({
      // Restart Now on the ready dialog, plain dismissal on the failure dialog.
      showMessageBox: async (options) => ({
        response: options.buttons?.[0] === "Restart Now" ? 0 : 1,
      }),
      openExternal: mockOpenExternal,
      isMacInstallEligible: async () => true,
    });
    vi.mocked(isUpdateSessionDismissed).mockReturnValue(false);
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: "2.0.0" },
      downloadPromise: Promise.resolve(["/tmp/update.zip"]),
    });
  });

  afterEach(() => {
    _resetAutoUpdaterForTests();
  });

  /** electron-updater hands the install to the native updater, which announces it first. */
  function announceInstall(): void {
    mockNativeUpdater._emit("before-quit-for-update");
  }

  it("tells the windows once the native updater announces it, without shutting down", async () => {
    let installingInsideQuit = false;
    mockAutoUpdater.quitAndInstall.mockImplementation(() => {
      announceInstall();
      installingInsideQuit = isUpdateInstalling();
    });
    await checkForUpdatesManual();

    expect(installingInsideQuit).toBe(true);
    expect(isUpdateInstalling()).toBe(true);
    expect(
      mockNativeUpdater.on.mock.calls.filter(([event]) => event === "before-quit-for-update"),
    ).toHaveLength(1);
  });

  it("is not installing after Later", async () => {
    _setAutoUpdaterTestHooks({ showMessageBox: async () => ({ response: 1 }) });
    await checkForUpdatesManual();
    expect(getUpdaterUiState()).toBe("ready-to-install");
    expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();
    expect(isUpdateInstalling()).toBe(false);
  });

  it("goes back to hiding windows when quitAndInstall throws, and can try again", async () => {
    mockAutoUpdater.quitAndInstall.mockImplementationOnce(() => {
      announceInstall();
      throw new Error("install boom");
    });
    await checkForUpdatesManual();
    expect(isUpdateInstalling()).toBe(false);
    expect(getUpdaterUiState()).toBe("ready-to-install");

    mockAutoUpdater.quitAndInstall.mockImplementationOnce(announceInstall);
    await checkForUpdatesManual();
    expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledTimes(2);
    expect(isUpdateInstalling()).toBe(true);
  });

  it("goes back to hiding windows when an update error follows, and can try again", async () => {
    mockAutoUpdater.quitAndInstall.mockImplementation(announceInstall);
    await checkForUpdatesManual();
    mockAutoUpdater._emit("error", new Error("could not swap the app"));
    expect(isUpdateInstalling()).toBe(false);
    expect(getUpdaterUiState()).toBe("ready-to-install");

    await checkForUpdatesManual();
    expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledTimes(2);
    expect(isUpdateInstalling()).toBe(true);
  });
});

describe("update deadlines", () => {
  const CHECK_LIMIT_MS = 60_000;
  const STALL_LIMIT_MS = 120_000;
  /** Titles of every dialog the user got, in order. */
  let dialogs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockAutoUpdater._clearListeners();
    mockAutoUpdater.checkForUpdates.mockReset();
    mockAutoUpdater.netSession.closeAllConnections.mockReset().mockResolvedValue(undefined);
    vi.mocked(isUpdateSessionDismissed).mockReturnValue(false);
    vi.mocked(isDarwin).mockReturnValue(false);
    vi.mocked(isWin32).mockReturnValue(true);
    _resetAutoUpdaterForTests();
    dialogs = [];
    _setAutoUpdaterTestHooks({
      showMessageBox: async (options) => {
        dialogs.push(options.message);
        return { response: 1 };
      },
      openExternal: mockOpenExternal,
    });
  });

  afterEach(() => {
    _resetAutoUpdaterForTests();
    vi.useRealTimers();
  });

  /** A request electron-updater keeps until the test settles it. */
  function pendingCheck(): PromiseWithResolvers<unknown> {
    const request = Promise.withResolvers<unknown>();
    mockAutoUpdater.checkForUpdates.mockReturnValueOnce(request.promise);
    return request;
  }

  /** An available update whose download runs until the test settles it. */
  function pendingDownload(): {
    download: PromiseWithResolvers<string[]>;
    cancel: ReturnType<typeof vi.fn>;
  } {
    const download = Promise.withResolvers<string[]>();
    const cancel = vi.fn();
    mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: true,
      updateInfo: { version: "2.0.0" },
      downloadPromise: download.promise,
      cancellationToken: { cancel },
    });
    return { download, cancel };
  }

  function progress(percent: number): void {
    mockAutoUpdater._emit("download-progress", { percent, transferred: percent, total: 100 });
  }

  async function backgroundCheck(): Promise<void> {
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(5_000);
  }

  it("ends a check that never settles with one message and a usable menu item", async () => {
    pendingCheck();
    const manual = checkForUpdatesManual();
    await vi.advanceTimersByTimeAsync(CHECK_LIMIT_MS - 1);
    expect(dialogs).toEqual(["Checking for Updates…"]);
    expect(getUpdaterMenuPresentation().enabled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await manual;
    expect(dialogs).toEqual(["Checking for Updates…", "The update check timed out"]);
    expect(getUpdaterMenuPresentation()).toEqual({ label: "Check for Updates…", enabled: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts no second check while the old request is pending, and ignores its late result", async () => {
    const old = pendingCheck();
    const manual = checkForUpdatesManual();
    await vi.advanceTimersByTimeAsync(CHECK_LIMIT_MS);
    await manual;
    // A result built from now on must not start a download nobody is told about.
    expect(mockAutoUpdater.autoDownload).toBe(false);

    dialogs = [];
    await checkForUpdatesManual();
    expect(dialogs.at(-1)).toBe("Still waiting for the last update request");
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    dialogs = [];
    mockAutoUpdater._emit("update-available", { version: "2.0.0" });
    old.resolve({
      isUpdateAvailable: true,
      updateInfo: { version: "2.0.0" },
      downloadPromise: null,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(dialogs).toEqual([]);
    expect(getUpdaterUiState()).toBe("idle");

    mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: false,
      updateInfo: { version: "1.0.0" },
      downloadPromise: null,
    });
    await checkForUpdatesManual();
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(mockAutoUpdater.autoDownload).toBe(true);
    expect(dialogs.at(-1)).toBe("GogMeet is up to date (v1.0.0)");
  });

  it("reports a timed-out check once although closing its connection makes it fail", async () => {
    const old = pendingCheck();
    mockAutoUpdater.netSession.closeAllConnections.mockImplementation(async () => {
      mockAutoUpdater._emit("error", new Error("net::ERR_ABORTED"));
      old.reject(new Error("net::ERR_ABORTED"));
    });
    const manual = checkForUpdatesManual();
    await vi.advanceTimersByTimeAsync(CHECK_LIMIT_MS);
    await manual;
    expect(dialogs).toEqual(["Checking for Updates…", "The update check timed out"]);
    expect(getUpdaterUiState()).toBe("idle");
  });

  it("frees the menu without a message when the user already closed the checking window", async () => {
    pendingCheck();
    const manual = checkForUpdatesManual();
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(isUpdateSessionDismissed).mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(CHECK_LIMIT_MS);
    await manual;
    expect(dialogs).toEqual(["Checking for Updates…"]);
    expect(getUpdaterMenuPresentation()).toEqual({ label: "Check for Updates…", enabled: true });
  });

  it("cancels a download that stalls halfway and reports it once", async () => {
    const { download, cancel } = pendingDownload();
    const manual = checkForUpdatesManual();
    await vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1);
    progress(50);
    await vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1);
    expect(cancel).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await manual;
    expect(cancel).toHaveBeenCalledOnce();
    expect(dialogs).toEqual([
      "Checking for Updates…",
      "Downloading v2.0.0…",
      "The update download stalled",
    ]);
    expect(getUpdaterMenuPresentation()).toEqual({ label: "Check for Updates…", enabled: true });

    // The cancelled download still holds the library until it settles.
    await checkForUpdatesManual();
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    mockAutoUpdater._emit("update-downloaded", { version: "2.0.0" });
    download.reject(new Error("cancelled"));
    await vi.advanceTimersByTimeAsync(0);
    expect(getUpdaterUiState()).toBe("idle");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets a slow download that keeps moving run to completion", async () => {
    const { download, cancel } = pendingDownload();
    const manual = checkForUpdatesManual();
    for (let percent = 1; percent <= 60; percent += 1) {
      await vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1);
      progress(percent);
    }
    mockAutoUpdater._emit("update-downloaded", { version: "2.0.0" });
    // Handing the file to the installer is no longer a matter of received bytes.
    await vi.advanceTimersByTimeAsync(STALL_LIMIT_MS);
    download.resolve(["/tmp/update.exe"]);
    await manual;
    expect(cancel).not.toHaveBeenCalled();
    expect(dialogs.at(-1)).toBe("Version 2.0.0 is ready to install");
    expect(getUpdaterUiState()).toBe("ready-to-install");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up on a background check quietly and leaves room for a manual one", async () => {
    const old = pendingCheck();
    mockAutoUpdater.netSession.closeAllConnections.mockImplementation(async () => {
      old.reject(new Error("net::ERR_ABORTED"));
    });
    await backgroundCheck();
    await vi.advanceTimersByTimeAsync(CHECK_LIMIT_MS);
    expect(dialogs).toEqual([]);
    expect(getUpdaterMenuPresentation()).toEqual({ label: "Check for Updates…", enabled: true });

    mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: false,
      updateInfo: { version: "1.0.0" },
      downloadPromise: null,
    });
    await checkForUpdatesManual();
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(dialogs.at(-1)).toBe("GogMeet is up to date (v1.0.0)");
  });

  it("cancels a stalled background download quietly", async () => {
    const { cancel } = pendingDownload();
    await backgroundCheck();
    await vi.advanceTimersByTimeAsync(STALL_LIMIT_MS);
    expect(cancel).toHaveBeenCalledOnce();
    expect(dialogs).toEqual([]);
    expect(getUpdaterUiState()).toBe("idle");
  });

  it("follows a background download from the menu instead of checking again", async () => {
    const { download } = pendingDownload();
    await backgroundCheck();
    const manual = checkForUpdatesManual();
    await vi.advanceTimersByTimeAsync(0);
    expect(dialogs).toEqual(["Downloading v2.0.0…"]);
    expect(getUpdaterMenuPresentation()).toEqual({ label: "Downloading Update…", enabled: false });

    mockAutoUpdater._emit("update-downloaded", { version: "2.0.0" });
    download.resolve(["/tmp/update.exe"]);
    await manual;
    expect(dialogs.at(-1)).toBe("Version 2.0.0 is ready to install");
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("drops its timers when the app quits", async () => {
    const { app } = await import("electron");
    pendingCheck();
    await backgroundCheck();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const beforeQuit = vi.mocked(app.on).mock.calls.find(
      ([event]) => event.As<string>() === "before-quit",
    )?.[1] as (() => void) | undefined;
    beforeQuit?.();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("update schedule", () => {
  const SECOND_MS = 1_000;
  const HOUR_MS = 3_600 * SECOND_MS;
  const DAY_MS = 24 * HOUR_MS;
  const FIRST_CHECK_MS = 5 * SECOND_MS;
  /** The app compares the clock this often, so a missed slot is noticed within it. */
  const TICK_MS = HOUR_MS / 4;
  const upToDate = {
    isUpdateAvailable: false,
    updateInfo: { version: "1.0.0" },
    downloadPromise: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockAutoUpdater._clearListeners();
    mockAutoUpdater.checkForUpdates.mockReset().mockResolvedValue(upToDate);
    mockExecFile.mockReset();
    vi.mocked(isUpdateSessionDismissed).mockReturnValue(false);
    vi.mocked(isDarwin).mockReturnValue(false);
    vi.mocked(isWin32).mockReturnValue(true);
    _resetAutoUpdaterForTests();
    _setAutoUpdaterTestHooks({
      showMessageBox: mockShowMessageBox,
      openExternal: mockOpenExternal,
    });
    mockShowMessageBox.mockReset().mockResolvedValue({ response: 1 });
  });

  afterEach(() => {
    delete process.env["PORTABLE_EXECUTABLE_DIR"];
    _resetAutoUpdaterForTests();
    vi.useRealTimers();
  });

  it("checks shortly after launch and then once a day", async () => {
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS - 1);
    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    for (const day of [1, 2, 3]) {
      await vi.advanceTimersByTimeAsync(DAY_MS - 1);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(day);
      await vi.advanceTimersByTimeAsync(1);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(day + 1);
    }
    expect(mockShowMessageBox).not.toHaveBeenCalled();
  });

  it("retries a failed check after an hour, not sooner, and only logs it", async () => {
    const lines = captureLog();
    for (let attempt = 0; attempt < 2; attempt++) {
      mockAutoUpdater.checkForUpdates.mockImplementationOnce(async () => {
        const offline = new Error("net::ERR_INTERNET_DISCONNECTED");
        mockAutoUpdater._emit("error", offline);
        throw offline;
      });
    }
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    await vi.advanceTimersByTimeAsync(HOUR_MS - 1);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);

    // The third one worked, so the daily interval is back.
    await vi.advanceTimersByTimeAsync(DAY_MS - 1);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
    const failure = 'error=Error message="net::ERR_INTERNET_DISCONNECTED"';
    const count = "failures=2 durationMs=7200000";
    expect(lines).toEqual([
      "[info] (updater) configured part=full",
      `[warn] (updater) update-failed ${failure}`,
      `[warn] (updater) background-check-failed ${failure}`,
      `[info] (updater) update-failure-ended ${failure} ${count}`,
      `[info] (updater) background-check-failure-ended ${failure} ${count}`,
    ]);
    expect(mockShowMessageBox).not.toHaveBeenCalled();
  });

  it("retries sooner when the background download fails", async () => {
    mockAutoUpdater.checkForUpdates.mockImplementationOnce(async () => ({
      isUpdateAvailable: true,
      updateInfo: { version: "2.0.0" },
      downloadPromise: Promise.reject(new Error("connection lost")),
    }));
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS + HOUR_MS);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it("checks once after a long sleep, however many slots were missed", async () => {
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    vi.setSystemTime(Date.now() + 10 * DAY_MS);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(DAY_MS - TICK_MS);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it("does not wait longer than a day after the clock was set back", async () => {
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    vi.setSystemTime(Date.now() - 300 * DAY_MS);
    await vi.advanceTimersByTimeAsync(DAY_MS + TICK_MS);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it("skips its slot while an update is downloading or ready", async () => {
    const download = Promise.withResolvers<string[]>();
    mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: true,
      updateInfo: { version: "2.0.0" },
      downloadPromise: download.promise,
    });
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    for (let minute = 0; minute < 25 * 60; minute += 1) {
      await vi.advanceTimersByTimeAsync(60 * SECOND_MS);
      mockAutoUpdater._emit("download-progress", { percent: 1, transferred: 1, total: 100 });
    }
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    mockAutoUpdater._emit("update-downloaded", { version: "2.0.0" });
    download.resolve(["/tmp/update.exe"]);
    await vi.advanceTimersByTimeAsync(3 * DAY_MS);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(getUpdaterUiState()).toBe("ready-to-install");
    expect(mockShowMessageBox).not.toHaveBeenCalled();
  });

  it("skips its slot while a manual session is open, then catches up", async () => {
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    const answer = Promise.withResolvers<{ response: number }>();
    // The first dialog says "checking"; the result dialog stays open until it is answered.
    mockShowMessageBox.mockResolvedValueOnce({ response: -1 }).mockReturnValueOnce(answer.promise);
    const manual = checkForUpdatesManual();
    await vi.advanceTimersByTimeAsync(2 * DAY_MS);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);

    answer.resolve({ response: 1 });
    await manual;
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it("sends one request when the schedule and the menu ask at the same moment", async () => {
    const request = Promise.withResolvers<unknown>();
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS + DAY_MS - 1);
    mockAutoUpdater.checkForUpdates.mockReturnValueOnce(request.promise);
    await vi.advanceTimersByTimeAsync(1);
    const manual = checkForUpdatesManual();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    request.resolve(upToDate);
    await manual;
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it("uses timers that do not keep the app alive", async () => {
    const setTimer = vi.spyOn(globalThis, "setTimeout");
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS + DAY_MS);
    expect(setTimer.mock.results.length).toBeGreaterThan(2);
    expect(setTimer.mock.results.map(({ value }) => value.hasRef())).not.toContain(true);
    setTimer.mockRestore();
  });

  it("makes no background request in a portable build", async () => {
    process.env["PORTABLE_EXECUTABLE_DIR"] = "C:\\portable";
    initAutoUpdater();
    await vi.advanceTimersByTimeAsync(3 * DAY_MS);
    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  describe("code signature", () => {
    type ExecCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void;
    const developerId = {
      stdout: "",
      stderr: "Authority=Developer ID Application: Example Org (TEAMID)\n",
    };

    beforeEach(() => {
      vi.mocked(isDarwin).mockReturnValue(true);
      vi.mocked(isWin32).mockReturnValue(false);
    });

    /** Answer the next codesign run with a result or a failure. */
    function nextCodesign(answer: { stdout: string; stderr: string } | Error): void {
      mockExecFile.mockImplementationOnce(
        (_bin: string, _args: string[], _options: object, done: ExecCallback) => {
          if (answer instanceof Error) done(answer);
          else done(null, answer);
        },
      );
    }

    it.each([
      ["a timeout", { killed: true, signal: "SIGTERM", code: null }],
      ["a launch error", { code: "EAGAIN" }],
    ])("asks again after %s instead of taking the app for unsigned", async (_name, details) => {
      nextCodesign(Object.assign(new Error("codesign gave no answer"), details));
      const lines = captureLog();
      initAutoUpdater();
      await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
      expect(lines[0]).toMatch(
        /^\[warn\] \(updater\) codesign-failed (signal=SIGTERM error=Error|error=Error code=EAGAIN) /,
      );
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      expect(getInstallModeForTests()).toBe("feed-only");
      expect(mockAutoUpdater.autoDownload).toBe(false);

      nextCodesign({ stdout: "", stderr: "" });
      nextCodesign(developerId);
      await vi.advanceTimersByTimeAsync(HOUR_MS);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(getInstallModeForTests()).toBe("full");
      expect(mockAutoUpdater.autoDownload).toBe(true);
      expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(true);
      expect(mockAutoUpdater.on.mock.calls.filter(([event]) => event === "error")).toHaveLength(1);

      // Now the answer is definite.
      await vi.advanceTimersByTimeAsync(DAY_MS);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
      expect(mockExecFile).toHaveBeenCalledTimes(3);
    });

    it("keeps a definite answer when a slower probe ends without one", async () => {
      const answers: ExecCallback[] = [];
      mockExecFile.mockImplementation(
        (_bin: string, _args: string[], _options: object, done: ExecCallback) => {
          answers.push(done);
        },
      );
      initAutoUpdater();
      await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
      const manual = checkForUpdatesManual();
      await vi.advanceTimersByTimeAsync(0);
      answers[1]!(null, { stdout: "", stderr: "" });
      await vi.advanceTimersByTimeAsync(0);
      answers[2]!(null, developerId);
      await manual;
      expect(getInstallModeForTests()).toBe("full");

      answers[0]!(Object.assign(new Error("timed out"), { killed: true, code: null }));
      await vi.advanceTimersByTimeAsync(0);
      expect(getInstallModeForTests()).toBe("full");
      expect(mockAutoUpdater.autoDownload).toBe(true);
    });

    it("asks again when only the signing identity could not be read", async () => {
      nextCodesign({ stdout: "", stderr: "" });
      nextCodesign(Object.assign(new Error("timed out"), { killed: true, code: null }));
      expect(await getUpdateInstallPolicy()).toEqual({ kind: "feed-only", unconfirmed: true });
      nextCodesign({ stdout: "", stderr: "" });
      nextCodesign(developerId);
      expect(await getUpdateInstallPolicy()).toEqual({ kind: "full" });
    });

    it.each([
      ["an unsigned app", [Object.assign(new Error("not signed at all"), { code: 1 })]],
      ["an ad-hoc signature", [{ stdout: "", stderr: "" }, { stdout: "", stderr: "Signature=adhoc\n" }]],
    ])("keeps the definite answer for %s", async (_name, answers) => {
      for (const answer of answers) nextCodesign(answer);
      initAutoUpdater();
      await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS + DAY_MS);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(mockExecFile).toHaveBeenCalledTimes(answers.length);
      expect(getInstallModeForTests()).toBe("feed-only");
      expect(mockAutoUpdater.autoDownload).toBe(false);
    });
  });
});
