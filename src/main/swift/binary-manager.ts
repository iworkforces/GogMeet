import { createHash } from "node:crypto";
import { readFile, writeFile, unlink, stat } from "node:fs/promises";

import {
  BINARY_PATH,
  COMPILED_SWIFT_SOURCE_PATH,
  HASH_PATH,
  createStagedBinaryPath,
  ensureSecureCacheDir,
  installBundledHelper,
  isBinaryExecutable,
  publishStagedBinary,
  readSwiftSource,
  removeStagedBinaries,
  resolveBundledHelperPath,
  resolveSwiftOccurrenceIdentitySourcePath,
  resolveSwiftSourcePath,
  verifyBinaryHash,
} from "./binary-cache.js";
import { compileWithRetries, stripBinary } from "./binary-compiler.js";
import { swiftLog } from "../utils/log.js";
import { classifySwiftError, SWIFT_EXIT_CODES, SwiftHelperError } from "./event-validator.js";
import {
  isIntegritySpawnFailure,
  runSwiftHelperProcess,
  SwiftHelperProcessError,
  type RunSwiftHelperProcessOptions,
} from "./swift-helper-process.js";

/** Exit codes that are semantic helper outcomes — do not recompile on these. */
function isSemanticSwiftExit(exitCode: number | undefined): boolean {
  return (
    exitCode === SWIFT_EXIT_CODES.PERMISSION_DENIED ||
    exitCode === SWIFT_EXIT_CODES.NO_CALENDARS ||
    exitCode === SWIFT_EXIT_CODES.OTHER
  );
}

/**
 * After a failed build, callers get its error for this long instead of another compile.
 * Long, because most of these Macs lack the tools and every try can show Apple's install dialog.
 */
export const BUILD_FAILURE_COOLDOWN_MS: number = 60 * 60_000;

interface FailedBuild {
  readonly sourceHash: string;
  readonly error: unknown;
  readonly until: number;
}

/** One build that several callers may wait for. It stops when the last of them gives up. */
interface SharedBuild {
  readonly promise: Promise<void>;
  readonly controller: AbortController;
  waiters: number;
}

let hashVerified = false;
let sharedBuild: SharedBuild | null = null;
let failedBuild: FailedBuild | null = null;
/** An installed helper was broken, and it may have been the bundled one. Build on this Mac instead. */
let skipBundledHelper = false;

/** Start over for the next caller: the user asked for a retry, or the Mac was asleep. */
export function clearBuildCooldown(): void {
  failedBuild = null;
  skipBundledHelper = false;
}

function startBuildCooldown(sourceHash: string, error: unknown): void {
  failedBuild = { sourceHash, error, until: Date.now() + BUILD_FAILURE_COOLDOWN_MS };
}

interface SourceHashCacheEntry {
  readonly occurrenceIdentityPath: string;
  readonly occurrenceIdentityMtimeMs: number;
  readonly swiftSourcePath: string;
  readonly swiftSourceMtimeMs: number;
  readonly hash: string;
}
let sourceHashCache: SourceHashCacheEntry | null = null;

/**
 * Compute and memoize the SHA-256 hash of the Swift source. Cache key is the
 * source path + mtimeMs reported by `stat()`. When mtime is unchanged we reuse
 * the previously-hashed digest and skip both the source read and re-hash.
 * The cache is process-local; the on-disk hash sidecar is unchanged.
 */
async function getSourceHash(swiftSrc: string): Promise<string> {
  const occurrenceIdentitySrc = resolveSwiftOccurrenceIdentitySourcePath();
  let swiftSourceMtimeMs: number | null = null;
  let occurrenceIdentityMtimeMs: number | null = null;
  try {
    const [swiftSourceStats, occurrenceIdentityStats] = await Promise.all([
      stat(swiftSrc),
      stat(occurrenceIdentitySrc),
    ]);
    swiftSourceMtimeMs = swiftSourceStats.mtimeMs;
    occurrenceIdentityMtimeMs = occurrenceIdentityStats.mtimeMs;
  } catch (err) {
    logDebug(err);
  }
  if (
    swiftSourceMtimeMs !== null &&
    occurrenceIdentityMtimeMs !== null &&
    sourceHashCache !== null &&
    sourceHashCache.swiftSourcePath === swiftSrc &&
    sourceHashCache.swiftSourceMtimeMs === swiftSourceMtimeMs &&
    sourceHashCache.occurrenceIdentityPath === occurrenceIdentitySrc &&
    sourceHashCache.occurrenceIdentityMtimeMs === occurrenceIdentityMtimeMs
  ) {
    return sourceHashCache.hash;
  }
  const sourceBytes = await readSwiftSource(swiftSrc);
  const hash = createHash("sha256").update(sourceBytes).digest("hex");
  if (swiftSourceMtimeMs !== null && occurrenceIdentityMtimeMs !== null) {
    sourceHashCache = {
      swiftSourcePath: swiftSrc,
      swiftSourceMtimeMs,
      occurrenceIdentityPath: occurrenceIdentitySrc,
      occurrenceIdentityMtimeMs,
      hash,
    };
  } else {
    sourceHashCache = null;
  }
  return hash;
}

