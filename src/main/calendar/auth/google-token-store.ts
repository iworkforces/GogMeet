/**
 * Encrypted Google OAuth token persistence.
 * Path: {userData}/calendar-auth/google.enc
 *
 * Load failures that are not "file missing" preserve ciphertext on disk.
 * Only a clear, explicit or for tokens Google refused, or a successful overwrite removes them.
 */

import { app } from "electron";
import { join } from "node:path";

import { isObjectRecord } from "../../../domain/entities/type-guards.js";
import { calendarLog } from "../../utils/log.js";
import { serializeByPath } from "../../utils/secure-fs.js";
import {
  readEncryptedFile,
  removeEncryptedFile,
  writeEncryptedFile,
  type EncryptedRead,
} from "../encrypted-file.js";
import { getGoogleOAuthClientId } from "./google-client-id.js";

export const GOOGLE_AUTH_SCHEMA_VERSION = 1 as const;

export interface GoogleTokenFileV1 {
  readonly authSchemaVersion: typeof GOOGLE_AUTH_SCHEMA_VERSION;
  readonly clientId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiryMs: number;
  readonly email?: string;
  readonly scope?: string;
}

/** Why load failed without deleting the encrypted file (when one exists). */
export type GoogleTokenLoadFailureReason =
  | "missing"
  | "read"
  | "secure-storage-unavailable"
  | "decrypt"
  | "malformed"
  | "schema-mismatch"
  | "client-mismatch";

export type GoogleTokenLoadResult =
  | { kind: "ok"; tokens: GoogleTokenFileV1 }
  | { kind: "err"; reason: GoogleTokenLoadFailureReason; preservedCiphertext: boolean };

function authDir(): string {
  return join(app.getPath("userData"), "calendar-auth");
}

function tokenPath(): string {
  return join(authDir(), "google.enc");
}

/** Absolute path to the encrypted token file (tests / diagnostics). */
export function googleTokenFilePath(): string {
  return tokenPath();
}

function parseTokenFile(
  raw: unknown,
):
  | { ok: true; tokens: GoogleTokenFileV1 }
  | { ok: false; reason: "schema-mismatch" | "client-mismatch" } {
  if (!isObjectRecord(raw)) return { ok: false, reason: "schema-mismatch" };
  if (raw["authSchemaVersion"] !== GOOGLE_AUTH_SCHEMA_VERSION) {
    return { ok: false, reason: "schema-mismatch" };
  }
  if (typeof raw["clientId"] !== "string" || raw["clientId"].length === 0) {
    return { ok: false, reason: "schema-mismatch" };
  }
  if (typeof raw["accessToken"] !== "string" || raw["accessToken"].length === 0) {
    return { ok: false, reason: "schema-mismatch" };
  }
  if (typeof raw["refreshToken"] !== "string" || raw["refreshToken"].length === 0) {
    return { ok: false, reason: "schema-mismatch" };
  }
  if (typeof raw["expiryMs"] !== "number" || !Number.isFinite(raw["expiryMs"])) {
    return { ok: false, reason: "schema-mismatch" };
  }

  const expectedClientId = getGoogleOAuthClientId();
  if (expectedClientId.length > 0 && raw["clientId"] !== expectedClientId) {
    return { ok: false, reason: "client-mismatch" };
  }

  const base: GoogleTokenFileV1 = {
    authSchemaVersion: GOOGLE_AUTH_SCHEMA_VERSION,
    clientId: raw["clientId"],
    accessToken: raw["accessToken"],
    refreshToken: raw["refreshToken"],
    expiryMs: raw["expiryMs"],
  };

  const email = raw["email"];
  const scope = raw["scope"];
  return {
    ok: true,
    tokens: {
      ...base,
      ...(typeof email === "string" && email.length > 0 ? { email } : {}),
      ...(typeof scope === "string" && scope.length > 0 ? { scope } : {}),
    },
  };
}

