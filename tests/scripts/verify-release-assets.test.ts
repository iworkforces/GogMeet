import { describe, expect, it } from "vitest";
import { expectedReleaseAssets, verifyReleaseAssets } from "../../scripts/verify-release-assets.mjs";

const names = [
  "GogMeet-2.2.8-arm64.dmg",
  "GogMeet-2.2.8-arm64.zip",
  "GogMeet-2.2.8-x64.dmg",
  "GogMeet-2.2.8-x64.zip",
  "GogMeet-2.2.8-arm64.zip.blockmap",
  "GogMeet-2.2.8-x64.zip.blockmap",
  "latest-mac.yml",
  "SHA256SUMS-mac.txt",
  "GogMeet-2.2.8-x64.exe",
  "GogMeet-2.2.8-arm64.exe",
  "GogMeet-2.2.8-x64-portable.exe",
  "GogMeet-2.2.8-arm64-portable.exe",
  "GogMeet-2.2.8-x64.exe.blockmap",
  "GogMeet-2.2.8-arm64.exe.blockmap",
  "latest.yml",
  "SHA256SUMS-win.txt",
];
const listing = (entries: readonly string[]): string =>
  entries.map((name) => `${name}\t2048\tuploaded`).join("\n");

describe("verify-release-assets", () => {
  it("expects the installers, updater feeds, blockmaps and checksums of both platforms", () => {
    expect(expectedReleaseAssets("v2.2.8")).toEqual(names);
    expect(expectedReleaseAssets("v2.2.8-beta.3")).toContain("GogMeet-2.2.8-beta.3-x64.exe");
  });

  it("accepts a complete draft in any order", () => {
    expect(() => verifyReleaseAssets("v2.2.8", listing([...names].reverse()))).not.toThrow();
  });

  it.each(names)("rejects a draft without %s", (missing) => {
    expect(() =>
      verifyReleaseAssets("v2.2.8", listing(names.filter((name) => name !== missing))),
    ).toThrow(`missing: ${missing}`);
  });

  it("rejects an empty listing", () => {
    expect(() => verifyReleaseAssets("v2.2.8", "")).toThrow(/missing: GogMeet-2\.2\.8-arm64\.dmg/);
  });

  it("rejects files that do not belong to the version", () => {
    expect(() =>
      verifyReleaseAssets("v2.2.8", listing([...names, "GogMeet-2.2.7-x64.exe"])),
    ).toThrow("unexpected: GogMeet-2.2.7-x64.exe");
  });

  it.each([
    ["empty", "latest.yml\t0\tuploaded"],
    ["unfinished", "latest.yml\t2048\tstarter"],
  ])("rejects an %s upload", (_name, line) => {
    const others = listing(names.filter((name) => name !== "latest.yml"));

    expect(() => verifyReleaseAssets("v2.2.8", `${others}\n${line}`)).toThrow(
      "incomplete: latest.yml",
    );
  });
});