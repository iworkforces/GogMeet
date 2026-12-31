import {
  access,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { chmod as chmodCb } from "node:fs";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { swiftLog } from "../utils/log.js";

// Use the callback-based chmod from `node:fs` (separately promisified) so that
// test suites which only mock `node:fs/promises` can still load this module.
const chmod = promisify(chmodCb);
const __dirname = join(fileURLToPath(import.meta.url), "..");

/* Path to Swift source file in dev mode.
 * __dirname resolves to the parent of the *built* file (lib/main/), so we go
 * up two levels to reach the project root, then into src/main/.
 * (The original source at src/main/swift/ had 3 levels up, but after bundling
 * into lib/main/index.cjs, only 2 are needed.) */
const SWIFT_SRC_DEV = join(__dirname, "..", "..", "src", "main", "googlemeet-events.swift");
export const SWIFT_OCCURRENCE_IDENTITY_SRC: string = join(
  __dirname,
  "..",
  "..",
  "src",
  "main",
  "swift",
  "event-occurrence-identity.swift",
);

/** Check if running from within an ASAR archive */
const isPackaged = __dirname.includes(".asar");
/** Cached compiled binary location */
export const BINARY_DIR: string = join(tmpdir(), "googlemeet");
export const BINARY_PATH: string = join(BINARY_DIR, "googlemeet-events");
export const COMPILED_SWIFT_SOURCE_PATH: string = join(BINARY_DIR, "googlemeet-events.swift");

/** Follows the name of the bundled helper; the file holds the hash of the sources it was built from. */
const BUNDLED_HASH_SUFFIX = ".source.hash";

/**
 * Where a packaged app has its prebuilt helper (scripts/swift-helper-package.mjs puts it there).
 * `null` in dev mode. `options` lets tests ask for another app than the running one.
 */
export function resolveBundledHelperPath(options?: {
  packaged?: boolean;
  resourcesPath?: string;
  arch?: string;
}): string | null {
  if (!(options?.packaged ?? isPackaged)) return null;
  const resources = options?.resourcesPath ?? process.resourcesPath;
  if (typeof resources !== "string" || resources.length === 0) return null;
  const arch = (options?.arch ?? process.arch) === "arm64" ? "arm64" : "x64";
  return join(resources, `googlemeet-events-${arch}`);
}

/** Sidecar file storing the SHA-256 hash of the Swift source used for the current binary */
export const HASH_PATH: string = join(BINARY_DIR, "source.hash");

export async function computeSwiftSourceHash(swiftSrc: string): Promise<string> {
  const content = await readFile(swiftSrc);
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Resolve the Swift source path. In packaged builds, surface any extraction
 * failure to the caller (no silent catch). In dev mode, the SWIFT_SRC_DEV
 * constant points at the on-disk source; missing-file errors surface from
 * `readFile` with a wrapped message.
 */
export function resolveSwiftSourcePath(): string {
  if (isPackaged) {
    return join(
      process.resourcesPath,
      "app.asar.unpacked",
      "src",
      "main",
      "googlemeet-events.swift",
    );
  }
  return SWIFT_SRC_DEV;
}

export function resolveSwiftOccurrenceIdentitySourcePath(): string {
  if (isPackaged) {
    return join(
      process.resourcesPath,
      "app.asar.unpacked",
      "src",
      "main",
      "swift",
      "event-occurrence-identity.swift",
    );
  }
  return SWIFT_OCCURRENCE_IDENTITY_SRC;
}

/**
 * Read both Swift sources for compile/hash: occurrence-identity first, then
 * events, joined by a single newline (must match the macOS release verifier).
 * Throws a clear error if either file is missing (dev or packaged).
 */
export async function readSwiftSource(swiftSrc: string): Promise<Buffer> {
  try {
    const [eventSource, identitySource] = await Promise.all([
      readFile(swiftSrc),
      readFile(resolveSwiftOccurrenceIdentitySourcePath()),
    ]);
    return Buffer.concat([identitySource, Buffer.from("\n"), eventSource]);
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    const identitySrc = resolveSwiftOccurrenceIdentitySourcePath();
    if (isPackaged) {
      throw new Error(
        `Swift sources not found (events: ${swiftSrc}; identity: ${identitySrc}). Ensure asarUnpack includes googlemeet-events.swift and event-occurrence-identity.swift. Cause: ${cause}`,
        { cause: err },
      );
    }
    throw new Error(
      `Swift sources not found (events: ${swiftSrc}; identity: ${identitySrc}). Ensure both files exist. Cause: ${cause}`,
      { cause: err },
    );
  }
}

/** Create the cache directory with restrictive (owner-only) permissions. */
export async function ensureSecureCacheDir(): Promise<void> {
  await mkdir(BINARY_DIR, { recursive: true, mode: 0o700 });
  // Belt-and-suspenders: mkdir's mode is masked by umask, so chmod explicitly.
  try {
    await chmod(BINARY_DIR, 0o700);
    swiftLog.working("cache-lockdown", "folder");
  } catch (err) {
    // Permission tightening failure is logged but non-fatal — the directory
    // still works, just with default ACLs.
    swiftLog.failing("cache-lockdown", { part: "folder", error: err });
  }
}

/** Lock down a compiled binary so other users on the host cannot read or execute it. */
export async function lockdownBinary(path: string): Promise<void> {
  try {
    await chmod(path, 0o700);
    swiftLog.working("cache-lockdown", "helper");
  } catch (err) {
    swiftLog.failing("cache-lockdown", { part: "helper", error: err });
  }
}

/** Check whether the cached binary at BINARY_PATH is executable. */
export async function isBinaryExecutable(): Promise<boolean> {
  try {
    await access(BINARY_PATH, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const STAGED_BINARY_RE = /^googlemeet-events\..+\.tmp$/;

/** A new name in the secure cache dir for a helper that is still being written. */
export function createStagedBinaryPath(): string {
  return `${BINARY_PATH}.${randomUUID()}.tmp`;
}

/** Remove staged helpers: the one from a failed build, and any that a crash left behind. */
export async function removeStagedBinaries(): Promise<void> {
  try {
    for (const name of await readdir(BINARY_DIR)) {
      if (STAGED_BINARY_RE.test(name)) await unlink(join(BINARY_DIR, name));
    }
    swiftLog.working("cache-cleanup");
  } catch (err) {
    swiftLog.failing("cache-cleanup", { error: err });
  }
}

/**
 * Give a finished helper its final name. The hash follows the rename: a crash between
 * the two leads to a rebuild, never to a hash that vouches for another binary.
 */
export async function publishStagedBinary(stagedPath: string, sourceHash: string): Promise<void> {
  await lockdownBinary(stagedPath);
  await rename(stagedPath, BINARY_PATH);
  await writeFile(HASH_PATH, sourceHash, "utf-8");
}

/**
 * Copy the bundled helper into the secure cache if it was built from these sources.
 * The copy stays as it is: packaging has stripped and signed it already.
 */
export async function installBundledHelper(
  bundledPath: string,
  sourceHash: string,
): Promise<boolean> {
  try {
    const bundledHash = (await readFile(bundledPath + BUNDLED_HASH_SUFFIX, "utf-8")).trim();
    if (bundledHash !== sourceHash) {
      swiftLog.failing("bundled-helper", { reason: "other-sources" });
      return false;
    }
    const stagedPath = createStagedBinaryPath();
    await copyFile(bundledPath, stagedPath);
    await publishStagedBinary(stagedPath, sourceHash);
    console.log("[binary-manager] Using bundled Swift helper");
    swiftLog.working("bundled-helper");
    return true;
  } catch (err) {
    swiftLog.failing("bundled-helper", { error: err });
    return false;
  } finally {
    await removeStagedBinaries();
  }
}

/**
 * Verify the binary on disk matches the hash recorded for the current source.
 * Returns true on match. Returns false if the hash sidecar is missing or the
 * recorded digest does not match — callers can then trigger a recompile.
 */
export async function verifyBinaryHash(): Promise<boolean> {
  try {
    const swiftSrc = resolveSwiftSourcePath();
    const sourceBytes = await readSwiftSource(swiftSrc);
    const expectedHash = createHash("sha256").update(sourceBytes).digest("hex");
    const storedHash = (await readFile(HASH_PATH, "utf-8")).trim();
    return storedHash === expectedHash;
  } catch (err) {
    swiftLog.warn("helper-hash-unreadable", { error: err });
    return false;
  }
}
