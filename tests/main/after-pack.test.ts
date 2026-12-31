import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const afterPackPath = path.join(process.cwd(), "build/after-pack.cjs");

type ReleaseInfo = Record<string, unknown>;
type PackContext = {
  electronPlatformName: string;
  /** electron-builder's Arch enum. */
  arch: number;
  appOutDir: string;
  packager: {
    appInfo: { productFilename: string };
    config: { releaseInfo?: ReleaseInfo };
    platformSpecificBuildOptions: { releaseInfo?: ReleaseInfo };
  };
};

const { default: hook } = require(afterPackPath) as {
  default: (
    context: PackContext,
    buildHelper: (appPath: string, arch: string) => Promise<void>,
  ) => Promise<void>;
};

const { AppUpdater } = require("electron-updater/out/AppUpdater.js") as {
  AppUpdater: { prototype: { checkIfUpdateSupported: (info: ReleaseInfo) => boolean } };
};

describe("after-pack.cjs", () => {
  let appOutDir: string;
  const buildHelper = vi.fn<(appPath: string, arch: string) => Promise<void>>();
  const afterPack = (packed: PackContext): Promise<void> => hook(packed, buildHelper);
  const context = (
    electronPlatformName: string,
    releaseInfo: { platform?: ReleaseInfo; shared?: ReleaseInfo } = {},
  ): PackContext => ({
    electronPlatformName,
    arch: 1,
    appOutDir,
    packager: {
      appInfo: { productFilename: "GogMeet" },
      config: releaseInfo.shared ? { releaseInfo: releaseInfo.shared } : {},
      platformSpecificBuildOptions: releaseInfo.platform
        ? { releaseInfo: releaseInfo.platform }
        : {},
    },
  });

  beforeEach(() => {
    appOutDir = mkdtempSync(path.join(tmpdir(), "gogmeet-after-pack-"));
    mkdirSync(path.join(appOutDir, "GogMeet.app", "Contents"), { recursive: true });
    buildHelper.mockReset().mockResolvedValue();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(appOutDir, { recursive: true, force: true });
  });

  it("no-ops for non-darwin platforms without throwing", async () => {
    const windows = context("win32");

    await expect(afterPack(windows)).resolves.toBeUndefined();
    // The Windows feed must not carry a Darwin version.
    expect(windows.packager.platformSpecificBuildOptions).toEqual({});
    expect(buildHelper).not.toHaveBeenCalled();
  });

  it.each([
    ["x64", 1],
    ["arm64", 3],
  ])("puts the calendar helper for %s into the app", async (name, arch) => {
    await afterPack({ ...context("darwin"), arch });

    expect(buildHelper.mock.calls).toEqual([[path.join(appOutDir, "GogMeet.app"), name]]);
  });

  it("fails the build when the calendar helper cannot be built", async () => {
    buildHelper.mockRejectedValue(new Error("swiftc failed"));

    await expect(afterPack(context("darwin"))).rejects.toThrow("swiftc failed");
  });

  it("source file exists for packaging wiring", () => {
    // Sanity: electron-builder afterPack path remains resolvable.
    expect(pathToFileURL(afterPackPath).href).toContain("after-pack.cjs");
  });

  it.each([
    ["no release info", {}, {}],
    ["mac release info", { platform: { releaseName: "Mac" } }, { releaseName: "Mac" }],
    ["shared release info", { shared: { releaseName: "All" } }, { releaseName: "All" }],
  ])("adds the minimum Darwin version to %s", async (_name, releaseInfo, kept) => {
    const mac = context("darwin", releaseInfo);

    await afterPack(mac);

    expect(mac.packager.platformSpecificBuildOptions.releaseInfo).toEqual({
      ...kept,
      minimumSystemVersion: "22.0.0",
    });
  });

  it.each([
    ["21.6.0", false],
    ["22.0.0", true],
    ["27.3.0", true],
  ])("lets electron-updater on Darwin %s update: %s", async (release, supported) => {
    // The CommonJS module object, because electron-updater reads release() from it.
    vi.spyOn(require("node:os") as { release: () => string }, "release").mockReturnValue(release);
    const mac = context("darwin");
    await afterPack(mac);
    const updater = { _logger: { info: () => {}, warn: () => {} } };

    const { releaseInfo } = mac.packager.platformSpecificBuildOptions;
    expect(AppUpdater.prototype.checkIfUpdateSupported.call(updater, releaseInfo ?? {})).toBe(
      supported,
    );
  });
});