function invalidateSourceHashCache(): void {
  sourceHashCache = null;
}

function logDebug(error: unknown): void {
  // Truly ignorable cases (e.g. optional cleanup) — log at debug level.
  console.debug("[binary-manager]", error);
}

/** True when the cached helper is executable and was built from these sources. */
async function isBinaryCurrent(sourceHash: string): Promise<boolean> {
  if (!(await isBinaryExecutable())) return false;
  try {
    return (await readFile(HASH_PATH, "utf-8")).trim() === sourceHash;
  } catch (err) {
    logDebug(err);
    return false;
  }
}

/** Build beside the installed helper, so that a failure leaves that one and its hash alone. */
async function buildBinary(
  swiftSrc: string,
  sourceHash: string,
  signal: AbortSignal,
): Promise<void> {
  const stagedPath = createStagedBinaryPath();
  try {
    await writeFile(COMPILED_SWIFT_SOURCE_PATH, await readSwiftSource(swiftSrc));
    await compileWithRetries(COMPILED_SWIFT_SOURCE_PATH, stagedPath, signal);
    await stripBinary(stagedPath);
    signal.throwIfAborted();
    await publishStagedBinary(stagedPath, sourceHash);
  } finally {
    await removeStagedBinaries();
  }
}

async function ensureBinaryCycle(signal: AbortSignal): Promise<void> {
  // Locate Swift source
  // IMPORTANT: swiftc cannot read files from inside ASAR archives.
  // We must use the unpacked version when running from ASAR.
  // electron-builder.yml has asarUnpack configured for this file.
  const swiftSrc = resolveSwiftSourcePath();

  await ensureSecureCacheDir();

  // Compute hash of current Swift source (memoized by mtime). Throws clear
  // error if source missing via readSwiftSource on cache miss.
  const currentHash = await getSourceHash(swiftSrc);
  if (await isBinaryCurrent(currentHash)) return;

  const bundledPath = skipBundledHelper ? null : resolveBundledHelperPath();
  if (bundledPath !== null && (await installBundledHelper(bundledPath, currentHash))) return;

  if (failedBuild?.sourceHash === currentHash && Date.now() < failedBuild.until) {
    throw failedBuild.error;
  }

  console.log("[binary-manager] No Swift helper for the current sources — compiling");
  try {
    await buildBinary(swiftSrc, currentHash, signal);
    failedBuild = null;
    swiftLog.working("build");
  } catch (err) {
    signal.throwIfAborted();
    swiftLog.failing("build", { error: err });
    startBuildCooldown(currentHash, err);
    throw err;
  }
}

function joinBuild(): SharedBuild {
  if (sharedBuild !== null && !sharedBuild.controller.signal.aborted) return sharedBuild;

  const controller = new AbortController();
  // A cancelled build may still be winding down; its successor waits for that.
  const previous = sharedBuild?.promise.catch(logDebug) ?? Promise.resolve();
  const build: SharedBuild = {
    promise: previous
      .then(() => ensureBinaryCycle(controller.signal))
      .finally(() => {
        if (sharedBuild === build) sharedBuild = null;
      }),
    controller,
    waiters: 0,
  };
  sharedBuild = build;
  return build;
}

/**
 * Compile the Swift EventKit helper if not already compiled. Concurrent callers share one
 * build. `signal` takes this caller out of it, and the build stops once nobody waits.
 */
export function ensureBinary(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const build = joinBuild();
  build.waiters += 1;
  if (signal === undefined) return build.promise;

  return new Promise<void>((resolve, reject) => {
    const leave = (): void => {
      build.waiters -= 1;
      if (build.waiters === 0) build.controller.abort();
      reject(signal.reason);
    };
    signal.addEventListener("abort", leave, { once: true });
    void build.promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", leave));
  });
}

/** True when a helper built from the current sources is installed. Never starts a build. */
export async function isSwiftHelperReady(): Promise<boolean> {
  return isBinaryCurrent(await getSourceHash(resolveSwiftSourcePath()));
}

/** Duck-type process errors so tests with resetModules still classify correctly. */
function asProcessError(err: unknown): SwiftHelperProcessError | null {
  if (err instanceof SwiftHelperProcessError) return err;
  if (
    err instanceof Error &&
    err.name === "SwiftHelperProcessError" &&
    "failureKind" in err &&
    typeof (err as { failureKind: unknown }).failureKind === "string"
  ) {
    return err as SwiftHelperProcessError;
  }
  return null;
}

