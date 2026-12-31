import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { perfTestFolder, runPerfScript, type PerfScriptRun } from "../helpers/perf-script.js";

interface Fingerprint {
  readonly HEAD: string;
  readonly trackedDiffSha256: string;
  readonly untrackedManifestSha256: string;
  readonly untrackedCount: number;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
    stdio: "ignore",
  });
}

function put(repo: string, path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

function temporaryRepo(): string {
  const repo = perfTestFolder();
  put(repo, "src/tracked.txt", "one\ntwo\nthree\n");
  put(repo, ".gitignore", "*.ignored\n");
  git(repo, "init", "--quiet");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "base");
  return repo;
}

function run(cwd: string, env: Record<string, string> = {}): PerfScriptRun {
  return runPerfScript("workspace-fingerprint.mjs", { cwd, env });
}

function fingerprint(cwd: string, env?: Record<string, string>): Fingerprint {
  const result = run(cwd, env);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

describe("perf:workspace-fingerprint", () => {
  it("prints HEAD, two sha256 digests and the untracked count", () => {
    const out = fingerprint(temporaryRepo());
    expect(Object.keys(out)).toEqual([
      "HEAD",
      "trackedDiffSha256",
      "untrackedManifestSha256",
      "untrackedCount",
    ]);
    expect(out.HEAD).toMatch(/^[a-f0-9]{40}$/);
    expect(out.trackedDiffSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(out.untrackedManifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(out.untrackedCount).toBe(0);
  });

  it.each(["src/renderer/lib/new.ts", "src/dist/new.ts", "tests/coverage/new.ts"])(
    "changes when the untracked file %s is added or edited",
    (path) => {
      const repo = temporaryRepo();
      const before = fingerprint(repo);
      put(repo, path, "export const a = 1;\n");
      const added = fingerprint(repo);
      put(repo, path, "export const a = 2;\n");
      const edited = fingerprint(repo);

      expect(added.untrackedCount).toBe(1);
      expect(added.untrackedManifestSha256).not.toBe(before.untrackedManifestSha256);
      expect(edited.untrackedManifestSha256).not.toBe(added.untrackedManifestSha256);
    },
  );

  it("ignores generated output at the top of the repository and ignored files", () => {
    const repo = temporaryRepo();
    const before = fingerprint(repo);
    for (const path of [
      "lib/main/index.cjs",
      "dist/app.zip",
      "coverage/index.html",
      "node_modules/pkg/index.js",
      ".omo/evidence/task/receipt.json",
      ".eslintcache",
      "src/tsconfig.tsbuildinfo",
      "src/local.ignored",
    ]) {
      put(repo, path, "generated");
    }
    expect(fingerprint(repo)).toEqual(before);
  });

  it("hashes files whose names Git would quote", () => {
    const repo = temporaryRepo();
    const names = ["docs/Übersicht – café.md"];
    // Windows forbids these characters in file names.
    if (process.platform !== "win32") {
      names.push(" leading", "trailing ", 'quo"te', "line\nbreak");
    }
    let last = fingerprint(repo);
    for (const [index, name] of names.entries()) {
      put(repo, name, "first");
      const added = fingerprint(repo);
      expect(added.untrackedCount).toBe(index + 1);
      put(repo, name, "second");
      const edited = fingerprint(repo);
      expect(new Set([last, added, edited].map((f) => f.untrackedManifestSha256)).size).toBe(3);
      last = edited;
    }
  });

  it.skipIf(process.platform === "win32")("stops with the path of an unreadable file", () => {
    const repo = temporaryRepo();
    put(repo, "src/locked.ts", "secret");
    chmodSync(join(repo, "src/locked.ts"), 0o000);
    const result = run(repo);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/locked.ts");
    expect(result.stdout).toBe("");
  });

  it("stops on an embedded repository, whose content Git does not list", () => {
    const repo = temporaryRepo();
    put(repo, "vendored/file.txt", "content");
    git(join(repo, "vendored"), "init", "--quiet");
    const result = run(repo);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("vendored/");
    expect(result.stdout).toBe("");
  });

  it.skipIf(process.platform === "win32")("hashes the target of a symlink, as Git does", () => {
    const repo = temporaryRepo();
    symlinkSync("src/missing.ts", join(repo, "dangling"));
    const first = fingerprint(repo);
    const other = temporaryRepo();
    symlinkSync("src/elsewhere.ts", join(other, "dangling"));
    expect(first.untrackedCount).toBe(1);
    expect(fingerprint(other).untrackedManifestSha256).not.toBe(first.untrackedManifestSha256);
  });

  it("gives the same result on a repeated run and from a subfolder", () => {
    const repo = temporaryRepo();
    put(repo, "src/tracked.txt", "one\nchanged\nthree\n");
    put(repo, "src/new.ts", "export {};\n");
    put(repo, "top.ts", "export {};\n");
    const first = fingerprint(repo);
    expect(first.untrackedCount).toBe(2);
    expect(fingerprint(repo)).toEqual(first);
    expect(fingerprint(join(repo, "src"))).toEqual(first);
  });

  it("does not depend on the developer's own diff settings", () => {
    const repo = temporaryRepo();
    put(repo, "src/tracked.txt", "one\nchanged\nthree\n");
    put(repo, "src/Übersicht.txt", "new\n");
    git(repo, "add", "--intent-to-add", "src/Übersicht.txt");
    const plain = fingerprint(repo);
    const home = perfTestFolder();
    const order = join(home, "order").replaceAll("\\", "/");
    writeFileSync(order, "*bersicht*\n");
    const attributes = join(home, "attributes").replaceAll("\\", "/");
    writeFileSync(attributes, "*.txt diff=constant\n");
    writeFileSync(
      join(home, "gitconfig"),
      [
        "[core]",
        `attributesFile = ${attributes}`,
        "quotePath = false",
        "[color]",
        "ui = always",
        "[diff]",
        "external = echo external",
        "noprefix = true",
        `orderFile = ${order}`,
        "context = 0",
        '[diff "constant"]',
        "textconv = echo constant",
      ].join("\n"),
    );
    expect(fingerprint(repo, { GIT_CONFIG_GLOBAL: join(home, "gitconfig") })).toEqual(plain);
  });
});