function decodeTokenFile(read: EncryptedRead): GoogleTokenLoadResult {
  if (read.kind === "missing") {
    return { kind: "err", reason: "missing", preservedCiphertext: false };
  }
  if (read.kind === "err") {
    return { kind: "err", reason: read.reason, preservedCiphertext: true };
  }

  const unusable = (
    reason: "malformed" | "schema-mismatch" | "client-mismatch",
  ): GoogleTokenLoadResult => {
    calendarLog.failing("file-content", { part: "sign-in", reason });
    return { kind: "err", reason, preservedCiphertext: true };
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return unusable("malformed");
  }

  const tokens = parseTokenFile(parsed);
  if (!tokens.ok) return unusable(tokens.reason);
  calendarLog.working("file-content", "sign-in");
  return { kind: "ok", tokens: tokens.tokens };
}

/**
 * Load tokens with typed failure. Only a file that does not exist is `missing`.
 * Never unlinks the ciphertext file on read/decrypt/malformed/schema/client/secure-storage failures.
 */
export function loadGoogleTokensResult(): Promise<GoogleTokenLoadResult> {
  const path = tokenPath();
  return serializeByPath(path, async () =>
    decodeTokenFile(await readEncryptedFile(path, "sign-in")),
  );
}

/** Load tokens or null. Invalid/unreadable files are preserved, not deleted. */
export async function loadGoogleTokens(): Promise<GoogleTokenFileV1 | null> {
  const result = await loadGoogleTokensResult();
  return result.kind === "ok" ? result.tokens : null;
}

function sameTokens(left: GoogleTokenFileV1, right: GoogleTokenFileV1): boolean {
  return (
    left.authSchemaVersion === right.authSchemaVersion &&
    left.clientId === right.clientId &&
    left.accessToken === right.accessToken &&
    left.refreshToken === right.refreshToken &&
    left.expiryMs === right.expiryMs &&
    left.email === right.email &&
    left.scope === right.scope
  );
}

async function currentTokensMatch(path: string, expected: GoogleTokenFileV1): Promise<boolean> {
  const read = await readEncryptedFile(path, "sign-in");
  if (read.kind === "err" && read.reason === "read") throw read.error;
  const result = decodeTokenFile(read);
  return result.kind === "ok" && sameTokens(result.tokens, expected);
}

function persistTokens(
  path: string,
  tokens: GoogleTokenFileV1,
  isCurrent?: () => boolean,
): Promise<boolean> {
  return writeEncryptedFile(path, "sign-in", JSON.stringify(tokens), {
    unavailable: "OS secure storage is unavailable; cannot store Google OAuth tokens",
    isCurrent,
  });
}

/** Persist tokens (encrypted when available). */
export async function saveGoogleTokens(
  tokens: Omit<GoogleTokenFileV1, "authSchemaVersion" | "clientId"> & {
    clientId?: string;
  },
  canPersist?: () => boolean,
): Promise<void> {
  const clientId = tokens.clientId ?? getGoogleOAuthClientId();
  if (clientId.length === 0) {
    throw new Error("GOOGLE_OAUTH_CLIENT_ID is not configured");
  }

  const payload: GoogleTokenFileV1 = {
    authSchemaVersion: GOOGLE_AUTH_SCHEMA_VERSION,
    clientId,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiryMs: tokens.expiryMs,
    ...(tokens.email !== undefined ? { email: tokens.email } : {}),
    ...(tokens.scope !== undefined ? { scope: tokens.scope } : {}),
  };

  const path = tokenPath();
  await serializeByPath(path, async () => {
    await persistTokens(path, payload, canPersist);
  });
}

export async function saveGoogleTokensIfCurrent(
  expected: GoogleTokenFileV1,
  next: GoogleTokenFileV1,
  isLive?: () => boolean,
): Promise<boolean> {
  const path = tokenPath();
  return serializeByPath(path, async () => {
    if (!(await currentTokensMatch(path, expected))) return false;
    return persistTokens(path, next, isLive);
  });
}

export async function clearGoogleTokensIfCurrent(
  expected: GoogleTokenFileV1,
  isLive?: () => boolean,
): Promise<boolean> {
  const path = tokenPath();
  return serializeByPath(path, async () => {
    if (!(await currentTokensMatch(path, expected))) return false;
    if (isLive && !isLive()) return false;
    await removeEncryptedFile(path, "sign-in");
    return true;
  });
}

/** Delete token file if present. */
export async function clearGoogleTokens(): Promise<void> {
  const path = tokenPath();
  await serializeByPath(path, () => removeEncryptedFile(path, "sign-in"));
}
