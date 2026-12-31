import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";
import { computeNextBeta } from "../../scripts/next-beta-tag.mjs";

// Resolve from electron-updater so the test uses the library copies the app ships.
const updaterRequire = createRequire(createRequire(import.meta.url).resolve("electron-updater"));
const semver = updaterRequire("semver") as {
  parse: (version: string) => { version: string; prerelease: readonly (string | number)[] } | null;
};

describe("computeNextBeta", () => {
  it("starts at beta.1 when no tags exist", () => {
    expect(computeNextBeta("1.16.0", "")).toEqual({
      base: "1.16.0",
      betaNumber: 1,
      tag: "v1.16.0-beta.1",
      appVersion: "1.16.0-beta.1",
    });
  });

  it.each([
    ["old tags only", ["v2.2.7-beta-1", "v2.2.7-beta-3", "v2.2.7-beta-2"], 4],
    ["new tags only", ["v2.2.7-beta.1", "v2.2.7-beta.10", "v2.2.7-beta.9"], 11],
    ["both formats", ["v2.2.7-beta-1", "v2.2.7-beta.2"], 3],
    [
      "peeled ls-remote entries",
      ["refs/tags/v2.2.7-beta-1", "refs/tags/v2.2.7-beta-1^{}", "refs/tags/v2.2.7-beta.2^{}"],
      3,
    ],
    ["other bases", ["v2.2.6-beta-9", "v2x2.7-beta.9", "v2.2.7-beta.2"], 3],
    ["unrelated suffixes", ["v2.2.7-beta", "v2.2.7-beta.x", "v2.2.7-beta.4.1", "v2.2.7-rc.8"], 1],
  ])("counts %s", (_name, tags, betaNumber) => {
    expect(computeNextBeta("2.2.7", tags.join("\n"))).toMatchObject({
      betaNumber,
      tag: `v2.2.7-beta.${betaNumber}`,
    });
  });

  it("uses v plus the app version, which parses to the beta channel", () => {
    const { tag, appVersion } = computeNextBeta("2.2.7", "v2.2.7-beta-1");

    expect(tag).toBe(`v${appVersion}`);
    expect(semver.parse(tag)).toMatchObject({ version: appVersion, prerelease: ["beta", 2] });
  });

  it("rejects non X.Y.Z base", () => {
    expect(() => computeNextBeta("1.16.0-beta.1", "")).toThrow(/X\.Y\.Z/);
  });
});

describe("updates between betas", () => {
  const { GitHubProvider } = updaterRequire("./providers/GitHubProvider") as {
    GitHubProvider: new (
      options: object,
      updater: object,
      runtimeOptions: object,
    ) => { getLatestVersion: () => Promise<{ tag: string; version: string }> };
  };
  const { HttpError } = updaterRequire("builder-util-runtime") as {
    HttpError: new (status: number, message: string) => Error;
  };

  /** Ask the installed GitHub provider which release it offers to `installed`. */
  async function offeredTag(installed: string, releaseTags: readonly string[]): Promise<string> {
    const currentVersion = semver.parse(installed);
    const request = async ({ path }: { path: string }): Promise<string> => {
      if (path.endsWith("/releases.atom")) {
        const entries = releaseTags.map(
          (tag) =>
            `<entry><link href="https://github.com/o/r/releases/tag/${tag}"/><title>${tag}</title><content>notes</content></entry>`,
        );
        return `<feed>${entries.join("")}</feed>`;
      }
      if (path.endsWith("/releases/latest")) {
        return JSON.stringify({ tag_name: releaseTags.find((tag) => !tag.includes("-")) });
      }
      const channelFile = /\/download\/v([^/]+)\/latest\.yml$/.exec(path);
      if (channelFile === null) throw new HttpError(404, path);
      return `version: ${channelFile[1]}\n`;
    };
    const provider = new GitHubProvider(
      { provider: "github", owner: "o", repo: "r" },
      {
        allowPrerelease: (currentVersion?.prerelease.length ?? 0) > 0,
        channel: null,
        currentVersion,
        fullChangelog: false,
      },
      { platform: "win32", executor: { request } },
    );
    return (await provider.getLatestVersion()).tag;
  }

  it("offers an installed beta the next beta", async () => {
    const next = computeNextBeta("2.2.7", "v2.2.7-beta-1\nv2.2.7-beta-2").tag;

    await expect(offeredTag("2.2.7-beta.2", [next, "v2.2.6"])).resolves.toBe("v2.2.7-beta.3");
  });

  it("never offers a beta to a stable install", async () => {
    await expect(offeredTag("2.2.6", ["v2.2.7-beta.3", "v2.2.6"])).resolves.toBe("v2.2.6");
  });
});