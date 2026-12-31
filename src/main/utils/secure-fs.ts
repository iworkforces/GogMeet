/**
 * Small state files under userData: owner-only modes (POSIX; Windows ignores the bits) and
 * replacement in one step, so a crash or a full disk leaves the previous file as it was.
 */

import { chmod as chmodCb, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { isWin32 } from "../platform/os.js";
import { systemLog } from "./log.js";

const chmod = promisify(chmodCb);

export const SECURE_DIR_MODE = 0o700;
export const SECURE_FILE_MODE = 0o600;
const PLAIN_FILE_MODE = 0o644;

/** Windows scanners and sync clients hold a file for a moment; more tries than this means a real problem. */
export const RENAME_RETRY_LIMIT = 5;
const RENAME_RETRY_DELAY_MS = 100;

const pendingByPath = new Map<string, Promise<void>>();

/**
 * Run operations on one file one at a time, in call order. A failed operation rejects its own
 * caller only. Writers of a path must share this lane: they also share its temporary file.
 */
export function serializeByPath<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const result = (pendingByPath.get(path) ?? Promise.resolve()).then(operation);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  pendingByPath.set(path, settled);
  void settled.then(() => {
    if (pendingByPath.get(path) === settled) pendingByPath.delete(path);
  });
  return result;
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

/** The only read error that means "nothing stored yet"; any other leaves a file worth keeping. */
export function isMissingFileError(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

export async function ensureSecureDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: SECURE_DIR_MODE });
  await tryChmod(dirPath, SECURE_DIR_MODE);
}

async function tryChmod(path: string, mode: number): Promise<void> {
  try {
    await chmod(path, mode);
  } catch {
    // umask / non-POSIX: non-fatal
  }
}

function tempPathFor(filePath: string): string {
  return `${filePath}.tmp`;
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
  }
}

/** The permissions the file has now, so that replacing it changes only its content. */
async function currentMode(filePath: string): Promise<number> {
  try {
    const current = await stat(filePath);
    if (current.isDirectory()) {
      // Windows would report this as a file in use, and the rename would be retried for nothing.
      throw Object.assign(new Error(`EISDIR: illegal operation on a directory, '${filePath}'`), {
        code: "EISDIR",
      });
    }
    return current.mode & 0o777;
  } catch (error) {
    if (isMissingFileError(error)) return PLAIN_FILE_MODE;
    throw error;
  }
}

/**
 * Rename, waiting out other Windows processes that hold either file. Asks `isCurrent` before
 * every attempt and returns false without renaming once it says no.
 */
export async function renameWithRetry(
  from: string,
  to: string,
  isCurrent?: () => boolean,
): Promise<boolean> {
  for (let retries = 0; ; retries++) {
    if (isCurrent && !isCurrent()) return false;
    try {
      await rename(from, to);
      return true;
    } catch (error) {
      const held = ["EPERM", "EACCES", "EBUSY"].includes(String(errorCode(error)));
      if (!isWin32() || !held || retries === RENAME_RETRY_LIMIT) throw error;
    }
    await delay(RENAME_RETRY_DELAY_MS);
  }
}

export interface SecureWriteOptions {
  /** Asked again right before the file is replaced; false drops the write. */
  readonly isCurrent?: (() => boolean) | undefined;
  /** False keeps the permissions the file already has instead of making it owner-only. */
  readonly ownerOnly?: boolean;
}

/**
 * Replace a file through a flushed temporary file beside it. Rejects with the previous file
 * untouched when any step fails; resolves false when `isCurrent` dropped the write.
 */
export async function writeSecureFile(
  filePath: string,
  data: string | Buffer,
  { isCurrent, ownerOnly = true }: SecureWriteOptions = {},
): Promise<boolean> {
  const mode = ownerOnly ? SECURE_FILE_MODE : await currentMode(filePath);
  const tempPath = tempPathFor(filePath);
  // Left by a crash: start over instead of trusting its permissions.
  await unlinkIfPresent(tempPath);
  let replaced = false;
  try {
    await writeFile(tempPath, data, { mode: SECURE_FILE_MODE, flag: "wx", flush: true });
    if (mode !== SECURE_FILE_MODE) await tryChmod(tempPath, mode);
    replaced = await renameWithRetry(tempPath, filePath, isCurrent);
    return replaced;
  } finally {
    if (!replaced) {
      await unlinkIfPresent(tempPath).catch((error: unknown) => {
        // The next write or clear removes it; the caller needs the first error, not this one.
        systemLog.warn("temporary-file-left", { error });
      });
    }
  }
}

/** The same steps for a quit hook, which cannot wait: owner-only, one attempt. */
export function writeSecureFileSync(filePath: string, data: string): void {
  const tempPath = tempPathFor(filePath);
  rmSync(tempPath, { force: true });
  try {
    writeFileSync(tempPath, data, { mode: SECURE_FILE_MODE, flag: "wx", flush: true });
    renameSync(tempPath, filePath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

/** Delete a stored file and the temporary file an interrupted write may have left beside it. */
export async function removeSecureFile(filePath: string): Promise<void> {
  const results = await Promise.allSettled([
    unlinkIfPresent(filePath),
    unlinkIfPresent(tempPathFor(filePath)),
  ]);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}
