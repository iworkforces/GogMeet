/**
 * after-pack.cjs — macOS calendar helper and binary optimizations
 *
 * This hook runs after Electron packages the app but before signing and DMG/NSIS
 * creation. On macOS it builds the calendar helper for the architecture of the app,
 * strips debug symbols from the framework and the main executable, removes unused
 * locale files, and adds the minimum system version to the update feed.
 * On non-darwin platforms it no-ops (Windows layout is not .app).
 *
 * Runs for both ARM64 and x64 macOS builds.
 */
const { execSync } = require("node:child_process");
const { join } = require("node:path");
const { rm, readdir } = require("node:fs/promises");

/** electron-builder's Arch enum, for the two architectures that GogMeet ships on macOS. */
const ARCH_NAMES = { 1: "x64", 3: "arm64" };

/**
 * macOS 13, the oldest system Electron starts on, as the Darwin version that
 * electron-updater compares with os.release(). Keep it in step with
 * mac.minimumSystemVersion in electron-builder.yml, which is the marketing version.
 */
const MINIMUM_DARWIN_VERSION = "22.0.0";

async function buildCalendarHelper(appPath, arch) {
  const { buildPackagedHelper } = await import("../scripts/swift-helper-package.mjs");
  await buildPackagedHelper(appPath, arch);
}

exports.default = async function(context, buildHelper = buildCalendarHelper) {
  // Windows/Linux packages use a different layout; stripping targets macOS .app only.
  if (context.electronPlatformName !== "darwin") {
    console.log(
      `\n[after-pack] Skipping binary optimizations for ${context.electronPlatformName}\n`,
    );
    return;
  }

  // electron-builder copies releaseInfo into latest-mac.yml, but its config schema
  // does not accept this field. Installs on older systems then skip the update.
  const { config, platformSpecificBuildOptions } = context.packager;
  platformSpecificBuildOptions.releaseInfo = {
    ...(platformSpecificBuildOptions.releaseInfo ?? config.releaseInfo),
    minimumSystemVersion: MINIMUM_DARWIN_VERSION,
  };

  const arch = ARCH_NAMES[context.arch];

  const appOutDir = context.appOutDir;

  const appName = context.packager.appInfo.productFilename;
  const appPath = join(appOutDir, `${appName}.app`);
  const frameworksDir = join(appPath, "Contents", "Frameworks");

  // Before signing, so that the helper is signed with the app. A failure ends the build.
  console.log(`\n[after-pack] Building the ${arch} calendar helper...`);
  await buildHelper(appPath, arch);
  console.log("[after-pack] ✓ Added the calendar helper");

  console.log(`[after-pack] ${arch} binary optimizations starting...`);

  // 1. Remove .DS_Store and AppleDouble files
  try {
    execSync(`find "${appPath}" -name ".DS_Store" -delete`, { stdio: "pipe" });
    execSync(`find "${appPath}" -name "._*" -delete`, { stdio: "pipe" });
    console.log("[after-pack] ✓ Removed .DS_Store and AppleDouble files");
  } catch {
    /* ignore */
  }

  // 2. Strip Electron Framework (biggest impact)
  // Note: Framework uses symlink structure, actual binary is in Versions/Current/
  const frameworkBinary = join(
    frameworksDir,
    "Electron Framework.framework",
    "Versions",
    "Current",
    "Electron Framework",
  );

  try {
    const sizeBefore = execSync(
      `du -sm "${frameworkBinary}" 2>/dev/null | cut -f1`,
      {
        encoding: "utf-8",
      },
    ).trim();

    execSync(`strip -x -S "${frameworkBinary}"`, { stdio: "pipe" });

    const sizeAfter = execSync(
      `du -sm "${frameworkBinary}" 2>/dev/null | cut -f1`,
      {
        encoding: "utf-8",
      },
    ).trim();

    console.log(
      `[after-pack] ✓ Stripped Electron Framework: ${sizeBefore}MB → ${sizeAfter}MB`,
    );
  } catch (e) {
    console.warn(
      "[after-pack] ⚠ Could not strip Electron Framework:",
      e.message,
    );
  }

  // 3. Strip main executable
  const mainExe = join(appPath, "Contents", "MacOS", appName);
  try {
    execSync(`strip -x -S "${mainExe}"`, { stdio: "pipe" });
    console.log("[after-pack] ✓ Stripped main executable");
  } catch {
    /* ignore */
  }

  // 4. Remove unused locale files from Electron Framework
  const frameworkResourcesDir = join(
    frameworksDir,
    "Electron Framework.framework",
    "Versions",
    "Current",
    "Resources",
  );

  try {
    const entries = await readdir(frameworkResourcesDir);
    let removedCount = 0;

    for (const entry of entries) {
      if (entry.endsWith(".lproj") && entry !== "en.lproj") {
        await rm(join(frameworkResourcesDir, entry), {
          recursive: true,
          force: true,
        });
        removedCount++;
      }
    }

    if (removedCount > 0) {
      console.log(
        `[after-pack] ✓ Removed ${removedCount} unused locales from framework`,
      );
    }
  } catch {
    /* Resources dir may not exist or have different structure */
  }

  // 5. Report final app bundle size
  try {
    const appSize = execSync(`du -sh "${appPath}" 2>/dev/null | cut -f1`, {
      encoding: "utf-8",
    }).trim();
    console.log(`[after-pack] Final app bundle size: ${appSize}`);
  } catch {
    /* ignore */
  }

  console.log(`[after-pack] ${arch} optimizations complete\n`);
};
