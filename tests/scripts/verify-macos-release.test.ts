import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  FORBIDDEN_ENTITLEMENTS,
  MINIMUM_DARWIN_VERSION,
  MINIMUM_MACOS_VERSION,
  assertArchitecture,
  assertHelperEntitlements,
  assertHelperSignature,
  assertMinimumSystemVersion,
} from "../../scripts/macos-release-verifier-helpers.mjs";
import { verifyPackagedHelpers } from "../../scripts/macos-release-verifier-native.mjs";
import {
  assertCodesignDisplay,
  assertEntitlements,
  assertSwiftHelperResult,
  inventoryReleaseArtifacts,
  runVerification,
} from "../../scripts/verify-macos-release.mjs";

const PACKAGE_INFO = {
  productName: "GogMeet",
  version: "1.15.5",
};

describe("inventoryReleaseArtifacts", () => {
  it("returns the exact arm64 and x64 DMG and ZIP containers", () => {
    // Given
    const entries = [
      "GogMeet-1.15.5-arm64.dmg",
      "GogMeet-1.15.5-arm64.zip",
      "GogMeet-1.15.5-x64.dmg",
      "GogMeet-1.15.5-x64.zip",
      "SHA256SUMS.txt",
    ];

    // When
    const artifacts = inventoryReleaseArtifacts(entries, PACKAGE_INFO);

    // Then
    expect(artifacts).toEqual([
      { arch: "arm64", format: "dmg", name: "GogMeet-1.15.5-arm64.dmg" },
      { arch: "arm64", format: "zip", name: "GogMeet-1.15.5-arm64.zip" },
      { arch: "x64", format: "dmg", name: "GogMeet-1.15.5-x64.dmg" },
      { arch: "x64", format: "zip", name: "GogMeet-1.15.5-x64.zip" },
    ]);
  });

  it("rejects a missing release container", () => {
    // Given
    const entries = [
      "GogMeet-1.15.5-arm64.dmg",
      "GogMeet-1.15.5-arm64.zip",
      "GogMeet-1.15.5-x64.dmg",
    ];

    // When / Then
    expect(() => inventoryReleaseArtifacts(entries, PACKAGE_INFO)).toThrow(
      /Missing release artifact: GogMeet-1.15.5-x64.zip/,
    );
  });
});

describe("assertCodesignDisplay", () => {
  it("accepts Developer ID metadata with the hardened runtime flag", () => {
    // Given
    const display = [
      "Identifier=com.ocworkforces.gogmeet",
      "CodeDirectory v=20500 flags=0x10000(runtime) hashes=123",
      "Authority=Developer ID Application: iWorkforces (ABCDE12345)",
      "Authority=Developer ID Certification Authority",
      "Authority=Apple Root CA",
    ].join("\n");

    // When / Then
    expect(() => assertCodesignDisplay(display, "com.ocworkforces.gogmeet")).not.toThrow();
  });

  it("rejects a signature without the runtime flag", () => {
    // Given
    const display = [
      "Identifier=com.ocworkforces.gogmeet",
      "CodeDirectory v=20500 flags=0x0(none) hashes=123",
      "Authority=Developer ID Application: iWorkforces (ABCDE12345)",
    ].join("\n");

    // When / Then
    expect(() => assertCodesignDisplay(display, "com.ocworkforces.gogmeet")).toThrow(
      /hardened runtime/,
    );
  });
});

describe("assertEntitlements", () => {
  it("requires JIT and rejects weakened executable-memory entitlements", () => {
    // Given
    const entitlements = [
      "<plist><dict>",
      "<key>com.apple.security.cs.allow-jit</key><true/>",
      "<key>com.apple.security.personal-information.calendars</key><true/>",
      "</dict></plist>",
    ].join("");

    // When / Then
    expect(() => assertEntitlements(entitlements)).not.toThrow();
    expect(() =>
      assertEntitlements(
        `${entitlements}<key>com.apple.security.cs.disable-library-validation</key><true/>`,
      ),
    ).toThrow(/forbidden entitlement/);
  });
});

