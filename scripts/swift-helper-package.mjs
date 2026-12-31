/**
 * The prebuilt calendar helper of a packaged macOS app. build/after-pack.cjs builds it,
 * the release verifier checks it, and src/main/swift/binary-cache.ts installs it.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** In the order in which the app joins them: `readSwiftSource` in binary-cache.ts. */
export const SWIFT_SOURCES = [
  "src/main/swift/event-occurrence-identity.swift",
  "src/main/googlemeet-events.swift",
];

const SWIFT_TARGETS = {
  arm64: "arm64-apple-macosx13.0",
  x64: "x86_64-apple-macosx13.0",
};

/** Paths inside a packaged app. `resolveBundledHelperPath` in binary-cache.ts expects the same. */
export function packagedHelperPaths(appPath, arch) {
  const resources = join(appPath, "Contents", "Resources");
  const helper = join(resources, `googlemeet-events-${arch}`);
  return {
    helper,
    sourceHash: `${helper}.source.hash`,
    sources: join(resources, "app.asar.unpacked"),
  };
}

/** What swiftc compiles and the hash describes. `root` is a folder that holds `src/`. */
export async function readSwiftSources(root) {
  const [identity, events] = await Promise.all(
    SWIFT_SOURCES.map((source) => readFile(join(root, source))),
  );
  return Buffer.concat([identity, Buffer.from("\n"), events]);
}

export function hashSwiftSources(source) {
  return createHash("sha256").update(source).digest("hex");
}

/**
 * Compile the helper from the sources that this app ships, and write their hash beside it.
 * The commands are those of src/main/swift/binary-compiler.ts. Any failure rejects,
 * because an app without a helper has no calendar on a Mac without developer tools.
 */
export async function buildPackagedHelper(appPath, arch) {
  const paths = packagedHelperPaths(appPath, arch);
  const source = await readSwiftSources(paths.sources);
  const workDir = await mkdtemp(join(tmpdir(), "gogmeet-swift-helper-"));
  try {
    const sourcePath = join(workDir, "googlemeet-events.swift");
    await writeFile(sourcePath, source);
    await execFileAsync("swiftc", [
      sourcePath,
      "-target",
      SWIFT_TARGETS[arch],
      "-Osize",
      "-whole-module-optimization",
      "-o",
      paths.helper,
    ]);
    await execFileAsync("strip", ["-x", "-S", paths.helper]);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
  await writeFile(paths.sourceHash, hashSwiftSources(source));
}
