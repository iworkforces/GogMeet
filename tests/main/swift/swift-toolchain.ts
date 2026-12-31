import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * True when Swift tests can run here. Asks `xcode-select` because `swiftc` on a Mac
 * without the Command Line Tools opens an install dialog.
 */
export const HAS_SWIFT_COMPILER: boolean =
  process.platform === "darwin" && spawnSync("xcode-select", ["-p"]).status === 0;

/** Enough for a cold compiler on a busy machine; a warm one needs about a second. */
export const SWIFT_BUILD_TIMEOUT_MS: number = 120_000;

export async function compileSwift(args: readonly string[], directory: string): Promise<void> {
  await execFileAsync("swiftc", args, { cwd: directory, timeout: SWIFT_BUILD_TIMEOUT_MS });
}