describe("source entitlements", () => {
  it.each(["entitlements.mac.plist", "entitlements.mac.inherit.plist"])(
    "build/%s passes the rules of the signed-release check",
    (name) => {
      const plist = readFileSync(new URL(`../../build/${name}`, import.meta.url), "utf8");

      expect(FORBIDDEN_ENTITLEMENTS.filter((key) => plist.includes(key))).toEqual([]);
      expect(() => assertEntitlements(plist)).not.toThrow();
    },
  );
});

describe("assertHelperSignature", () => {
  const signedBy = (team: string, flags = "0x10000(runtime)"): string =>
    [
      "Identifier=googlemeet-events-arm64",
      `CodeDirectory v=20500 flags=${flags} hashes=123`,
      `Authority=Developer ID Application: ${team}`,
      "Authority=Developer ID Certification Authority",
    ].join("\n");
  const app = signedBy("iWorkforces (ABCDE12345)");

  it("accepts the certificate of the app with the hardened runtime", () => {
    expect(() => assertHelperSignature(app, app)).not.toThrow();
  });

  it.each([
    ["another certificate", signedBy("Someone Else (ZZZZZ99999)"), /same certificate as the app/],
    ["an ad hoc signature", "Signature=adhoc\nTeamIdentifier=not set", /same certificate as the app/],
    ["no hardened runtime", signedBy("iWorkforces (ABCDE12345)", "0x0(none)"), /hardened runtime/],
  ])("rejects %s", (_name, helper, message) => {
    expect(() => assertHelperSignature(helper, app)).toThrow(message);
  });
});

describe("assertHelperEntitlements", () => {
  const calendars = "<key>com.apple.security.personal-information.calendars</key><true/>";

  it("accepts what build/sign.cjs signs the helper with", () => {
    const plist = readFileSync(
      new URL("../../build/entitlements.calendar-helper.plist", import.meta.url),
      "utf8",
    );
    expect(() => assertHelperEntitlements(plist)).not.toThrow();
  });

  it.each([
    ["none", "", "found none"],
    ["a refused one", calendars.replace("true", "false"), "must be"],
    ["more", `<key>com.apple.security.cs.allow-jit</key><true/>${calendars}`, "allow-jit"],
  ])("rejects %s", (_name, entitlements, message) => {
    expect(() => assertHelperEntitlements(entitlements)).toThrow(message);
  });
});
describe("assertArchitecture", () => {
  it.each([
    ["arm64", "arm64\n"],
    ["x64", "x86_64\n"],
  ])("accepts what lipo prints for %s", (architecture, output) => {
    expect(() => assertArchitecture("App", output, architecture)).not.toThrow();
  });

  it("rejects the other architecture and universal binaries", () => {
    expect(() => assertArchitecture("App", "arm64\n", "x64")).toThrow(/must be x64, found arm64/);
    expect(() => assertArchitecture("App", "x86_64 arm64\n", "arm64")).toThrow(
      /found x86_64, arm64/,
    );
  });
});

describe("assertSwiftHelperResult", () => {
  it("accepts documented permission-denied exits", () => {
    // Given
    const result = { status: 2, stdout: "" };

    // When / Then
    expect(() => assertSwiftHelperResult(result)).not.toThrow();
  });

  it("rejects success output that is not nine strings per JSON line", () => {
    // Given
    const result = { status: 0, stdout: '["one", "two"]' };

    // When / Then
    expect(() => assertSwiftHelperResult(result)).toThrow(/nine strings/);
  });
});

