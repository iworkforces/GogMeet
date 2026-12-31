import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const describeMac = process.platform === "darwin" ? describe : describe.skip;

import { verifyReleaseArtifacts } from "../../scripts/macos-release-verifier-native.mjs";

type ReleaseArtifact = {
  readonly arch: "arm64" | "x64";
  readonly format: "dmg" | "zip";
  readonly name: string;
};

type CommandResult = {
  readonly signal: null;
  readonly status: number;
  readonly stderr: string;
  readonly stdout: string;
};

const EVENT_SOURCE = "fixture Swift source";
const IDENTITY_SOURCE = "fixture identity source";
/** Same order/separator as runtime `readSwiftSource` and the native verifier. */
const COMPILED_SOURCE_HASH = createHash("sha256")
  .update(
    Buffer.concat([Buffer.from(IDENTITY_SOURCE), Buffer.from("\n"), Buffer.from(EVENT_SOURCE)]),
  )
  .digest("hex");
const ARTIFACTS: readonly ReleaseArtifact[] = [
  { arch: "arm64", format: "dmg", name: "GogMeet-1.15.5-arm64.dmg" },
  { arch: "arm64", format: "zip", name: "GogMeet-1.15.5-arm64.zip" },
  { arch: "x64", format: "dmg", name: "GogMeet-1.15.5-x64.dmg" },
  { arch: "x64", format: "zip", name: "GogMeet-1.15.5-x64.zip" },
];
const SIGNING_DISPLAY = [
  "Identifier=com.ocworkforces.gogmeet",
  "CodeDirectory v=20500 flags=0x10000(runtime) hashes=123",
  "Authority=Developer ID Application: iWorkforces (ABCDE12345)",
].join("\n");
const ENTITLEMENTS =
  "<plist><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>";
const HELPER_ENTITLEMENTS =
  "<plist><dict><key>com.apple.security.personal-information.calendars</key><true/></dict></plist>";
const HELPER = "fixture helper";

type CommandCall = {
  readonly args: readonly string[];
  readonly command: string;
};

const success = (stdout = ""): CommandResult => ({ signal: null, status: 0, stderr: "", stdout });

async function createApp(root: string): Promise<void> {
  const appPath = join(root, "GogMeet.app");
  const helperPath = join(
    appPath,
    "Contents",
    "Resources",
    `googlemeet-events-${root.includes("arm64") ? "arm64" : "x64"}`,
  );
  await mkdir(join(appPath, "Contents", "MacOS"), { recursive: true });
  await mkdir(join(appPath, "Contents", "Resources", "app.asar.unpacked", "src", "main", "swift"), {
    recursive: true,
  });
  await writeFile(join(appPath, "Contents", "MacOS", "GogMeet"), "fixture executable");
  await writeFile(helperPath, HELPER);
  await writeFile(`${helperPath}.source.hash`, COMPILED_SOURCE_HASH);
  await writeFile(
    join(
      appPath,
      "Contents",
      "Resources",
      "app.asar.unpacked",
      "src",
      "main",
      "googlemeet-events.swift",
    ),
    EVENT_SOURCE,
  );
  await writeFile(
    join(
      appPath,
      "Contents",
      "Resources",
      "app.asar.unpacked",
      "src",
      "main",
      "swift",
      "event-occurrence-identity.swift",
    ),
    IDENTITY_SOURCE,
  );
}

/** What the fake tools say about the signed Swift helper, and what the fake app installs. */
type Fixture = {
  readonly helperDisplay?: string;
  readonly helperEntitlements?: string;
  readonly installedHelper?: string;
};

