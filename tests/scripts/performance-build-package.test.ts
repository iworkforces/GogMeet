import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { perfTestFolder, runHarness } from "../helpers/perf-script.js";
import {
  inventoryDir,
  measureBuildPackage,
  removeGenerated,
} from "../../scripts/performance/measure-build-package.mjs";

const HOSTS = [
  { platform: "darwin", arch: "arm64", script: "package:mac:dir" },
  { platform: "darwin", arch: "x64", script: "package:mac:dir" },
  { platform: "win32", arch: "x64", script: "package:win:dir" },
  { platform: "win32", arch: "arm64", script: "package:win:dir" },
];

/** A repository whose build and package commands only write a file. */
function fakeRepository(statusOf: (command: string, call: number) => number = () => 0) {
  const root = perfTestFolder();
  const calls: string[] = [];
  const libExistedAtBuild: boolean[] = [];
  const run = (args: readonly string[]): number => {
    const [, command = "", output = ""] = args;
    calls.push(command);
    const status = statusOf(command, calls.length);
    if (command === "build") libExistedAtBuild.push(existsSync(join(root, "lib")));
    const folder = command === "build" ? "lib" : (output.split("=")[1] ?? "");
    if (status === 0) {
      mkdirSync(join(root, folder), { recursive: true });
      writeFileSync(join(root, folder, "output"), "x".repeat(command === "build" ? 10 : 100));
    }
    return status;
  };
  return { root, calls, libExistedAtBuild, run };
}

