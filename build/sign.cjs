/**
 * sign.cjs — electron-builder's own signing, with separate entitlements for the calendar helper
 *
 * electron-builder signs every nested binary with entitlementsInherit and has no option
 * for a single file. The calendar helper needs a different set: under the hardened
 * runtime macOS wants the Calendar entitlement on the process that reads the calendar,
 * and the helper has no use for allow-jit.
 *
 * Runs only when there is a signing identity. Unsigned builds skip it.
 */
const { createRequire } = require("node:module");
const { join } = require("node:path");

// app-builder-lib is a dependency of electron-builder, not of this package.
const { sign } = createRequire(require.resolve("electron-builder"))(
  "app-builder-lib/out/codeSign/macCodeSign",
);

const HELPER_PATTERN = /\/Contents\/Resources\/googlemeet-events-(?:arm64|x64)$/;
const HELPER_ENTITLEMENTS = join(__dirname, "entitlements.calendar-helper.plist");

exports.default = (options) =>
  sign({
    ...options,
    optionsForFile: (filePath) => {
      const fileOptions = options.optionsForFile(filePath);
      return HELPER_PATTERN.test(filePath)
        ? { ...fileOptions, entitlements: HELPER_ENTITLEMENTS }
        : fileOptions;
    },
  });
