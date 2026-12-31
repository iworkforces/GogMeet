import { app } from "electron";
import { mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DEFAULT_SETTINGS,
  OPEN_BEFORE_MINUTES_MIN,
  OPEN_BEFORE_MINUTES_MAX,
  ALERT_LEAD_SECONDS_MIN,
  ALERT_LEAD_SECONDS_MAX,
  LATE_JOIN_GRACE_MINUTES_MIN,
  LATE_JOIN_GRACE_MINUTES_MAX,
  SETTINGS_SCHEMA_VERSION,
  isHHmm,
  type AppSettings,
} from "../../../domain/entities/settings.js";
import { ok, err, type Result, type AppResult } from "../../../domain/entities/result.js";
import { parseJsonObject } from "../../../domain/entities/parse-json.js";
import { parseSettingsRecord } from "../../../domain/services/settings-parse.js";
import { settingsLog } from "../../utils/log.js";
import {
  isMissingFileError,
  renameWithRetry,
  serializeByPath,
  writeSecureFile,
} from "../../utils/secure-fs.js";
import type { SettingsStorePort } from "../../application/ports/settings-store-port.js";

const BACKUP_PREFIX = "settings.corrupt-";
/** Damaged settings files kept beside settings.json; the oldest go first. */
export const MAX_SETTINGS_BACKUPS = 3;

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Rename a damaged file to a dated backup in the same directory and return the backup's name. */
async function moveAside(path: string): Promise<string> {
  const stamp = new Date().toISOString().replace(/[-:.]/g, "");
  const backup = `${BACKUP_PREFIX}${stamp}.json`;
  await renameWithRetry(path, join(dirname(path), backup));
  try {
    await removeOldBackups(dirname(path), backup);
  } catch (e) {
    settingsLog.warn("backup-removal-failed", { error: e });
  }
  return backup;
}

async function removeOldBackups(dir: string, newest: string): Promise<void> {
  const older = (await readdir(dir))
    .filter((name) => name.startsWith(BACKUP_PREFIX) && name !== newest)
    .sort();
  const surplus = older.slice(0, Math.max(0, older.length + 1 - MAX_SETTINGS_BACKUPS));
  await Promise.all(surplus.map((name) => unlink(join(dir, name))));
}

export interface JsonSettingsStore extends SettingsStorePort {
  /** Persist full settings blob (tests / migration rewrite). */
  save(settings: AppSettings): Promise<void>;
}

/**
 * FS-backed settings store under Electron userData/settings.json.
 */
