import { describe, expect, it } from "vitest";
import { decideRelease, releaseState } from "../../scripts/release-decision.mjs";

const main = "refs/heads/main";

describe("decideRelease", () => {
  it.each([
    ["no tag", main, false, "none", { runRelease: true, createTag: true }],
    ["tag only", main, true, "none", { runRelease: true, createTag: false }],
    ["draft", main, true, "draft", { runRelease: true, createTag: false }],
    ["published release", main, true, "published", { runRelease: false, createTag: false }],
    ["pushed tag", "refs/tags/v2.2.8", true, "none", { runRelease: true, createTag: false }],
    [
      "pushed tag of a published release",
      "refs/tags/v2.2.8",
      true,
      "published",
      { runRelease: false, createTag: false },
    ],
  ] as const)("%s", (_name, ref, tagExists, release, expected) => {
    const decision = decideRelease({ ref, version: "2.2.8", tagExists, release });

    expect(decision).toMatchObject({ ...expected, tag: "v2.2.8" });
    expect(decision.reason).toContain("v2.2.8");
  });

  it.each(["v2.2.8-beta.2", "v2.2.8-beta-2", "v2.2.8-rc.1"])(
    "never builds the prerelease tag %s as an official release",
    (tag) => {
      expect(
        decideRelease({
          ref: `refs/tags/${tag}`,
          version: "2.2.8",
          tagExists: true,
          release: "none",
        }),
      ).toMatchObject({ runRelease: false, createTag: false, tag });
    },
  );

  it.each(["2.2.8-beta.1", "2.2.8-rc.1"])("rejects %s in package.json on main", (version) => {
    expect(() => decideRelease({ ref: main, version, tagExists: false, release: "none" })).toThrow(
      /prerelease suffix/,
    );
  });

  it("rejects a pushed tag that does not match package.json", () => {
    expect(() =>
      decideRelease({
        ref: "refs/tags/v2.2.9",
        version: "2.2.8",
        tagExists: true,
        release: "none",
      }),
    ).toThrow(/v2\.2\.9 does not match package\.json version 2\.2\.8/);
  });
});

describe("releaseState", () => {
  it.each([
    ["no release", "", "none"],
    ["a draft", "true\n", "draft"],
    ["a published release", "false\n", "published"],
    ["a published release next to a leftover draft", "true\nfalse\n", "published"],
  ])("reads %s", (_name, draftFlags, expected) => {
    expect(releaseState(draftFlags)).toBe(expected);
  });

  it("rejects output that is not a draft flag", () => {
    expect(() => releaseState('{"message":"Not Found"}')).toThrow(/Unexpected release state/);
  });
});