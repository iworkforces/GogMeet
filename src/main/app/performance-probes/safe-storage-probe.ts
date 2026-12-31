/**
 * Packaged Windows safeStorage probe via real token + offline-cache adapters, one row per store
 * call. Synthetic values only; scan for plaintext marker after round-trips.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { asEventId, asIsoUtc } from "../../../domain/entities/brand.js";
import type { MeetingEvent } from "../../../domain/entities/meeting-event.js";
import { getGoogleOAuthClientId } from "../../calendar/auth/google-client-id.js";
import {
  saveGoogleTokens,
  loadGoogleTokensResult,
  clearGoogleTokens,
} from "../../calendar/auth/google-token-store.js";
import {
  saveOfflineCache,
  loadOfflineCache,
  clearOfflineCache,
} from "../../calendar/offline-cache.js";
import { flushPerfTraceToUserData } from "../../utils/performance-trace-file.js";
import { perfTrace, type PerfTraceStoragePhase } from "../../utils/performance-trace.js";

const SYNTHETIC_MARKER = "SYN_PLAINTEXT_MARKER_NEVER_PERSIST";

function syntheticTokens(cycle: number): Parameters<typeof saveGoogleTokens>[0] {
  return {
    // The store refuses to load tokens of another client than the one built into the app.
    clientId: getGoogleOAuthClientId() || "probe-client-id",
    accessToken: `access-${cycle}-${SYNTHETIC_MARKER}`,
    refreshToken: `refresh-${cycle}-${SYNTHETIC_MARKER}`,
    expiryMs: Date.now() + 3_600_000,
    email: "probe@local.test",
  };
}

function syntheticEvent(cycle: number): MeetingEvent {
  const start = asIsoUtc(new Date(Date.now() + 60_000).toISOString());
  const end = asIsoUtc(new Date(Date.now() + 120_000).toISOString());
  const id = asEventId(`syn-cache-${cycle}`);
  if (!id.ok || !start.ok || !end.ok) throw new Error("synthetic meeting brand failed");
  return {
    id: id.value,
    title: `cache-${SYNTHETIC_MARKER}`,
    startDate: start.value,
    endDate: end.value,
    calendarName: "probe",
    isAllDay: false,
  };
}

function assertNoPlaintext(path: string): void {
  if (readFileSync(path).includes(SYNTHETIC_MARKER)) {
    throw new Error(`plaintext marker found in ${path}`);
  }
}

/** The harness asks for ten samples of each operation. */
const CYCLES = 10;

/** Records one row for one store call. The caller checks the result, outside of the interval. */
async function timed<T>(phase: PerfTraceStoragePhase, storeCall: () => Promise<T>): Promise<T> {
  const startMs = performance.now();
  const result = await storeCall();
  const durationMs = performance.now() - startMs;
  perfTrace({ operation: "safe-storage", phase, outcome: "ok", startMs, durationMs });
  return result;
}

/**
 * Ten rounds of four timed store calls, then the untimed checks: no plaintext on disk, and a
 * damaged token file keeps its bytes.
 */
export async function runSafeStorageProbe(userDataPath: string): Promise<void> {
  for (let cycle = 0; cycle < CYCLES; cycle++) {
    // Every save gets new values, so one that stored nothing shows in the load after it.
    const tokens = syntheticTokens(cycle);
    const event = syntheticEvent(cycle);

    await timed("auth-save", () => saveGoogleTokens(tokens));
    const loaded = await timed("auth-load", loadGoogleTokensResult);
    if (loaded.kind !== "ok") throw new Error(`auth-load failed: ${loaded.reason}`);
    if (loaded.tokens.accessToken !== tokens.accessToken) {
      throw new Error("auth-load did not return what auth-save was given");
    }

    await timed("cache-save", () => saveOfflineCache([event]));
    const cache = await timed("cache-load", () => loadOfflineCache());
    if (cache?.events[0]?.id !== event.id) {
      throw new Error("cache-load did not return what cache-save was given");
    }
  }

  const tokenPath = join(userDataPath, "calendar-auth", "google.enc");
  assertNoPlaintext(tokenPath);
  assertNoPlaintext(join(userDataPath, "calendar-cache.enc"));

  // Corrupt ciphertext must not be unlinked (preserve bytes).
  const corrupt = Buffer.concat([readFileSync(tokenPath).subarray(0, 8), Buffer.from("CORRUPT")]);
  writeFileSync(tokenPath, corrupt);
  const result = await loadGoogleTokensResult();
  if (result.kind === "ok") {
    throw new Error("corrupt ciphertext unexpectedly loaded ok");
  }
  if (!readFileSync(tokenPath).equals(corrupt)) {
    throw new Error("corrupt ciphertext was mutated on failed load");
  }

  await clearGoogleTokens();
  await clearOfflineCache();
  flushPerfTraceToUserData(userDataPath);
}
