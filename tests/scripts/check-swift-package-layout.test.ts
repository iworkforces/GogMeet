import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

const root = join(import.meta.dirname, "../..");
const script = join(root, "scripts/check-swift-package-layout.mjs");
const realConfig = readFileSync(join(root, "electron-builder.yml"), "utf8");

const EVENTS = "src/main/googlemeet-events.swift";
const IDENTITY = "src/main/swift/event-occurrence-identity.swift";
const BROKEN = [EVENTS, IDENTITY].flatMap((path) =>
  (["files", "asarUnpack"] as const).map((list) => ({ path, list })),
);

type CheckRun = {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

function check(...args: readonly string[]): CheckRun {
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
  });
  return { status, stdout, stderr };
}

function tempConfigPath(): string {
  const folder = mkdtempSync(join(tmpdir(), "gogmeet-swift-layout-"));
  onTestFinished(() => {
    rmSync(folder, { recursive: true, force: true });
  });
  return join(folder, "electron-builder.yml");
}

function checkConfig(text: string): CheckRun {
  const config = tempConfigPath();
  writeFileSync(config, text);
  return check(config);
}

/** The real config with every entry `path` of one top-level list replaced. */
function editList(list: string, path: string, replacement: string): string {
  let inList = false;
  let edits = 0;
  const text = realConfig
    .split("\n")
    .flatMap((line) => {
      if (/^\S/.test(line) && !line.startsWith("#")) inList = line.startsWith(`${list}:`);
      if (!inList || line.replaceAll('"', "").trim() !== `- ${path}`) return [line];
      edits += 1;
      return replacement === "" ? [] : [replacement];
    })
    .join("\n");
  expect(edits, `${path} under ${list}`).toBe(1);
  return text;
}

describe("check-swift-package-layout", () => {
  it("accepts the config of the repository", () => {
    expect(check()).toMatchObject({ status: 0, stderr: "" });
    expect(checkConfig(realConfig)).toMatchObject({ status: 0, stderr: "" });
  });

  it.each(BROKEN)("names $path when $list lacks it, and nothing else", ({ path, list }) => {
    const { status, stderr } = checkConfig(editList(list, path, ""));

    expect(status).toBe(1);
    expect(stderr.trim().split("\n")).toEqual([
      expect.stringContaining(`${list} does not list ${path}`),
    ]);
  });

  it.each(BROKEN)("does not count a comment with $path under $list", ({ path, list }) => {
    const { status, stderr } = checkConfig(editList(list, path, `  # - ${path}`));

    expect(status).toBe(1);
    expect(stderr).toContain(`${list} does not list ${path}`);
  });

  it("does not count the paths under another key", () => {
    const { status, stderr } = checkConfig(
      [
        "extraFiles:",
        `  - ${EVENTS}`,
        `  - ${IDENTITY}`,
        "mac:",
        "  asarUnpack:",
        `    - ${EVENTS}`,
      ].join("\n"),
    );

    expect(status).toBe(1);
    expect(stderr.trim().split("\n")).toHaveLength(BROKEN.length);
    for (const { path, list } of BROKEN) {
      expect(stderr).toContain(`${list} does not list ${path}`);
    }
  });

  it("fails on a config that is missing or is not YAML", () => {
    const missing = tempConfigPath();
    const unreadable = check(missing);
    expect(unreadable.status).toBe(1);
    expect(unreadable.stderr).toContain(missing);

    const malformed = checkConfig("files: [\n");
    expect(malformed.status).toBe(1);
    expect(malformed.stderr).toContain("YAMLException");
  });
});
