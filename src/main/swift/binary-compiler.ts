import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { isObjectRecord } from "../../domain/entities/type-guards.js";
import { swiftLog } from "../utils/log.js";

const execFileAsync = promisify(execFile);

/** Maximum retry attempts when compiling the Swift helper. */
const MAX_COMPILE_RETRIES = 5;
/** Base delay for exponential backoff between compile retries (ms). */
const COMPILE_RETRY_BASE_MS = 1000;
/** Cap for exponential backoff between compile retries (ms). */
const COMPILE_RETRY_MAX_MS = 30_000;
/** Hard timeout for a single swiftc invocation (ms). */
const SWIFTC_TIMEOUT_MS = 20_000;

/** A Mac without the tools has a `swiftc` stub that only prints one of these. */
const MISSING_TOOLS_RE =
  /xcode-select: |xcrun: error: (?:invalid active developer path|unable to find utility)/;

/** Named, because the log has no room for the advice in the message. */
class MissingCompilerError extends Error {
  override readonly name = "MissingCompilerError";
}

/** Wait between attempts. Resolves early on abort; the caller checks the signal. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** Retrying cannot install a compiler, so these failures end the cycle at once. */
function isMissingCompiler(err: unknown): boolean {
  if (!isObjectRecord(err)) return false;
  return (
    err["code"] === "ENOENT" ||
    (typeof err["message"] === "string" && MISSING_TOOLS_RE.test(err["message"]))
  );
}

/** Run `swiftc`. The deadline and the signal both end it with SIGTERM. */
async function runSwiftc(args: string[], signal: AbortSignal): Promise<void> {
  await execFileAsync("swiftc", args, {
    timeout: SWIFTC_TIMEOUT_MS,
    killSignal: "SIGTERM",
    signal,
  });
}

/**
 * Run a single end-to-end compile attempt: primary swiftc, fallback to
 * explicit SDK on failure. Throws the primary error if both fail, because the
 * fallback mostly complains that Xcode.app is not installed.
 */
async function compileOnce(
  swiftSrc: string,
  outputPath: string,
  signal: AbortSignal,
): Promise<void> {
  // Compile with architecture-appropriate target
  // -target <arch>-apple-macosx13.0: Match Electron process architecture and minimum macOS
  // -Osize: Optimize for size (same performance, smaller binary)
  // -whole-module-optimization: Enable cross-file optimizations
  const swiftTarget =
    process.arch === "arm64" ? "arm64-apple-macosx13.0" : "x86_64-apple-macosx13.0";
  const swiftFlags = [
    swiftSrc,
    "-target",
    swiftTarget,
    "-Osize",
    "-whole-module-optimization",
    "-o",
    outputPath,
  ];

  try {
    await runSwiftc(swiftFlags, signal);
    swiftLog.working("compile", "default-sdk");
  } catch (primaryErr) {
    signal.throwIfAborted();
    if (isMissingCompiler(primaryErr)) throw primaryErr;
    swiftLog.failing("compile", { part: "default-sdk", error: primaryErr });
    // Fallback with explicit SDK path (for some CI environments)
    try {
      await runSwiftc(
        [
          ...swiftFlags,
          "-sdk",
          "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk",
        ],
        signal,
      );
      swiftLog.working("compile", "xcode-sdk");
    } catch (fallbackErr) {
      signal.throwIfAborted();
      swiftLog.failing("compile", { part: "xcode-sdk", error: fallbackErr });
      throw primaryErr;
    }
  }
}

/**
 * Compile with bounded retries and exponential backoff. Throws a descriptive
 * fatal error with the first failure as its cause, or the abort reason.
 */
export async function compileWithRetries(
  swiftSrc: string,
  outputPath: string,
  signal: AbortSignal,
): Promise<void> {
  let firstError: unknown;
  for (let attempt = 0; attempt < MAX_COMPILE_RETRIES; attempt++) {
    try {
      await compileOnce(swiftSrc, outputPath, signal);
      return;
    } catch (err) {
      signal.throwIfAborted();
      if (isMissingCompiler(err)) {
        // The tray shows the first 80 characters of an error, so keep this short.
        throw new MissingCompilerError(
          "Install the Xcode Command Line Tools: run xcode-select --install in Terminal.",
          { cause: err },
        );
      }
      firstError ??= err;
      if (attempt === MAX_COMPILE_RETRIES - 1) break;
      const delay = Math.min(COMPILE_RETRY_BASE_MS * 2 ** attempt, COMPILE_RETRY_MAX_MS);
      console.log(
        `[binary-manager] swiftc failed (attempt ${attempt + 1}/${MAX_COMPILE_RETRIES}); retrying in ${delay}ms`,
      );
      await sleep(delay, signal);
      signal.throwIfAborted();
    }
  }
  const cause = firstError instanceof Error ? firstError.message : String(firstError);
  throw new Error(
    `Failed to compile Swift helper after ${MAX_COMPILE_RETRIES} attempts: ${cause}`,
    { cause: firstError },
  );
}

/** Strip debug symbols from compiled binary for smaller size. Optional — failures are logged. */
export async function stripBinary(path: string): Promise<void> {
  try {
    await execFileAsync("strip", ["-x", "-S", path], { timeout: 5_000 });
  } catch (err) {
    // Stripping is optional - binary will still work if this fails
    console.debug("[binary-manager]", err);
  }
}
