import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readWorkflow, runStep, workflowJob } from "./workflow-steps.js";

const workflows = [
  ["release.yml", "release-mac", "release-win"],
  ["beta-release.yml", "beta-mac", "beta-win"],
] as const;

/** Anything that creates, changes or fills a GitHub Release. */
const RELEASE_WRITE = /action-gh-release@|gh release (?:create|edit|upload)|gh api .*--method/;

const indexOf = (steps: readonly string[], pattern: RegExp): number =>
  steps.findIndex((step) => pattern.test(step));

function expectOrder(steps: readonly string[], patterns: readonly RegExp[]): void {
  const indices = patterns.map((pattern) => indexOf(steps, pattern));
  expect(
    indices.every((index) => index >= 0),
    `missing step, found ${indices.join()}`,
  ).toBe(true);
  expect(indices).toEqual([...indices].sort((left, right) => left - right));
}

describe.each(workflows)("%s Windows release policy", (file, _macJob, jobName) => {
  const { job, steps } = workflowJob(file, jobName);
  const signingSteps = steps.filter((step) =>
    /^          WIN_CSC_LINK: \$\{\{ secrets\.WIN_CSC_LINK \}\}$/m.test(step),
  );

  it.each([
    [
      "both credentials",
      "fixture-link",
      "fixture-password",
      ["CSC_LINK=fixture-link", "CSC_KEY_PASSWORD=fixture-password", "REQUIRE_WIN_SIGN=1"],
    ],
    ["missing link", "", "fixture-password", []],
    ["missing password", "fixture-link", "", []],
    ["missing both", "", "", []],
  ])("exports signing variables only with %s", (_case, link, password, expected) => {
    expect(signingSteps).toHaveLength(1);
    const signing = signingSteps[0] ?? "";
    expect(signing).toMatch(
      /^          WIN_CSC_KEY_PASSWORD: \$\{\{ secrets\.WIN_CSC_KEY_PASSWORD \}\}$/m,
    );
    expect(signing).not.toMatch(/^        if:/m);
    expect(job.replace(signing, "")).not.toMatch(/REQUIRE_WIN_SIGN|CSC_LINK=|CSC_KEY_PASSWORD=/);

    const directory = mkdtempSync(join(tmpdir(), "gogmeet-win-signing-policy-"));
    try {
      const envFile = join(directory, "github-env");
      writeFileSync(envFile, "");
      const result = runStep(signing, {
        env: {
          WIN_CSC_LINK: link,
          WIN_CSC_KEY_PASSWORD: password,
          GITHUB_ENV: envFile.replaceAll("\\", "/"),
        },
      });

      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(envFile, "utf8").split("\n")).toEqual([...expected, ""]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("builds both arches, merges updater metadata, verifies, then hands over", () => {
    expect(job).toMatch(/^\s*runs-on: windows-latest$/m);
    expect(job).toMatch(/^\s*shell: bash$/m);
    const sequence = [
      /^        run: bun run package:win:x64$/m,
      /^        run: bun run package:win:arm64$/m,
      /^        run: bun run merge:windows-latest-yml$/m,
      /^        run: bun run verify:windows-release$/m,
      /^ {10,}> dist\/SHA256SUMS-win\.txt$/m,
      /^        uses: actions\/upload-artifact@/m,
    ];
    expectOrder(steps, sequence);
    for (const pattern of sequence) {
      expect(steps[indexOf(steps, pattern)]).not.toMatch(/^        if:/m);
    }
    expect(indexOf(steps, /package:win:x64$/m)).toBeGreaterThan(
      steps.indexOf(signingSteps[0] ?? ""),
    );

    const verifier = steps[indexOf(steps, /verify:windows-release$/m)] ?? "";
    expect(verifier).toMatch(/^          REQUIRE_UPDATER_YML: ["']1["']$/m);
  });

  it("gives the Google client ID to both builds and to the check that looks for it", () => {
    for (const command of ["package:win:x64", "package:win:arm64", "verify:windows-release"]) {
      expect(steps[indexOf(steps, new RegExp(`bun run ${command}$`, "m"))]).toMatch(
        /^          GOOGLE_OAUTH_CLIENT_ID: \$\{\{ secrets\.GOOGLE_OAUTH_CLIENT_ID \}\}$/m,
      );
    }
  });
});

describe.each(workflows)("%s macOS release policy", (file, jobName) => {
  const { job, steps } = workflowJob(file, jobName);

  it("packages, verifies, then hands over", () => {
    expect(job).toMatch(/^\s*runs-on: macos-latest$/m);
    expectOrder(steps, [
      /^        run: bun run package:mac$/m,
      /^        run: bun run verify:macos-release --inventory-only$/m,
      /^        run: bun run verify:macos-release$/m,
      /^ {10,}> dist\/SHA256SUMS-mac\.txt$/m,
      /^        uses: actions\/upload-artifact@/m,
    ]);
  });

  it("checks the inventory of every build and the signature of signed ones", () => {
    const inventory = steps[indexOf(steps, /--inventory-only$/m)] ?? "";
    const signed = steps[indexOf(steps, /verify:macos-release$/m)] ?? "";

    expect(inventory).not.toMatch(/^        if:/m);
    expect(signed).toMatch(/^        if: steps\.signing\.outputs\.mode == 'signed'$/m);
  });
});

describe.each(workflows)("%s publishing policy", (file, macJob, winJob) => {
  const workflow = readWorkflow(file);
  const { job, steps } = workflowJob(file, "publish");
  const upload = steps.find((step) => /action-gh-release@/.test(step)) ?? "";

  it("waits for both platforms and publishes a complete draft as its last step", () => {
    expect(job).toContain(`needs: [prepare, ${macJob}, ${winJob}]`);
    expect(job).not.toMatch(/^    if:/m);
    expectOrder(steps, [
      /^        uses: actions\/download-artifact@/m,
      /^        uses: softprops\/action-gh-release@/m,
      /node scripts\/verify-release-assets\.mjs/,
      /gh release edit "\$TAG" --draft=false/,
    ]);
    expect(steps.at(-1)).toMatch(/gh release edit "\$TAG" --draft=false/);
    expect(steps.join("")).not.toMatch(/^        if:/m);
    expect(workflow.match(/--draft=false/g)).toHaveLength(1);
  });

  it("keeps the upload a draft and fails on a missing file", () => {
    expect(upload).toMatch(/^          draft: true$/m);
    expect(upload).toMatch(/^          fail_on_unmatched_files: true$/m);
    const files = upload.split(/^          files: \|\n/m)[1]?.trim().split(/\s+/);
    expect(files).toEqual([
      "dist/GogMeet-*-arm64.dmg",
      "dist/GogMeet-*-arm64.zip",
      "dist/GogMeet-*-arm64.zip.blockmap",
      "dist/GogMeet-*-x64.dmg",
      "dist/GogMeet-*-x64.zip",
      "dist/GogMeet-*-x64.zip.blockmap",
      "dist/latest-mac.yml",
      "dist/SHA256SUMS-mac.txt",
      "dist/GogMeet-*-x64.exe",
      "dist/GogMeet-*-x64.exe.blockmap",
      "dist/GogMeet-*-arm64.exe",
      "dist/GogMeet-*-arm64.exe.blockmap",
      "dist/GogMeet-*-x64-portable.exe",
      "dist/GogMeet-*-arm64-portable.exe",
      "dist/latest.yml",
      "dist/SHA256SUMS-win.txt",
    ]);
  });

  it("hands over exactly the files that are uploaded", () => {
    const handedOver = [macJob, winJob].flatMap((name) => {
      const step = workflowJob(file, name).steps.find((item) => /upload-artifact@/.test(item));
      expect(step).toMatch(/^          if-no-files-found: error$/m);
      return step?.split(/^          path: \|\n/m)[1]?.trim().split(/\s+/) ?? [];
    });

    const uploaded = upload.split(/^          files: \|\n/m)[1]?.trim().split(/\s+/) ?? [];
    expect(handedOver.sort()).toEqual([...uploaded].sort());
  });

  it("touches GitHub Releases in the publish job only", () => {
    for (const name of ["prepare", macJob, winJob]) {
      expect(workflowJob(file, name).job).not.toMatch(RELEASE_WRITE);
    }
  });

  it("limits the write permission and keeps signing secrets out of the last job", () => {
    expect(workflow).toMatch(/^permissions:\n  contents: read\n/m);
    for (const [name, writes] of [
      ["prepare", true],
      [macJob, false],
      [winJob, false],
      ["publish", true],
    ] as const) {
      expect(/^      contents: write$/m.test(workflowJob(file, name).job), name).toBe(writes);
    }
    expect(job).not.toContain("secrets.");
  });

  it("runs the small jobs on Linux and pins every action", () => {
    for (const name of ["prepare", "publish"]) {
      expect(workflowJob(file, name).job).toMatch(/^    runs-on: ubuntu-latest$/m);
    }
    for (const [, reference] of workflow.matchAll(/uses: (\S+.*)$/gm)) {
      expect(reference).toMatch(/^[\w/-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
  });
});

describe("release visibility", () => {
  it("marks only official releases as latest", () => {
    const last = (file: string): string => workflowJob(file, "publish").steps.at(-1) ?? "";

    expect(last("release.yml")).toMatch(/--draft=false --latest$/m);
    expect(last("beta-release.yml")).toMatch(/--draft=false --prerelease --latest=false$/m);
  });

  it("runs official releases one at a time and ignores prerelease tags", () => {
    const workflow = readWorkflow("release.yml");

    expect(workflow).toMatch(/^    tags:\n      - "v\*"\n      - "!v\*-\*"\n/m);
    expect(workflow).toMatch(
      /^concurrency:\n  group: official-release\n  queue: max\n  cancel-in-progress: false\n/m,
    );
  });
});
