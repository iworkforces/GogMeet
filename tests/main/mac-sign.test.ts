import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const buildDir = path.join(process.cwd(), "build");

type SignOptions = {
  app: string;
  platform: "darwin";
  identity: string;
  identityValidation: false;
  optionsForFile: (filePath: string) => { entitlements: string; hardenedRuntime: true };
};

const { default: sign } = require(path.join(buildDir, "sign.cjs")) as {
  default: (options: SignOptions) => Promise<void>;
};

/** Ad hoc signatures by the real `codesign`; no certificate or keychain is involved. */
describe.skipIf(process.platform !== "darwin")("sign.cjs", () => {
  let directory: string;
  let app: string;
  const inside = (...parts: string[]): string => path.join(app, "Contents", ...parts);
  const codesign = (...args: string[]): string =>
    execFileSync("codesign", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const entitlements = (file: string): string[] =>
    [...codesign("-d", "--entitlements", "-", "--xml", file).matchAll(/<key>(.+?)<\/key>/g)]
      .map(([, key]) => key!)
      .sort();

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "gogmeet-sign-"));
    app = path.join(directory, "GogMeet.app");
    for (const file of [
      ["MacOS", "GogMeet"],
      ["Resources", "googlemeet-events-arm64"],
      ["Resources", "googlemeet-events-x64"],
      ["Resources", "other-binary"],
    ]) {
      mkdirSync(path.dirname(inside(...file)), { recursive: true });
      copyFileSync("/usr/bin/true", inside(...file));
    }
    writeFileSync(
      inside("Info.plist"),
      `<plist version="1.0"><dict><key>CFBundleExecutable</key><string>GogMeet</string>
      <key>CFBundleIdentifier</key><string>com.ocworkforces.gogmeet.test</string></dict></plist>`,
    );
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("gives only the calendar helper its own entitlements, inside one valid signature", async () => {
    await sign({
      app,
      platform: "darwin",
      identity: "-",
      identityValidation: false,
      // The same choice as electron-builder: `entitlements` for the app, `entitlementsInherit` for the rest.
      optionsForFile: (filePath) => ({
        entitlements: path.join(
          buildDir,
          filePath === app ? "entitlements.mac.plist" : "entitlements.mac.inherit.plist",
        ),
        hardenedRuntime: true,
      }),
    });

    for (const helper of ["googlemeet-events-arm64", "googlemeet-events-x64"]) {
      expect(entitlements(inside("Resources", helper))).toEqual([
        "com.apple.security.personal-information.calendars",
      ]);
    }
    expect(entitlements(inside("Resources", "other-binary"))).toEqual([
      "com.apple.security.cs.allow-jit",
    ]);
    expect(entitlements(app)).toEqual([
      "com.apple.security.automation.apple-events",
      "com.apple.security.cs.allow-jit",
      "com.apple.security.personal-information.calendars",
    ]);
    expect(() => codesign("--verify", "--deep", "--strict", app)).not.toThrow();
  });
});
