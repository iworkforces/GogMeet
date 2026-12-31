/**
 * Encrypted offline calendar event cache.
 * Path: {userData}/calendar-cache.enc
 *
 * Schema v1: { version:1, observedAt, cachedAt, events }.
 * Only complete live snapshots should be written by callers.
 * Load rejects unversioned/unknown/corrupt/future metadata and filters ended events.
 */

import { app } from "electron";
import { join } from "node:path";

import type { MeetingEvent } from "../../domain/entities/meeting-event.js";
import { isValidCalendarTimestamp } from "../../domain/entities/calendar-result.js";
import { isObjectRecord } from "../../domain/entities/type-guards.js";
import { asEventId, asIsoUtc } from "../../domain/entities/brand.js";
import { validateMeetUrl } from "../../domain/services/url-validation.js";
import { calendarLog } from "../utils/log.js";
import { serializeByPath } from "../utils/secure-fs.js";
import { readEncryptedFile, removeEncryptedFile, writeEncryptedFile } from "./encrypted-file.js";

export const OFFLINE_CACHE_SCHEMA_VERSION = 1 as const;

export interface OfflineCachePayload {
  readonly version: typeof OFFLINE_CACHE_SCHEMA_VERSION;
  /** Observation time of the live complete snapshot that was cached. */
  readonly observedAt: number;
  /** Cache write time. */
  readonly cachedAt: number;
  readonly events: MeetingEvent[];
}

function cachePath(): string {
  return join(app.getPath("userData"), "calendar-cache.enc");
}

/** Absolute path for tests / diagnostics. */
export function offlineCacheFilePath(): string {
  return cachePath();
}

function mapEvent(raw: unknown): MeetingEvent | null {
  if (!isObjectRecord(raw)) return null;
  if (typeof raw["id"] !== "string" || typeof raw["title"] !== "string") return null;
  if (typeof raw["startDate"] !== "string" || typeof raw["endDate"] !== "string") return null;
  if (typeof raw["calendarName"] !== "string" || typeof raw["isAllDay"] !== "boolean") {
    return null;
  }
  const id = asEventId(raw["id"]);
  const start = asIsoUtc(raw["startDate"]);
  const end = asIsoUtc(raw["endDate"]);
  if (!id.ok || !start.ok || !end.ok) return null;

  const event: MeetingEvent = {
    id: id.value,
    title: raw["title"],
    startDate: start.value,
    endDate: end.value,
    calendarName: raw["calendarName"],
    isAllDay: raw["isAllDay"],
  };

  if (typeof raw["meetUrl"] === "string" && raw["meetUrl"].length > 0) {
    const u = validateMeetUrl(raw["meetUrl"]);
    if (u.ok) event.meetUrl = u.value;
  }
  if (typeof raw["userEmail"] === "string" && raw["userEmail"].length > 0) {
    event.userEmail = raw["userEmail"];
  }
  if (typeof raw["description"] === "string" && raw["description"].length > 0) {
    event.description = raw["description"];
  }
  return event;
}

function filterActiveEvents(events: MeetingEvent[], nowMs: number): MeetingEvent[] {
  return events.filter((e) => {
    const endDate = new Date(e.endDate);
    const endMs = e.isAllDay
      ? new Date(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate()).getTime()
      : endDate.getTime();
    return Number.isFinite(endMs) && endMs > nowMs;
  });
}

/**
 * Load and validate cache. Returns null for missing, corrupt, unversioned,
 * unknown-version, non-finite, or >5-minute-future timestamps (fail closed).
 * Ended events (`endDate <= now`) are filtered; empty list is still a valid hit.
 */
async function readCache(path: string, nowMs: number): Promise<OfflineCachePayload | null> {
  try {
    const read = await readEncryptedFile(path, "offline-cache");
    if (read.kind !== "ok") return null;
    const parsed: unknown = JSON.parse(read.text);
    if (!isObjectRecord(parsed)) return null;

    // Reject unversioned / legacy {savedAt,events} and unknown versions.
    if (parsed["version"] !== OFFLINE_CACHE_SCHEMA_VERSION) return null;
    if (typeof parsed["observedAt"] !== "number" || typeof parsed["cachedAt"] !== "number") {
      return null;
    }
    if (!isValidCalendarTimestamp(parsed["observedAt"], nowMs)) return null;
    if (!isValidCalendarTimestamp(parsed["cachedAt"], nowMs)) return null;
    if (!Array.isArray(parsed["events"])) return null;

    const events: MeetingEvent[] = [];
    for (const item of parsed["events"]) {
      const mapped = mapEvent(item);
      if (mapped) events.push(mapped);
    }

    return {
      version: OFFLINE_CACHE_SCHEMA_VERSION,
      observedAt: parsed["observedAt"],
      cachedAt: parsed["cachedAt"],
      events: filterActiveEvents(events, nowMs),
    };
  } catch {
    return null;
  }
}

export function loadOfflineCache(nowMs: number = Date.now()): Promise<OfflineCachePayload | null> {
  const path = cachePath();
  return serializeByPath(path, () => readCache(path, nowMs));
}

/**
 * Persist a complete live snapshot. Callers must only pass complete results.
 * @param observedAt completion time of the live aggregation
 */
export async function saveOfflineCache(
  events: MeetingEvent[],
  observedAt: number = Date.now(),
  isCurrent?: () => boolean,
): Promise<void> {
  const path = cachePath();
  const snapshot = [...events];
  await serializeByPath(path, async () => {
    if (isCurrent && !isCurrent()) return;
    try {
      const now = Date.now();
      if (!isValidCalendarTimestamp(observedAt, now)) {
        calendarLog.warn("cache-time-invalid");
        return;
      }
      const payload: OfflineCachePayload = {
        version: OFFLINE_CACHE_SCHEMA_VERSION,
        observedAt,
        cachedAt: now,
        events: snapshot,
      };
      await writeEncryptedFile(path, "offline-cache", JSON.stringify(payload), {
        unavailable: "OS secure storage unavailable for calendar cache",
        isCurrent,
      });
    } catch {
      // The write has been logged, and the cache is only a help.
    }
  });
}

export function clearOfflineCache(): Promise<void> {
  const path = cachePath();
  return serializeByPath(path, () => removeEncryptedFile(path, "offline-cache"));
}