describe("perf:build-package", () => {
  it("inventories directories without throwing on missing", () => {
    const inv = inventoryDir(join(perfTestFolder(), "this-dir-should-not-exist-xyz"));
    expect(inv.fileCount).toBe(0);
  });

  it.skipIf(process.platform === "win32")("counts files behind a symlink once", () => {
    // Every macOS framework links `Versions/Current` to its real folder.
    const dir = perfTestFolder();
    mkdirSync(join(dir, "A"));
    writeFileSync(join(dir, "A", "binary"), "x".repeat(1000));
    symlinkSync("A", join(dir, "Current"));
    expect(inventoryDir(dir).totalBytes).toBeLessThan(1100);
  });

  it("writes no samples without GOGMEET_PERF_RUN_BUILD=1 and says which variable is missing", () => {
    const result = runHarness("measure-build-package.mjs");
    expect(result.status).toBe(0);
    const receipts = JSON.parse(result.stdout);
    expect(receipts).toHaveLength(HOSTS.length);
    for (const r of receipts) {
      expect(r).toMatchObject({
        experiment: "build-package-baseline",
        status: "blocked",
        reason: "requires-GOGMEET_PERF_RUN_BUILD=1",
        cleanBuildSamples: [],
        cleanBuildStats: null,
        packageSamples: [],
        productChange: "none",
      });
    }
  });

  it.each(HOSTS)(
    "attaches five clean builds and one package to $platform $arch only",
    ({ platform, arch, script }) => {
      const repo = fakeRepository();
      mkdirSync(join(repo.root, "lib"));
      const { receipts, exitCode } = measureBuildPackage({ ...repo, platform, arch });

      expect(exitCode).toBe(0);
      expect(repo.calls).toEqual(["build", "build", "build", "build", "build", script]);
      expect(repo.libExistedAtBuild).toEqual([false, false, false, false, false]);
      for (const receipt of receipts) {
        expect(receipt.productChange).toBe("none");
        if (receipt.platform === platform && receipt.arch === arch) {
          expect(receipt).toMatchObject({ status: "rejected", reason: "baseline-only" });
          expect(receipt.cleanBuildSamples).toHaveLength(5);
          expect(receipt.cleanBuildSamples[0]).toMatchObject({ fileCount: 1, totalBytes: 10 });
          expect(receipt.cleanBuildStats).toMatchObject({ sampleCount: 5 });
          expect(receipt.cleanBuildStats.p95).toBe(
            Math.max(
              ...receipt.cleanBuildSamples.map((s: { durationMs: number }) => s.durationMs),
            ),
          );
          expect(receipt.packageSamples).toHaveLength(1);
          expect(receipt.packageSamples[0]).toMatchObject({ fileCount: 1, totalBytes: 100 });
        } else {
          expect(receipt).toMatchObject({
            status: "blocked",
            reason: "not-running-on-target-host",
            cleanBuildSamples: [],
            packageSamples: [],
          });
        }
      }
    },
  );

  it("runs nothing on a system we do not package for", () => {
    const repo = fakeRepository();
    const { receipts, exitCode } = measureBuildPackage({ ...repo, platform: "linux", arch: "x64" });
    expect(exitCode).toBe(0);
    expect(repo.calls).toEqual([]);
    expect(receipts.every((r: { status: string }) => r.status === "blocked")).toBe(true);
  });

  it.each([
    ["build-failed", "build", 2, 1, 0],
    ["package-failed", "package:mac:dir", 6, 5, 0],
  ])("stops with %s and keeps what was measured", (reason, failing, at, builds, packages) => {
    const repo = fakeRepository((command, call) => (command === failing && call === at ? 7 : 0));
    const { receipts, exitCode } = measureBuildPackage({
      ...repo,
      platform: "darwin",
      arch: "arm64",
    });
    expect(exitCode).toBe(1);
    expect(repo.calls).toHaveLength(at);
    expect(receipts[0]).toMatchObject({ status: "rejected", reason, productChange: "none" });
    expect(receipts[0].cleanBuildSamples).toHaveLength(builds);
    expect(receipts[0].packageSamples).toHaveLength(packages);
  });

  it("does not time a package command that leaves no artifacts", () => {
    const repo = fakeRepository();
    const { receipts, exitCode } = measureBuildPackage({
      root: repo.root,
      platform: "darwin",
      arch: "arm64",
      run: (args: readonly string[]) => (args[1] === "build" ? repo.run(args) : 0),
    });
    expect(exitCode).toBe(1);
    expect(receipts[0]).toMatchObject({ reason: "package-failed", packageSamples: [] });
  });

  it.each([0, 7])("removes only lib and its own package folder (package exit %i)", (status) => {
    const repo = fakeRepository((command) => (command === "build" ? 0 : status));
    mkdirSync(join(repo.root, "dist/mac-arm64"), { recursive: true });
    writeFileSync(join(repo.root, "dist/mac-arm64/release"), "keep");
    writeFileSync(join(repo.root, "source"), "keep");
    measureBuildPackage({ ...repo, platform: "darwin", arch: "arm64" });
    expect(readdirSync(join(repo.root, "dist"))).toEqual(["mac-arm64"]);
    expect(readdirSync(join(repo.root, "dist/mac-arm64"))).toEqual(["release"]);
    expect(existsSync(join(repo.root, "source"))).toBe(true);
  });

  it("refuses to delete the repository itself or anything outside it", () => {
    const parent = perfTestFolder();
    const root = join(parent, "repo");
    mkdirSync(root);
    mkdirSync(join(parent, "outside/lib"), { recursive: true });
    for (const path of [root, parent, join(root, "../outside/lib")]) {
      expect(() => removeGenerated(root, path)).toThrow(/outside the repository/);
    }
    expect(existsSync(join(parent, "outside/lib"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("does not follow a folder that leads outside", () => {
    const parent = perfTestFolder();
    const root = join(parent, "repo");
    mkdirSync(root);
    mkdirSync(join(parent, "elsewhere/lib"), { recursive: true });
    symlinkSync(join(parent, "elsewhere"), join(root, "dist"));
    symlinkSync(join(parent, "elsewhere/lib"), join(root, "lib"));
    expect(() => removeGenerated(root, join(root, "dist/lib"))).toThrow(/outside the repository/);
    removeGenerated(root, join(root, "lib"));
    expect(existsSync(join(root, "lib"))).toBe(false);
    expect(existsSync(join(parent, "elsewhere/lib"))).toBe(true);
  });

  it.skipIf(process.platform === "win32" || process.platform === "linux")(
    "runs the real commands of the repository and keeps their output out of the receipt",
    () => {
      const bin = perfTestFolder();
      writeFileSync(
        join(bin, "bun"),
        '#!/bin/sh\necho "command output: $*"\n' +
          'if [ "$2" = build ]; then mkdir -p lib && echo built > lib/index.cjs; else exit 3; fi\n',
        { mode: 0o755 },
      );
      const cwd = perfTestFolder();
      const run = runHarness("measure-build-package.mjs", {
        cwd,
        env: {
          GOGMEET_PERF_RUN_BUILD: "1",
          PATH: `${bin}${delimiter}${process.env["PATH"]}`,
        },
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("command output: run package:mac:dir");
      expect(run.receiptText).not.toContain("command output");
      expect(run.stdout).toBe(run.receiptText);
      const measured = JSON.parse(run.receiptText).filter(
        (r: { status: string }) => r.status !== "blocked",
      );
      expect(measured).toHaveLength(1);
      expect(measured[0]).toMatchObject({ arch: process.arch, reason: "package-failed" });
      expect(readFileSync(join(cwd, "lib/index.cjs"), "utf8")).toBe("built\n");
    },
  );
});