describeMac("verifyReleaseArtifacts", () => {
  let fixtureRoot: string;
  let distDir: string;
  let calls: CommandCall[];

  const verify = (fixture: Fixture = {}): Promise<void> => {
    const run = async (command: string, args: readonly string[]): Promise<CommandResult> => {
      calls.push({ args, command });
      const target = args.at(-1);
      const isHelper = target?.includes("googlemeet-events") === true;
      if ((command === "hdiutil" && args[0] === "attach") || command === "ditto") {
        if (target === undefined) throw new Error("missing fake app directory");
        await createApp(target);
      }
      if (command === "codesign" && args[0] === "-dvv") {
        return success(isHelper ? (fixture.helperDisplay ?? SIGNING_DISPLAY) : SIGNING_DISPLAY);
      }
      if (command === "codesign" && args[1] === "--entitlements") {
        return success(
          isHelper ? (fixture.helperEntitlements ?? HELPER_ENTITLEMENTS) : ENTITLEMENTS,
        );
      }
      if (command === "lipo") return success(args[1]?.includes("arm64") ? "arm64" : "x86_64");
      if (command === "plutil") return success("13.0\n");
      if (command.endsWith("googlemeet-events")) return { ...success(), status: 2 };
      return success();
    };
    const launch = (_appPath: string, isolatedTmp: string) => {
      const cacheDir = join(isolatedTmp, "googlemeet");
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      chmodSync(cacheDir, 0o700);
      const helperPath = join(cacheDir, "googlemeet-events");
      writeFileSync(helperPath, fixture.installedHelper ?? HELPER);
      chmodSync(helperPath, 0o700);
      writeFileSync(join(cacheDir, "source.hash"), COMPILED_SOURCE_HASH);
      return { exit: Promise.resolve(), pid: 2_147_483_647 };
    };
    return verifyReleaseArtifacts({
      artifacts: ARTIFACTS,
      distDir,
      launch,
      nativeArchitecture: "arm64",
      run,
    });
  };

  beforeEach(async () => {
    calls = [];
    fixtureRoot = await mkdtemp(join(tmpdir(), "gogmeet-dmg-verify-test-"));
    distDir = join(fixtureRoot, "dist");
    await mkdir(distDir);
    await Promise.all(
      ARTIFACTS.map((artifact) => writeFile(join(distDir, artifact.name), "fixture container")),
    );
  });

  afterEach(async () => {
    await rm(fixtureRoot, { recursive: true, force: true });
  });

  it("verifies both DMGs before attaching while preserving fixture ownership", async () => {
    // Given
    const sentinelPath = join(fixtureRoot, "sentinel");
    const previousVerifierDirs = new Set(
      (await readdir(tmpdir())).filter((entry) => entry.startsWith("gogmeet-release-verify-")),
    );
    await writeFile(sentinelPath, "preserve me");

    // When
    await verify();

    // Then
    for (const artifact of ARTIFACTS.filter((entry) => entry.format === "dmg")) {
      const artifactPath = join(distDir, artifact.name);
      const verifyIndex = calls.findIndex(
        (call) =>
          call.command === "hdiutil" && call.args[0] === "verify" && call.args[1] === artifactPath,
      );
      const attachIndex = calls.findIndex(
        (call) =>
          call.command === "hdiutil" && call.args[0] === "attach" && call.args[1] === artifactPath,
      );
      expect(verifyIndex).toBeGreaterThanOrEqual(0);
      expect(verifyIndex).toBeLessThan(attachIndex);
      expect(calls[attachIndex]?.args).not.toContain("-noverify");
    }
    const verified = calls
      .filter((call) => call.command === "codesign" && call.args[0] === "--verify")
      .map((call) => basename(call.args.at(-1) ?? ""));
    // Once per container, for the app and for the Swift helper in it.
    expect(verified).toEqual(
      ARTIFACTS.flatMap(({ arch }) => ["GogMeet.app", `googlemeet-events-${arch}`]),
    );
    expect(calls.filter((call) => call.command === "xcrun")).toHaveLength(4);
    expect(await readFile(sentinelPath, "utf8")).toBe("preserve me");
    const remainingVerifierDirs = (await readdir(tmpdir())).filter(
      (entry) => entry.startsWith("gogmeet-release-verify-") && !previousVerifierDirs.has(entry),
    );
    expect(remainingVerifierDirs).toEqual([]);
  });

  it.each<[string, Fixture, RegExp]>([
    ["is not signed like the app", { helperDisplay: "Signature=adhoc" }, /same certificate/],
    ["has the entitlements of the app", { helperEntitlements: ENTITLEMENTS }, /found .*allow-jit/],
    ["the app does not install", { installedHelper: "compiled here" }, /did not install/],
  ])("rejects a signed release with a Swift helper that %s", async (_name, fixture, message) => {
    await expect(verify(fixture)).rejects.toThrow(message);
  });
});
