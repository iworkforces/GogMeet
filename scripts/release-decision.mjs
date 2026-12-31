#!/usr/bin/env node
/**
 * Decide what the official release workflow does with a push.
 *
 * Usage:
 *   node scripts/release-decision.mjs --ref refs/heads/main --version 2.2.8 \
 *     --remote-tag "$(git ls-remote origin refs/tags/v2.2.8)" --release-drafts false
 *
 * --remote-tag      `git ls-remote` output for the tag, empty when it does not exist
 * --release-drafts  the draft flag of every release with that tag, one per line
 *
 * Prints GITHUB_OUTPUT lines: run_release, create_tag, tag, reason.
 */
import { parseArgs } from "node:util";
import { isMainScript } from "./entrypoint.mjs";

/**
 * @param {string} draftFlags
 * @returns {"none" | "draft" | "published"}
 */
export function releaseState(draftFlags) {
  const flags = draftFlags.split(/\s+/).filter(Boolean);
  const unexpected = flags.find((flag) => flag !== "true" && flag !== "false");
  if (unexpected !== undefined) {
    throw new Error(`Unexpected release state: ${unexpected}`);
  }
  if (flags.includes("false")) return "published";
  return flags.length > 0 ? "draft" : "none";
}

/**
 * @param {{ ref: string, version: string, tagExists: boolean, release: "none" | "draft" | "published" }} state
 * @returns {{ runRelease: boolean, createTag: boolean, tag: string, reason: string }}
 */
export function decideRelease({ ref, version, tagExists, release }) {
  const pushedTag = ref.startsWith("refs/tags/") ? ref.slice("refs/tags/".length) : null;
  const tag = pushedTag ?? `v${version}`;
  const skip = (reason) => ({ runRelease: false, createTag: false, tag, reason });

  if (pushedTag?.includes("-")) {
    return skip(`${tag} is a prerelease tag, so no official release was built.`);
  }
  if (tag !== `v${version}`) {
    throw new Error(`Release tag ${tag} does not match package.json version ${version}`);
  }
  if (version.includes("-")) {
    throw new Error(
      `package.json version for an official release must be X.Y.Z without prerelease suffix, got ${version}`,
    );
  }
  if (release === "published") {
    return skip(
      `${tag} is already published, so nothing was built. Bump the version in package.json to release again.`,
    );
  }
  return {
    runRelease: true,
    createTag: !tagExists,
    tag,
    reason:
      release === "draft"
        ? `Finishing the draft release ${tag}.`
        : `Building ${tag} from ${tagExists ? "its existing tag" : "a new tag"}.`,
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      ref: { type: "string" },
      version: { type: "string" },
      "remote-tag": { type: "string" },
      "release-drafts": { type: "string" },
    },
  });
  const required = (name) => {
    const value = values[name];
    if (value === undefined) throw new Error(`--${name} is required`);
    return value;
  };
  const decision = decideRelease({
    ref: required("ref"),
    version: required("version"),
    tagExists: required("remote-tag").trim() !== "",
    release: releaseState(required("release-drafts")),
  });
  console.log(`run_release=${decision.runRelease}`);
  console.log(`create_tag=${decision.createTag}`);
  console.log(`tag=${decision.tag}`);
  console.log(`reason=${decision.reason}`);
}

if (isMainScript(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}