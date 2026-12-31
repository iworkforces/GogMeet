#!/usr/bin/env node
/**
 * Compare the files attached to a draft release with the files it must have.
 *
 * Usage:
 *   node scripts/verify-release-assets.mjs --tag v2.2.8 --assets "$(
 *     gh release view v2.2.8 --json assets --jq '.assets[] | [.name, .size, .state] | @tsv'
 *   )"
 *
 * Exit 0 when the draft is complete; non-zero with every difference otherwise.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isMainScript } from "./entrypoint.mjs";
import {
  expectedMacosContainers,
  expectedMacosMetadata,
} from "./macos-release-verifier-helpers.mjs";
import { expectedWindowsArtifacts, expectedWindowsBlockmaps } from "./verify-windows-release.mjs";

/**
 * @param {string} tag
 * @returns {string[]}
 */
export function expectedReleaseAssets(tag) {
  const { productName } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  const version = tag.slice("v".length);
  const packageInfo = { productName, version };
  return [
    ...expectedMacosContainers(packageInfo).map((artifact) => artifact.name),
    ...expectedMacosMetadata(packageInfo),
    "SHA256SUMS-mac.txt",
    ...expectedWindowsArtifacts(version),
    ...expectedWindowsBlockmaps(version),
    "latest.yml",
    "SHA256SUMS-win.txt",
  ];
}

/**
 * @param {string} tag
 * @param {string} listing One `name<TAB>size<TAB>state` line per attached file.
 */
export function verifyReleaseAssets(tag, listing) {
  const attached = listing
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => line.trim().split("\t"));
  const names = attached.map(([name]) => name);
  const expected = expectedReleaseAssets(tag);
  const problems = [
    ...expected.filter((name) => !names.includes(name)).map((name) => `missing: ${name}`),
    ...names.filter((name) => !expected.includes(name)).map((name) => `unexpected: ${name}`),
    ...attached
      .filter(([, size, state]) => !(Number(size) > 0) || state !== "uploaded")
      .map(([name]) => `incomplete: ${name}`),
  ];
  if (problems.length > 0) {
    throw new Error(`Release ${tag} is not ready to publish: ${problems.join("; ")}`);
  }
}

if (isMainScript(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: { tag: { type: "string" }, assets: { type: "string" } },
    });
    if (!values.tag || values.assets === undefined) {
      throw new Error("--tag and --assets are required");
    }
    verifyReleaseAssets(values.tag, values.assets);
    console.log(`Release ${values.tag} has all ${expectedReleaseAssets(values.tag).length} files`);
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
