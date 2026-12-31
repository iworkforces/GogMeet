import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

import {
  MINIMUM_DARWIN_VERSION,
  ReleaseVerificationError,
  assertMinimumSystemVersion,
  expectedMacosMetadata,
} from "./macos-release-verifier-helpers.mjs";

const FEED_NAME = "latest-mac.yml";
const FEED_PATTERN =
  /^version: (?<version>.+)\nfiles:\n(?<files>(?: {2}- url: .+\n {4}sha512: .+\n {4}size: \d+\n)+)path: (?<path>.+)\nsha512: (?<sha512>.+)\n(?:minimumSystemVersion: (?<minimum>.*)\n)?(?:releaseDate: .+\n)?$/;
const FILE_PATTERN = / {2}- url: (.+)\n {4}sha512: (.+)\n {4}size: (\d+)\n/g;

/**
 * Check what electron-updater reads next to the containers: the feed and the
 * blockmaps of both ZIPs. Needs no signature, so it also covers unsigned builds.
 */
export async function verifyUpdateMetadata({ artifacts, distDir, packageInfo }) {
  for (const name of expectedMacosMetadata(packageInfo)) {
    await requireNonEmptyFile(distDir, name);
  }

  const match = FEED_PATTERN.exec(await readFile(join(distDir, FEED_NAME), "utf8"));
  if (match === null) invalidFeed("metadata does not match the supported schema");
  const feed = match.groups;
  if (feed.version !== packageInfo.version) {
    invalidFeed(`version must be ${packageInfo.version}, found ${feed.version}`);
  }

  const records = [...feed.files.matchAll(FILE_PATTERN)].map(([, name, sha512, size]) => ({
    name,
    sha512,
    size: Number(size),
  }));
  const expected = artifacts.map((artifact) => artifact.name).sort();
  const found = records.map((record) => record.name).sort();
  if (found.join() !== expected.join()) {
    invalidFeed(`files must be ${expected.join(", ")}, found ${found.join(", ")}`);
  }
  for (const record of records) {
    const path = join(distDir, record.name);
    if (record.size !== (await stat(path)).size) {
      invalidFeed(`size for ${record.name} does not match disk`);
    }
    if (record.sha512 !== (await sha512File(path))) {
      invalidFeed(`sha512 for ${record.name} does not match disk`);
    }
  }

  // Squirrel.Mac installs from ZIPs only.
  if (!feed.path.endsWith(".zip")) invalidFeed(`path must be a ZIP, found ${feed.path}`);
  if (feed.sha512 !== records.find((record) => record.name === feed.path)?.sha512) {
    invalidFeed(`top-level sha512 must match the record of ${feed.path}`);
  }
  assertMinimumSystemVersion(
    `${FEED_NAME} minimumSystemVersion`,
    feed.minimum ?? "",
    MINIMUM_DARWIN_VERSION,
  );
}

function invalidFeed(message) {
  throw new ReleaseVerificationError(`Invalid ${FEED_NAME}: ${message}`);
}

async function requireNonEmptyFile(distDir, name) {
  let size;
  try {
    ({ size } = await stat(join(distDir, name)));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    throw new ReleaseVerificationError(`Missing release artifact: ${name}`);
  }
  if (size === 0) throw new ReleaseVerificationError(`Release artifact ${name} is empty`);
}

async function sha512File(path) {
  const hash = createHash("sha512");
  await pipeline(createReadStream(path), hash);
  return hash.digest("base64");
}