export function createJsonSettingsStore(): JsonSettingsStore {
  let settingsCache: AppSettings = { ...DEFAULT_SETTINGS };
  let settingsLoaded = false;
  /** settings.json holds something this store has not read; writing now would destroy it. */
  let fileUnread = false;

  function getSettingsPath(): string {
    return join(app.getPath("userData"), "settings.json");
  }

  /** One operation at a time, so each update starts from the settings the previous one left. */
  function queued<T>(operation: () => Promise<T>): Promise<T> {
    return serializeByPath(getSettingsPath(), operation);
  }

  function useDefaults(unread: boolean): void {
    settingsCache = { ...DEFAULT_SETTINGS };
    settingsLoaded = true;
    fileUnread = unread;
  }

  async function saveInternal(settings: AppSettings): Promise<void> {
    try {
      await mkdir(app.getPath("userData"), { recursive: true });
      await writeSecureFile(getSettingsPath(), JSON.stringify(settings, null, 2), {
        ownerOnly: false,
      });
    } catch (e) {
      settingsLog.failing("save", { error: e });
      throw e;
    }
    settingsLog.working("save");
  }

  async function loadInternal(): Promise<Result<AppSettings, string>> {
    const path = getSettingsPath();
    let raw: string;
    try {
      raw = await readFile(path, "utf-8");
    } catch (e) {
      const missing = isMissingFileError(e);
      useDefaults(!missing);
      if (missing) return ok(settingsCache);
      settingsLog.failing("read", { error: e });
      return err(`Failed to read settings file: ${errorMessage(e)}`);
    }
    settingsLog.working("read");

    const parsedResult = parseJsonObject<Record<string, unknown>>(
      raw,
      "settings.json",
      (value): AppResult<Record<string, unknown>> => ({ ok: true, value }),
    );
    if (!parsedResult.ok) {
      // The parser's message quotes the file, and settings must not reach the log.
      try {
        const backup = await moveAside(path);
        useDefaults(false);
        settingsLog.error("file-damaged");
        return err(
          `Failed to parse settings JSON. The damaged file was kept as ${backup} in ${dirname(path)}`,
        );
      } catch (e) {
        useDefaults(true);
        settingsLog.error("file-damaged", { error: e });
        return err(
          `Failed to parse settings JSON, and the file could not be moved aside: ${errorMessage(e)}`,
        );
      }
    }

    const previousVersion =
      typeof parsedResult.value["schemaVersion"] === "number"
        ? parsedResult.value["schemaVersion"]
        : 1;
    settingsCache = parseSettingsRecord(parsedResult.value);
    settingsLoaded = true;
    fileUnread = false;

    if (previousVersion < SETTINGS_SCHEMA_VERSION) {
      try {
        await saveInternal(settingsCache);
      } catch {
        // The failed save has its own line, and the next start migrates the file again.
        settingsLog.warn("migration-not-saved");
      }
    }

    return ok(settingsCache);
  }

  /** Before a write: give a file that could not be read another chance, or refuse. */
  async function ensureFileRead(): Promise<void> {
    if (!fileUnread) return;
    const result = await loadInternal();
    // A damaged file that is out of the way now is no reason to refuse the write.
    if (result.ok || !fileUnread) return;
    settingsLog.failing("save", { reason: "file-unread" });
    throw new Error(`Settings were not saved. ${result.error}`);
  }

  return {
    load: () => queued(loadInternal),

    get(): AppSettings {
      if (!settingsLoaded) {
        throw new Error(
          "Settings not loaded — loadSettings() must be called during app initialization",
        );
      }
      return { ...settingsCache };
    },

    update: (partial: Partial<AppSettings>) =>
      queued(async (): Promise<AppSettings> => {
        if (!settingsLoaded) {
          throw new Error(
            "Settings not loaded — loadSettings() must be called during app initialization",
          );
        }
        await ensureFileRead();
        const merged: AppSettings = { ...settingsCache };

        if (typeof partial.openBeforeMinutes === "number") {
          merged.openBeforeMinutes = clamp(
            partial.openBeforeMinutes,
            OPEN_BEFORE_MINUTES_MIN,
            OPEN_BEFORE_MINUTES_MAX,
          );
        }
        if (typeof partial.launchAtLogin === "boolean") {
          merged.launchAtLogin = partial.launchAtLogin;
        }
        if (typeof partial.showTomorrowMeetings === "boolean") {
          merged.showTomorrowMeetings = partial.showTomorrowMeetings;
        }
        if (typeof partial.showCompletedTodayMeetings === "boolean") {
          merged.showCompletedTodayMeetings = partial.showCompletedTodayMeetings;
        }
        if (typeof partial.windowAlert === "boolean") {
          merged.windowAlert = partial.windowAlert;
        }
        if (typeof partial.autoOpenEnabled === "boolean") {
          merged.autoOpenEnabled = partial.autoOpenEnabled;
        }
        if (typeof partial.alertLeadSeconds === "number") {
          merged.alertLeadSeconds = clamp(
            partial.alertLeadSeconds,
            ALERT_LEAD_SECONDS_MIN,
            ALERT_LEAD_SECONDS_MAX,
          );
        }
        if (typeof partial.nativeNotifications === "boolean") {
          merged.nativeNotifications = partial.nativeNotifications;
        }
        if (typeof partial.lateJoinGraceMinutes === "number") {
          merged.lateJoinGraceMinutes = clamp(
            partial.lateJoinGraceMinutes,
            LATE_JOIN_GRACE_MINUTES_MIN,
            LATE_JOIN_GRACE_MINUTES_MAX,
          );
        }
        if (typeof partial.quietHoursEnabled === "boolean") {
          merged.quietHoursEnabled = partial.quietHoursEnabled;
        }
        if (typeof partial.quietHoursStart === "string" && isHHmm(partial.quietHoursStart)) {
          merged.quietHoursStart = partial.quietHoursStart;
        }
        if (typeof partial.quietHoursEnd === "string" && isHHmm(partial.quietHoursEnd)) {
          merged.quietHoursEnd = partial.quietHoursEnd;
        }

        merged.schemaVersion = SETTINGS_SCHEMA_VERSION;
        await saveInternal(merged);
        settingsCache = { ...merged };
        return { ...settingsCache };
      }),

    save: (settings: AppSettings) =>
      queued(async (): Promise<void> => {
        await ensureFileRead();
        await saveInternal(settings);
        settingsCache = { ...settings };
        settingsLoaded = true;
      }),
  };
}
