/**
 * The calendar's encrypted files under userData: tokens, sync tokens and the offline cache.
 * Everything here runs in the file's `serializeByPath` lane, which its store holds.
 */

import { app, safeStorage } from "electron";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  ensureSecureDir,
  isMissingFileError,
  removeSecureFile,
  writeSecureFile,
} from "../utils/secure-fs.js";
import { calendarLog } from "../utils/log.js";

/** What the log calls the files, because their paths contain the user's name. */
export type EncryptedFileName = "sign-in" | "sync-tokens" | "offline-cache";

export type EncryptedRead =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "missing" }
  /** The file is still there, exactly as it was. */
  | {
      readonly kind: "err";
      readonly reason: "read" | "secure-storage-unavailable" | "decrypt";
      readonly error: unknown;
    };

export interface EncryptedWriteOptions {
  /** Error text when nothing may be stored because the system offers no encryption. */
  readonly unavailable: string;
  /** Asked again after every wait; false drops the write. */
  readonly isCurrent?: (() => boolean) | undefined;
}

/**
 * Files that were to be deleted but could not be, often because a virus scanner held them.
 * They count as missing for the rest of the session, until a new write replaces them.
 */
const leftBehind = new Set<string>();

class SecureStorageUnavailableError extends Error {
  override readonly name = "SecureStorageUnavailableError";
}

function allowPlaintextDev(): boolean {
  return !app.isPackaged && process.env["GOGMEET_ALLOW_PLAINTEXT_TOKENS"] === "1";
}

async function encryptionAvailable(): Promise<boolean> {
  try {
    return await safeStorage.isAsyncEncryptionAvailable();
  } catch {
    return false;
  }
}

/** Rejects rather than return plaintext, except in development builds that ask for it. */
async function encrypt(text: string, unavailable: string): Promise<Buffer> {
  if (await encryptionAvailable()) {
    try {
      return await safeStorage.encryptStringAsync(text);
    } catch (cause) {
      // "Available" only means that Electron has looked for a key; without one this fails.
      throw new SecureStorageUnavailableError(unavailable, { cause });
    }
  }
  if (allowPlaintextDev()) return Buffer.from(text, "utf-8");
  throw new SecureStorageUnavailableError(unavailable);
}

/** Store the same text under the current key, after an older one opened the file. */
async function reEncrypt(path: string, file: EncryptedFileName, text: string): Promise<void> {
  try {
    await writeSecureFile(path, await safeStorage.encryptStringAsync(text));
    calendarLog.working("file-re-encryption", file);
  } catch (error) {
    // The file as it was still opens, and the next read tries again.
    calendarLog.failing("file-re-encryption", { part: file, error });
  }
}

/** Read and decrypt. Logs a failure, so callers only have to react to it. */
export async function readEncryptedFile(
  path: string,
  file: EncryptedFileName,
): Promise<EncryptedRead> {
  const read = await readAndDecrypt(path, file);
  if (read.kind === "err") {
    calendarLog.failing("file-read", { part: file, reason: read.reason, error: read.error });
  } else {
    calendarLog.working("file-read", file);
  }
  return read;
}

async function readAndDecrypt(path: string, file: EncryptedFileName): Promise<EncryptedRead> {
  if (leftBehind.has(path)) return { kind: "missing" };
  let data: Buffer;
  try {
    data = await readFile(path);
  } catch (error) {
    if (isMissingFileError(error)) return { kind: "missing" };
    return { kind: "err", reason: "read", error };
  }
  if (!(await encryptionAvailable())) {
    if (allowPlaintextDev()) return { kind: "ok", text: data.toString("utf-8") };
    const error = new Error("OS secure storage is unavailable");
    return { kind: "err", reason: "secure-storage-unavailable", error };
  }
  try {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(data);
    if (shouldReEncrypt) await reEncrypt(path, file, result);
    return { kind: "ok", text: result };
  } catch (error) {
    // Electron tells a missing key from a wrong one in the message only.
    const keyIsAway = error instanceof Error && error.message.includes("temporarily unavailable");
    return { kind: "err", reason: keyIsAway ? "secure-storage-unavailable" : "decrypt", error };
  }
}

/**
 * Encrypt and replace. Rejects with the previous file untouched, and logs why; false when it
 * was dropped.
 */
export async function writeEncryptedFile(
  path: string,
  file: EncryptedFileName,
  text: string,
  { unavailable, isCurrent }: EncryptedWriteOptions,
): Promise<boolean> {
  try {
    if (isCurrent && !isCurrent()) return false;
    await ensureSecureDir(dirname(path));
    if (isCurrent && !isCurrent()) return false;
    const data = await encrypt(text, unavailable);
    if (isCurrent && !isCurrent()) return false;
    if (!(await writeSecureFile(path, data, { isCurrent }))) return false;
  } catch (error) {
    calendarLog.failing("file-write", { part: file, error });
    throw error;
  }
  calendarLog.working("file-write", file);
  leftBehind.delete(path);
  return true;
}

/** Delete. Rejects, and logs why, when the file is still there. */
export async function removeEncryptedFile(path: string, file: EncryptedFileName): Promise<void> {
  leftBehind.add(path);
  try {
    await removeSecureFile(path);
  } catch (error) {
    calendarLog.failing("file-removal", { part: file, error });
    throw error;
  }
  calendarLog.working("file-removal", file);
  leftBehind.delete(path);
}