describe("minimum system version", () => {
  it.each([
    ["the bundle", "LSMinimumSystemVersion", MINIMUM_MACOS_VERSION, "12.7.6", ["13.0", "13.0.0", "14"]],
    ["the update feed", "minimumSystemVersion", MINIMUM_DARWIN_VERSION, "21.6.0", ["22.0.0", "23.1.0"]],
  ])("requires %s to exclude macOS 12", (_name, label, minimum, low, accepted) => {
    expect(() => assertMinimumSystemVersion(label, "", minimum)).toThrow(`${label} is missing`);
    expect(() => assertMinimumSystemVersion(label, low, minimum)).toThrow(
      `${label} must be at least ${minimum}, found ${low}`,
    );
    for (const value of accepted) {
      expect(() => assertMinimumSystemVersion(label, value, minimum)).not.toThrow();
    }
  });

  it("is what electron-builder.yml writes into the bundle", () => {
    const config = readFileSync(new URL("../../electron-builder.yml", import.meta.url), "utf8");
    const value = /^  minimumSystemVersion: "([^"]+)"$/m.exec(config)?.[1] ?? "";

    expect(() =>
      assertMinimumSystemVersion("LSMinimumSystemVersion", value, MINIMUM_MACOS_VERSION),
    ).not.toThrow();
  });
});

