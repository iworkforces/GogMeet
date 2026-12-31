import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureLog } from "../helpers/main-log.js";

const { platform } = vi.hoisted(() => ({ platform: { win32: false } }));

/** Where the portable launcher unpacks the app for one run. */
const UNPACKED = "C:\\Users\\me\\AppData\\Local\\Temp\\nsa1.tmp\\app\\GogMeet.exe";

vi.mock("../../src/main/platform/os.js", () => ({
  isWin32: () => platform.win32,
  isDarwin: () => !platform.win32,
}));

// Mock electron before importing auto-launch
vi.mock("electron", () => ({
  app: {
    getLoginItemSettings: vi.fn(),
    setLoginItemSettings: vi.fn(),
  },
}));

import {
  getAutoLaunchStatus,
  setAutoLaunch,
  syncAutoLaunch,
} from "../../src/main/system/auto-launch.js";

describe("auto-launch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("getAutoLaunchStatus", () => {
    it("returns true when login item is enabled", async () => {
      const { app } = await import("electron");
      vi.mocked(app.getLoginItemSettings).mockReturnValue({
        openAtLogin: true,
      } as never);

      const result = getAutoLaunchStatus();
      expect(result).toBe(true);
      expect(app.getLoginItemSettings).toHaveBeenCalledTimes(1);
    });

    it("returns false when login item is disabled", async () => {
      const { app } = await import("electron");
      vi.mocked(app.getLoginItemSettings).mockReturnValue({
        openAtLogin: false,
      } as never);

      const result = getAutoLaunchStatus();
      expect(result).toBe(false);
    });

    it("returns false when getLoginItemSettings throws", async () => {
      const { app } = await import("electron");
      vi.mocked(app.getLoginItemSettings).mockImplementation(() => {
        throw new Error("Platform not supported");
      });

      const result = getAutoLaunchStatus();
      expect(result).toBe(false);
    });
  });

  describe("syncAutoLaunch", () => {
    it("calls setAutoLaunch when state differs", async () => {
      const { app } = await import("electron");
      // Current status is false, we want to enable (true)
      vi.mocked(app.getLoginItemSettings).mockReturnValue({
        openAtLogin: false,
      } as never);

      syncAutoLaunch(true);

      expect(app.setLoginItemSettings).toHaveBeenCalledWith({
        openAtLogin: true,
      });
    });

    it("is a no-op when state already matches", async () => {
      const { app } = await import("electron");
      // Current status is true, we want to set to true (no change)
      vi.mocked(app.getLoginItemSettings).mockReturnValue({
        openAtLogin: true,
      } as never);

      syncAutoLaunch(true);

      expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    });

    it("calls setAutoLaunch when disabling (true -> false)", async () => {
      const { app } = await import("electron");
      // Current status is true, we want to disable (false)
      vi.mocked(app.getLoginItemSettings).mockReturnValue({
        openAtLogin: true,
      } as never);

      syncAutoLaunch(false);

      expect(app.setLoginItemSettings).toHaveBeenCalledWith({
        openAtLogin: false,
      });
    });

  describe("setAutoLaunch", () => {
    it("calls setLoginItemSettings with openAtLogin: true when enabling", async () => {
      const { app } = await import("electron");

      setAutoLaunch(true);

      expect(app.setLoginItemSettings).toHaveBeenCalledWith({
        openAtLogin: true,
      });
    });

    it("calls setLoginItemSettings with openAtLogin: false when disabling", async () => {
      const { app } = await import("electron");

      setAutoLaunch(false);

      expect(app.setLoginItemSettings).toHaveBeenCalledWith({
        openAtLogin: false,
      });
    });

    it("does not throw when setLoginItemSettings throws", async () => {
      const { app } = await import("electron");
      vi.mocked(app.setLoginItemSettings).mockImplementation(() => {
        throw new Error("System error");
      });

      expect(() => setAutoLaunch(true)).not.toThrow();
    });
  });

  describe("syncAutoLaunch — edge cases", () => {
    it("does not call setAutoLaunch when disabling and already disabled", async () => {
      const { app } = await import("electron");
      vi.mocked(app.getLoginItemSettings).mockReturnValue({
        openAtLogin: false,
      } as never);

      syncAutoLaunch(false);

      expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    });

    it("still calls setAutoLaunch when getAutoLaunchStatus throws (returns false) and enabling", async () => {
      const { app } = await import("electron");
      vi.mocked(app.getLoginItemSettings).mockImplementation(() => {
        throw new Error("Platform not supported");
      });

      // getAutoLaunchStatus returns false on error, so sync(true) should try to enable
      syncAutoLaunch(true);

      expect(app.setLoginItemSettings).toHaveBeenCalledWith({
        openAtLogin: true,
      });
    });

    it("is a no-op when getAutoLaunchStatus throws (returns false) and disabling", async () => {
      const { app } = await import("electron");
      vi.mocked(app.getLoginItemSettings).mockImplementation(() => {
        throw new Error("Platform not supported");
      });

      // getAutoLaunchStatus returns false on error, and we want false — no-op
      syncAutoLaunch(false);

      expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    });
  });
  });
  describe("portable Windows build", () => {
    let dir: string;
    let portable: string;
    /** The Run entry. Electron compares it with the path it is asked about, or its own. */
    let entry: string | undefined;

    async function load() {
      vi.resetModules();
      const { app } = await import("electron");
      vi.mocked(app.getLoginItemSettings).mockImplementation(
        (options) => ({ openAtLogin: entry === (options?.path ?? UNPACKED) }) as never,
      );
      vi.mocked(app.setLoginItemSettings).mockImplementation(({ openAtLogin, path }) => {
        entry = openAtLogin ? (path ?? UNPACKED) : undefined;
      });
      return { app, ...(await import("../../src/main/system/auto-launch.js")) };
    }

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "gogmeet portable "));
      portable = join(dir, "GogMeet 2.2.7 portable.exe");
      await writeFile(portable, "");
      platform.win32 = true;
      entry = undefined;
      vi.stubEnv("PORTABLE_EXECUTABLE_DIR", dir);
      vi.stubEnv("PORTABLE_EXECUTABLE_FILE", portable);
    });

    afterEach(async () => {
      platform.win32 = false;
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    });

    it("registers and looks up the file the user started, spaces included", async () => {
      const { app, setAutoLaunch, getAutoLaunchStatus } = await load();

      setAutoLaunch(true);

      expect(app.setLoginItemSettings).toHaveBeenCalledExactlyOnceWith({
        openAtLogin: true,
        path: portable,
      });
      expect(getAutoLaunchStatus()).toBe(true);
      expect(app.getLoginItemSettings).toHaveBeenCalledExactlyOnceWith({ path: portable });
    });

    it("replaces an entry for the unpacked copy once and leaves a correct one alone", async () => {
      entry = UNPACKED;
      const { app, syncAutoLaunch, getAutoLaunchStatus } = await load();
      expect(getAutoLaunchStatus()).toBe(false);

      syncAutoLaunch(true);
      expect(entry).toBe(portable);

      syncAutoLaunch(true);
      expect(app.setLoginItemSettings).toHaveBeenCalledOnce();
    });

    it("repairs the entry after the portable file was moved", async () => {
      entry = join(dir, "old place", "GogMeet.exe");
      const { syncAutoLaunch } = await load();

      syncAutoLaunch(true);

      expect(entry).toBe(portable);
    });

    it.each(["the portable file", "an unpacked copy"])(
      "removes an entry for %s when the setting is off",
      async (target) => {
        entry = target === "the portable file" ? portable : UNPACKED;
        const { app, syncAutoLaunch } = await load();

        syncAutoLaunch(false);

        expect(app.setLoginItemSettings).toHaveBeenCalledExactlyOnceWith({
          openAtLogin: false,
          path: portable,
        });
        expect(entry).toBeUndefined();
      },
    );

    it.each([
      { label: "an empty variable", file: () => "" },
      { label: "a file that is gone", file: () => join(dir, "deleted.exe") },
    ])("falls back to the call without a path for $label and warns once", async ({ file }) => {
      vi.stubEnv("PORTABLE_EXECUTABLE_DIR", undefined);
      vi.stubEnv("PORTABLE_EXECUTABLE_FILE", file());
      const lines = captureLog();
      const { app, setAutoLaunch, getAutoLaunchStatus } = await load();

      setAutoLaunch(true);
      expect(getAutoLaunchStatus()).toBe(true);
      setAutoLaunch(false);

      expect(vi.mocked(app.setLoginItemSettings).mock.calls).toEqual([
        [{ openAtLogin: true }],
        [{ openAtLogin: false }],
      ]);
      expect(vi.mocked(app.getLoginItemSettings).mock.calls).toEqual([[]]);
      expect(lines).toEqual(["[warn] (system) portable-file-missing"]);
    });

    it.each([
      { label: "an installed Windows build", win32: true, file: undefined },
      { label: "macOS", win32: false, file: () => portable },
    ])("passes no path for $label", async ({ win32, file }) => {
      platform.win32 = win32;
      vi.stubEnv("PORTABLE_EXECUTABLE_DIR", undefined);
      vi.stubEnv("PORTABLE_EXECUTABLE_FILE", file?.());
      const lines = captureLog();
      const { app, syncAutoLaunch } = await load();

      syncAutoLaunch(false);
      expect(app.setLoginItemSettings).not.toHaveBeenCalled();
      syncAutoLaunch(true);

      expect(vi.mocked(app.setLoginItemSettings).mock.calls).toEqual([[{ openAtLogin: true }]]);
      expect(vi.mocked(app.getLoginItemSettings).mock.calls).toEqual([[], []]);
      expect(lines).toEqual([]);
    });
  });
});
