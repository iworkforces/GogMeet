/**
 * Encrypted per-calendar Google events.list nextSyncToken map.
 * Path: {userData}/calendar-auth/google-sync.enc
 * Does not store event bodies — only opaque sync tokens.
 */

import { app } from "electron";
import { join } from "node:path";
import { isObjectRecord } from "../../../domain/entities/type-guards.js";
import { calendarLog } from "../../utils/log.js";
import { serializeByPath } from "../../utils/secure-fs.js";
import { readEncryptedFile, removeEncryptedFile, writeEncryptedFile } from "../encrypted-file.js";

export const GOOGLE_SYNC_SCHEMA_VERSION = 1 as const;

export interface GoogleSyncTokenFileV1 {
  readonly version: typeof GOOGLE_SYNC_SCHEMA_VERSION;
  /** calendarId → nextSyncToken from Google Calendar API */
  readonly tokens: Record<string, string>;
}

function authDir(): string {
  return join(app.getPath("userData"), "calendar-auth");
}

function syncPath(): string {
  return join(authDir(), "google-sync.enc");
}

type SyncTokens = Readonly<Record<string, string>>;

/** What the file holds, once read or written; updates compare and merge without another read. */
let stored: { readonly path: string; readonly tokens: SyncTokens } | null = null;

/** Content that decrypts but is no token map holds nothing worth keeping, so it reads as empty. */
function parseTokens(json: string): SyncTokens {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    calendarLog.failing("file-content", { part: "sync-tokens", reason: "malformed" });
    return {};
  }
  calendarLog.working("file-content", "sync-tokens");
  if (!isObjectRecord(parsed) || parsed["version"] !== GOOGLE_SYNC_SCHEMA_VERSION) return {};
  const tokens = parsed["tokens"];
  if (!isObjectRecord(tokens)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tokens)) {
    if (typeof v === "string" && v.length > 0) out[k] = v;
  }
  return out;
}

/** Rejects unless the file was read or does not exist: writing over it would drop its tokens. */
async function readTokens(path: string): Promise<SyncTokens> {
  stored = null;
  const read = await readEncryptedFile(path, "sync-tokens");
  if (read.kind === "err") throw read.error;
  const tokens = read.kind === "missing" ? {} : parseTokens(read.text);
  stored = { path, tokens };
  return tokens;
}

/** The stored tokens, read from disk. Empty when they cannot be read; they stay on disk then. */
export function loadGoogleSyncTokens(): Promise<SyncTokens> {
  const path = syncPath();
  return serializeByPath(path, async () => {
    try {
      return await readTokens(path);
    } catch {
      // The read has been logged.
      return {};
    }
  });
}

async function writeTokens(
  path: string,
  tokens: SyncTokens,
  isCurrent?: () => boolean,
): Promise<boolean> {
  const payload: GoogleSyncTokenFileV1 = {
    version: GOOGLE_SYNC_SCHEMA_VERSION,
    tokens,
  };
  const written = await writeEncryptedFile(path, "sync-tokens", JSON.stringify(payload), {
    unavailable: "OS secure storage unavailable for Google sync tokens",
    isCurrent,
  });
  if (written) stored = { path, tokens };
  return written;
}

export function saveGoogleSyncTokens(tokens: Record<string, string>): Promise<void> {
  const path = syncPath();
  const snapshot = { ...tokens };
  return serializeByPath(path, async () => {
    await writeTokens(path, snapshot);
  });
}

/** Set or drop one calendar's token. Writes only a change; false when `isCurrent` dropped it. */
export function updateGoogleSyncToken(
  calendarId: string,
  tokenOrNull: string | null,
  isCurrent?: () => boolean,
): Promise<boolean> {
  const path = syncPath();
  return serializeByPath(path, async () => {
    if (isCurrent && !isCurrent()) return false;
    const tokens = { ...(stored?.path === path ? stored.tokens : await readTokens(path)) };
    if ((tokens[calendarId] ?? null) === tokenOrNull) return true;
    if (tokenOrNull === null) delete tokens[calendarId];
    else tokens[calendarId] = tokenOrNull;
    return writeTokens(path, tokens, isCurrent);
  });
}

export async function clearGoogleSyncToken(calendarId: string): Promise<void> {
  await updateGoogleSyncToken(calendarId, null);
}

export function clearAllGoogleSyncTokens(): Promise<void> {
  const path = syncPath();
  return serializeByPath(path, () => {
    stored = null;
    return removeEncryptedFile(path, "sync-tokens");
  });
}

export function googleSyncTokenFilePath(): string {
  return syncPath();
}
