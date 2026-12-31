import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runStep, stepNamed, workflowJob } from "./workflow-steps.js";

const root = new URL("../../", import.meta.url);
const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
  version: string;
};
const base = version.split("-")[0];
const tag = `v${version}`;

/**
 * bash reads this file before the step script. The functions stand in for GitHub:
 * REMOTE_TAGS and LOCAL_TAGS hold tag names, RELEASES the draft flags of the tag.
 */
const STUBS = `
matching() { for name in $1; do if [[ "$name" == $2 ]]; then echo "$name"; fi; done; }
gh() {
  if [ "$FAILING" = gh ]; then echo "HTTP 503" >&2; return 1; fi
  printf '%s' "$RELEASES"
}
git() {
  if [ "$FAILING" = git ] && [ "$1" = ls-remote ]; then return 128; fi
  case "$1" in
    tag) matching "$LOCAL_TAGS" "$3" ;;
    ls-remote)
      for name in $(matching "$REMOTE_TAGS" "$(basename "\${@: -1}")"); do
        printf 'abc123\\trefs/tags/%s\\n' "$name"
      done ;;
    rev-parse) echo abc123 ;;
  esac
}
`;

describe("release workflow shell steps", () => {
  let directory: string;

  const run = (
    [file, job, step]: readonly [string, string, string],
    env: Record<string, string>,
  ): { status: number | null; text: string; outputs: Record<string, string>; summary: string } => {
    const path = (name: string): string => join(directory, name).replaceAll("\\", "/");
    const result = runStep(stepNamed(workflowJob(file, job).steps, step), {
      cwd: fileURLToPath(root),
      env: {
        BASH_ENV: path("stubs.sh"),
        GITHUB_OUTPUT: path("output"),
        GITHUB_STEP_SUMMARY: path("summary"),
        GITHUB_REPOSITORY: "owner/repo",
        REMOTE_TAGS: "",
        LOCAL_TAGS: "",
        RELEASES: "",
        FAILING: "",
        ...env,
      },
    });
    const outputs = Object.fromEntries(
      readFileSync(join(directory, "output"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    return {
      status: result.status,
      text: result.stdout + result.stderr,
      outputs,
      summary: readFileSync(join(directory, "summary"), "utf8"),
    };
  };

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "gogmeet-release-steps-"));
    writeFileSync(join(directory, "stubs.sh"), STUBS);
    writeFileSync(join(directory, "output"), "");
    writeFileSync(join(directory, "summary"), "");
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  describe("release.yml prepare", () => {
    const step = ["release.yml", "prepare", "Resolve whether to run official release"] as const;
    const main = { GITHUB_REF: "refs/heads/main", GITHUB_REF_NAME: "main" };

    it.each([
      ["a new version", {}, "true", "true"],
      ["a tag without a release", { REMOTE_TAGS: tag }, "true", "false"],
      ["a tag with a draft", { REMOTE_TAGS: tag, RELEASES: "true" }, "true", "false"],
      ["a published version", { REMOTE_TAGS: tag, RELEASES: "false" }, "false", "false"],
    ])("decides on %s", (_name, state, runRelease, createTag) => {
      const result = run(step, { ...main, ...state });

      expect(result.status, result.text).toBe(0);
      expect(result.outputs).toMatchObject({ run_release: runRelease, create_tag: createTag, tag });
      expect(result.summary).toContain(tag);
    });

    it.each(["gh", "git"])("fails without a decision when %s fails", (command) => {
      const result = run(step, { ...main, FAILING: command });

      expect(result.status).not.toBe(0);
      expect(result.outputs).toEqual({});
    });

    it.each([`v${base}-beta.2`, `v${base}-beta-2`, `v${base}-rc.1`])("skips the tag %s", (name) => {
      const result = run(step, { GITHUB_REF: `refs/tags/${name}`, GITHUB_REF_NAME: name });

      expect(result.status, result.text).toBe(0);
      expect(result.outputs).toMatchObject({ run_release: "false", create_tag: "false" });
    });
  });

  describe("beta-release.yml prepare", () => {
    const step = ["beta-release.yml", "prepare", "Compute next beta version and tag"] as const;

    it.each([
      ["no tags", "", "", 1],
      ["old tags", `v${base}-beta-1`, `v${base}-beta-1 v${base}-beta-2`, 3],
      ["new tags", `v${base}-beta.1`, `v${base}-beta.4`, 5],
      ["both formats", `v${base}-beta-1`, `v${base}-beta.2`, 3],
      ["tags of other versions", "v0.0.1-beta-7", "v0.0.1-beta.8", 1],
    ])("computes the next beta after %s", (_name, local, remote, next) => {
      const result = run(step, { LOCAL_TAGS: local, REMOTE_TAGS: remote });

      expect(result.status, result.text).toBe(0);
      expect(result.outputs).toEqual({
        tag: `v${base}-beta.${next}`,
        app_version: `${base}-beta.${next}`,
        base,
        beta_number: String(next),
      });
    });
  });

  describe.each(["release.yml", "beta-release.yml"])("%s publish", (file) => {
    const step = [file, "publish", "Require that the tag has no public release"] as const;

    it.each([
      ["no release", ""],
      ["a draft", "true"],
    ])("continues with %s and names the tagged commit", (_name, releases) => {
      const result = run(step, { TAG: tag, RELEASES: releases });

      expect(result.status, result.text).toBe(0);
      expect(result.outputs).toEqual({ commit: "abc123" });
    });

    it.each([
      ["the release is public", { RELEASES: "false" }],
      ["GitHub does not answer", { FAILING: "gh" }],
    ])("stops when %s", (_name, state) => {
      expect(run(step, { TAG: tag, ...state }).status).not.toBe(0);
    });
  });
});