describe("runVerification", () => {
  const names = ["x64.zip", "arm64.zip", "x64.dmg", "arm64.dmg"].map(
    (suffix) => `GogMeet-1.15.5-${suffix}`,
  );
  let rootDir: string;

  const sha512 = (name: string): string =>
    createHash("sha512")
      .update(readFileSync(join(rootDir, "dist", name)))
      .digest("base64");
  const feed = (): string =>
    [
      "version: 1.15.5",
      "files:",
      ...names.flatMap((name) => [
        `  - url: ${name}`,
        `    sha512: ${sha512(name)}`,
        `    size: ${statSync(join(rootDir, "dist", name)).size}`,
      ]),
      `path: ${names[0]}`,
      `sha512: ${sha512(names[0] ?? "")}`,
      "minimumSystemVersion: 22.0.0",
      "releaseDate: '2026-07-22T16:03:47.185Z'",
      "",
    ].join("\n");
  const writeDist = (name: string, content: string): void =>
    writeFileSync(join(rootDir, "dist", name), content);
  const verify = (inventoryOnly: boolean): Promise<string[]> => {
    const nativeChecks: string[] = [];
    return runVerification({
      rootDir,
      platform: "darwin",
      inventoryOnly,
      verifyArtifacts: async ({ artifacts }) => {
        nativeChecks.push(...artifacts.map((artifact) => artifact.name));
      },
      verifyHelpers: async () => {},
    }).then(() => nativeChecks);
  };

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "gogmeet-mac-inventory-"));
    mkdirSync(join(rootDir, "dist"));
    writeFileSync(join(rootDir, "package.json"), JSON.stringify(PACKAGE_INFO));
    for (const name of names) writeDist(name, `fixture ${name}`);
    for (const name of names.slice(0, 2)) writeDist(`${name}.blockmap`, "blockmap");
    writeDist("latest-mac.yml", feed());
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("checks files and update feed of unsigned builds without the signature checks", async () => {
    expect(await verify(true)).toEqual([]);
  });

  it("adds the signature checks for signed builds", async () => {
    expect((await verify(false)).sort()).toEqual([...names].sort());
  });

  describe("prebuilt Swift helper of unsigned builds", () => {
    type Helper = { readonly arch: string; readonly sourceHash: string } | null;
    const SOURCE_HASH = createHash("sha256").update("identity\nevents").digest("hex");

    /** Every extracted app holds the helper that `helperFor` returns for its architecture. */
    const verifyZips = async (helperFor: (arch: string) => Helper): Promise<string[]> => {
      const opened: string[] = [];
      await runVerification({
        rootDir,
        platform: "darwin",
        inventoryOnly: true,
        verifyHelpers: (options) =>
          verifyPackagedHelpers({
            ...options,
            run: async (command, args) => {
              const target = args.at(-1)!;
              let stdout = "";
              if (command === "ditto") {
                const archive = basename(args.at(-2)!);
                opened.push(archive);
                const arch = archive.includes("arm64") ? "arm64" : "x64";
                const resources = join(target, "GogMeet.app", "Contents", "Resources");
                const sources = join(resources, "app.asar.unpacked", "src", "main");
                mkdirSync(join(sources, "swift"), { recursive: true });
                writeFileSync(join(sources, "googlemeet-events.swift"), "events");
                writeFileSync(join(sources, "swift", "event-occurrence-identity.swift"), "identity");
                const helper = helperFor(arch);
                if (helper !== null) {
                  const path = join(resources, `googlemeet-events-${arch}`);
                  writeFileSync(path, helper.arch);
                  writeFileSync(`${path}.source.hash`, helper.sourceHash);
                }
              } else if (command === "lipo") {
                stdout = `${readFileSync(target, "utf8")}\n`;
              }
              return { status: 0, signal: null, stdout, stderr: "" };
            },
          }),
      });
      return opened;
    };
    const lipoName = (arch: string): string => (arch === "x64" ? "x86_64" : arch);

    it("is checked in the ZIP of each architecture", async () => {
      const opened = await verifyZips((arch) => ({
        arch: lipoName(arch),
        sourceHash: SOURCE_HASH,
      }));

      expect(opened.sort()).toEqual(["GogMeet-1.15.5-arm64.zip", "GogMeet-1.15.5-x64.zip"]);
    });

    it.each(["arm64", "x64"])("rejects an %s app without one", async (missing) => {
      await expect(
        verifyZips((arch) =>
          arch === missing ? null : { arch: lipoName(arch), sourceHash: SOURCE_HASH },
        ),
      ).rejects.toThrow(`Missing Swift helper in the ${missing} app`);
    });

    it.each([
      ["arm64", "x86_64"],
      ["x64", "arm64"],
      ["x64", "x86_64 arm64"],
    ])("rejects one in the %s app that is built for %s", async (wrong, built) => {
      await expect(
        verifyZips((arch) => ({
          arch: arch === wrong ? built : lipoName(arch),
          sourceHash: SOURCE_HASH,
        })),
      ).rejects.toThrow(`Swift helper architecture must be ${wrong}`);
    });

    it("rejects one that was built from other sources", async () => {
      await expect(
        verifyZips((arch) => ({ arch: lipoName(arch), sourceHash: "0".repeat(64) })),
      ).rejects.toThrow("Swift helper source hash does not match");
    });
  });

  it.each(["GogMeet-1.15.5-x64.zip.blockmap", "GogMeet-1.15.5-arm64.zip.blockmap"])(
    "rejects a missing or empty %s",
    async (name) => {
      writeDist(name, "");
      await expect(verify(true)).rejects.toThrow(`${name} is empty`);

      rmSync(join(rootDir, "dist", name));
      await expect(verify(true)).rejects.toThrow(`Missing release artifact: ${name}`);
    },
  );

  it("rejects a missing update feed", async () => {
    rmSync(join(rootDir, "dist", "latest-mac.yml"));

    await expect(verify(true)).rejects.toThrow("Missing release artifact: latest-mac.yml");
  });

  it.each([
    ["no minimum version", /minimumSystemVersion: .*\n/, "", "minimumSystemVersion is missing"],
    ["a low minimum version", "22.0.0", "21.6.0", "must be at least 22.0.0, found 21.6.0"],
    ["another version", "version: 1.15.5", "version: 1.15.4", "version must be 1.15.5"],
    ["a wrong size", /size: \d+/, "size: 1", "size for GogMeet-1.15.5-x64.zip does not match"],
    ["a wrong hash", /sha512: ./, "sha512: !", "sha512 for GogMeet-1.15.5-x64.zip does not match"],
    ["a wrong primary hash", /\nsha512: ./, "\nsha512: !", "top-level sha512 must match"],
    ["a DMG as primary file", /path: .*/, "path: GogMeet-1.15.5-x64.dmg", "path must be a ZIP"],
    ["a file it does not know", "url: GogMeet-1.15.5-x64.zip", "url: other.zip", "files must be"],
    ["an unknown layout", "files:", "packages:", "does not match the supported schema"],
  ])("rejects an update feed with %s", async (_name, search, replacement, message) => {
    writeDist("latest-mac.yml", feed().replace(search, replacement));

    await expect(verify(true)).rejects.toThrow(message);
  });
});