function toSwiftHelperError(err: unknown): SwiftHelperError {
  if (err instanceof SwiftHelperError) return err;
  const processErr = asProcessError(err);
  if (processErr) {
    if (processErr.failureKind === "exit" && isSemanticSwiftExit(processErr.exitCode)) {
      return classifySwiftError({
        code: processErr.exitCode,
        message: processErr.message,
        stderr: processErr.stderr,
      });
    }
    // Map process failures into classifySwiftError-compatible shape without
    // logging raw calendar payloads (stdout is retained only on the error object
    // for local debugging by callers that already expect helper output).
    const failure = classifySwiftError({
      code: processErr.spawnCode ?? processErr.exitCode,
      message: processErr.message,
      stderr: processErr.stderr,
    });
    // The class does not tell a timeout from a crash, and the log should.
    failure.cause = processErr;
    return failure;
  }
  return classifySwiftError(err);
}

/**
 * Independently re-read executable + hash integrity before the sole permitted
 * recompile path. Returns true only when the on-disk binary is missing, not
 * executable, or its hash no longer matches the source hash sidecar.
 */
async function revalidateIntegrityFailure(): Promise<boolean> {
  hashVerified = false;
  const executable = await isBinaryExecutable();
  if (!executable) return true;
  const matches = await verifyBinaryHash();
  return !matches;
}

async function discardBinary(): Promise<void> {
  for (const path of [BINARY_PATH, HASH_PATH]) {
    try {
      await unlink(path);
    } catch (cleanupErr) {
      logDebug(cleanupErr);
    }
  }
  invalidateSourceHashCache();
  hashVerified = false;
}

/** Replace a helper that is proven broken. This one build does not wait for a cooldown. */
async function replaceBrokenBinary(signal?: AbortSignal): Promise<void> {
  swiftLog.warn("broken-helper-replaced");
  clearBuildCooldown();
  // Before the helper is gone, so that no other caller can put the same bundled copy back.
  skipBundledHelper = true;
  await discardBinary();
  await ensureBinary(signal);
}

/**
 * Whether a spawn failure proves that the installed helper is broken. The source hash
 * says nothing about the binary itself, so a refusal to execute it is enough.
 */
async function isBinaryBroken(err: SwiftHelperProcessError | null): Promise<boolean> {
  if (err === null || !isIntegritySpawnFailure(err)) return false;
  return err.spawnCode === "ENOEXEC" || (await revalidateIntegrityFailure());
}

/** What to run: read the events, print the access status, or ask the user for access. */
export type SwiftHelperMode = "events" | "status" | "request-access";

const MODE_OPTIONS = {
  events: { args: [] },
  status: { args: ["--status"] },
  "request-access": { args: ["--request-access"], interactive: true },
} as const satisfies Record<SwiftHelperMode, Partial<RunSwiftHelperProcessOptions>>;

async function executeHelper(mode: SwiftHelperMode, signal?: AbortSignal): Promise<string> {
  const result = await runSwiftHelperProcess({
    binaryPath: BINARY_PATH,
    ...MODE_OPTIONS[mode],
    ...(signal !== undefined ? { signal } : {}),
  });
  return result.stdout.trim();
}

/**
 * Run the compiled Swift EventKit helper and return raw stdout.
 * Optional AbortSignal cancels the build it waits for, or the child (SIGTERM → grace → SIGKILL).
 *
 * Recompiles at most once per call, and only after verified integrity failure
 * (hash mismatch / missing-or-non-executable binary / spawn ENOENT|ENOEXEC).
 * Timeout, output overflow, semantic EventKit exits, and other process
 * failures never unlink or recompile the binary.
 */
export async function runSwiftHelper(
  signal?: AbortSignal,
  mode: SwiftHelperMode = "events",
): Promise<string> {
  await ensureBinary(signal);

  let replaced = false;
  if (!hashVerified) {
    hashVerified = await verifyBinaryHash();
    if (!hashVerified) {
      swiftLog.warn("helper-hash-mismatch");
      if (await revalidateIntegrityFailure()) {
        await replaceBrokenBinary(signal);
        replaced = true;
      }
    }
  }

  try {
    return await executeHelper(mode, signal);
  } catch (err) {
    if (replaced || !(await isBinaryBroken(asProcessError(err)))) {
      throw toSwiftHelperError(err);
    }
    swiftLog.warn("helper-broken", { error: err });
  }

  try {
    await replaceBrokenBinary(signal);
    return await executeHelper(mode, signal);
  } catch (retryErr) {
    signal?.throwIfAborted();
    swiftLog.error("helper-replacement-failed", { error: retryErr });
    const failure = toSwiftHelperError(retryErr);
    if (await isBinaryBroken(asProcessError(retryErr))) {
      // This Mac builds a helper that it cannot run. Without the cooldown every poll would rebuild it.
      const sourceHash = await getSourceHash(resolveSwiftSourcePath());
      await discardBinary();
      startBuildCooldown(sourceHash, failure);
    }
    throw failure;
  }
}
