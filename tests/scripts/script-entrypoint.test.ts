import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isMainScript } from "../../scripts/entrypoint.mjs";

const scriptsDir = new URL("../../scripts/", import.meta.url);
const cliScripts = [
  "verify-windows-release.mjs",
  "verify-macos-release.mjs",
  "merge-windows-latest-yml.mjs",
  "next-beta-tag.mjs",
  "validate-node.mjs",
] as const;

describe("release script entrypoints", () => {
  let workDir = "";
  let projectDir = "";
  let linkedDir = "";

  beforeAll(() => {
    workDir = realpathSync(mkdtempSync(join(tmpdir(), "gogmeet-entrypoint-")));
    // The scripts read package.json and dist/ next to themselves, so a copy keeps
    // the checkout's own dist/ out of the test.
    projectDir = join(workDir, "real project é");
    linkedDir = join(workDir, "linked project ü");
    mkdirSync(join(projectDir, "scripts"), { recursive: true });
    mkdirSync(join(projectDir, "dist"));
    writeFileSync(
      join(projectDir, "package.json"),
      JSON.stringify({ type: "module", productName: "GogMeet", version: "9.8.7" }),
    );
    for (const name of readdirSync(scriptsDir)) {
      if (name.endsWith(".mjs")) {
        copyFileSync(new URL(name, scriptsDir), join(projectDir, "scripts", name));
      }
    }
    // A junction needs no extra rights on Windows; other systems ignore the type.
    symlinkSync(projectDir, linkedDir, "junction");
  });

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  function run(entry: string): { status: number | null; stdout: string; stderr: string } {
    const { REQUIRE_WIN_SIGN: _sign, REQUIRE_UPDATER_YML: _yml, ...environment } = process.env;
    const child = spawnSync(process.execPath, [entry], {
      env: { ...environment, NODE_VALIDATE_SKIP_GENERATE: "1" },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(child.error).toBeUndefined();
    return { status: child.status, stdout: child.stdout, stderr: child.stderr };
  }

  it.each(cliScripts)("%s behaves the same through a symlinked folder", (name) => {
    const direct = run(join(projectDir, "scripts", name));
    const linked = run(join(linkedDir, "scripts", name));

    expect(`${direct.stdout}${direct.stderr}`).not.toBe("");
    expect(linked).toEqual(direct);
  });

  it("fails a verifier started through a link when dist is empty", () => {
    const result = run(join(linkedDir, "scripts", "verify-windows-release.mjs"));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Missing Windows artifacts for v9.8.7");
  });

  it.each(cliScripts)("%s stays silent when it is imported", (name) => {
    const importer = join(projectDir, `import-${name}`);
    writeFileSync(importer, `await import("./scripts/${name}");\n`);

    expect(run(importer)).toEqual({ status: 0, stdout: "", stderr: "" });
  });

  it("is not the main script when argv[1] is missing or cannot be resolved", () => {
    const moduleUrl = pathToFileURL(join(projectDir, "scripts", "next-beta-tag.mjs")).href;

    expect(isMainScript(moduleUrl, undefined)).toBe(false);
    expect(isMainScript(moduleUrl, join(workDir, "missing", "next-beta-tag.mjs"))).toBe(false);
    expect(isMainScript(moduleUrl, join(linkedDir, "scripts", "next-beta-tag.mjs"))).toBe(true);
  });
});