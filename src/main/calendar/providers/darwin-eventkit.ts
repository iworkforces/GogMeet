import { formatAppError } from "../../../domain/entities/errors.js";
import type {
  CalendarErrorCode,
  CalendarPermission,
  CalendarResult,
  DarwinPartialRefreshDiagnostics,
} from "../../../domain/entities/calendar-result.js";
import type { CalendarRefreshReason } from "../../../domain/entities/calendar-publication.js";
import {
  clearBuildCooldown,
  ensureBinary,
  isSwiftHelperReady,
  runSwiftHelper,
} from "../../swift/binary-manager.js";
import {
  reviveDeniedWatchSidecar,
  reviveWatchSidecar,
  startWatchSidecar,
  stopWatchSidecar,
} from "../../swift/calendar-watch-sidecar.js";
import { aggregateParseDiagnostics, parseEvents } from "../../swift/event-parser.js";
import { SwiftHelperError } from "../../swift/event-validator.js";
import { getErrorStderr } from "../../swift/guards.js";
import { calendarLog } from "../../utils/log.js";
import type { CalendarProvider } from "../provider.js";

/**
 * macOS EventKit calendar provider. Events and permission both come from the Swift helper.
 * Only loaded on Darwin via the factory dynamic import path.
 */

function calendarErrorCodeFromSwift(err: SwiftHelperError): CalendarErrorCode {
  const appErr = err.toAppError();
  if (appErr.kind === "calendar-permission-denied") return "permission-denied";
  if (appErr.kind === "calendar-no-calendars") return "no-calendars";
  if (appErr.kind === "calendar-runtime") return "runtime";
  return "unknown";
}

/** Translate the helper's word for the EventKit status. Only full access can read events. */
function toPermission(word: string): CalendarPermission {
  switch (word) {
    case "full-access":
      return "granted";
    case "not-determined":
      return "not-determined";
    case "denied":
    case "restricted":
    case "write-only":
      return "denied";
    default:
      throw new Error(`Unexpected calendar status from the Swift helper: "${word}"`);
  }
}

const RECORD_FAULTS = [
  ["malformed-record", "malformedRecord"],
  ["malformed-field-count", "malformedFieldCount"],
  ["invalid-iso", "invalidIso"],
  ["invalid-id", "invalidId"],
  ["duplicate-uid", "duplicateUid"],
] as const;

function reportRecords(diagnostics: DarwinPartialRefreshDiagnostics): void {
  for (const [part, key] of RECORD_FAULTS) {
    const count = diagnostics[key];
    if (count > 0) calendarLog.failing("records", { part, count });
    else calendarLog.working("records", part);
  }
}

/** Settle with `promise`, or reject once `signal` aborts. The work itself goes on. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function createDarwinEventKitProvider(): CalendarProvider {
  /** The last answer from EventKit, whichever helper run it came from. */
  let access: CalendarPermission = "not-determined";
  let pendingRequest: Promise<CalendarPermission> | null = null;

  function recordAccess(permission: CalendarPermission): CalendarPermission {
    access = permission;
    if (permission === "granted") reviveDeniedWatchSidecar();
    return permission;
  }

  /**
   * The request has no deadline, because a person answers it. So the status, which has one, is
   * read first: a calendar service that hangs then ends this call instead of every later poll.
   */
  async function askForAccess(): Promise<CalendarPermission> {
    let word = await runSwiftHelper(undefined, "status");
    // With write-only access macOS still offers the full one.
    if (word === "not-determined" || word === "write-only") {
      word = await runSwiftHelper(undefined, "request-access");
    }
    return recordAccess(toPermission(word));
  }

  /** Ask through one helper at a time, however many callers wait for the answer. */
  function requestAccess(): Promise<CalendarPermission> {
    pendingRequest ??= askForAccess().finally(() => {
      pendingRequest = null;
    });
    return pendingRequest;
  }

  return {
    id: "darwin-eventkit",

    async getEvents(signal: AbortSignal, reason?: CalendarRefreshReason): Promise<CalendarResult> {
      if (reason === "user") clearBuildCooldown();
      try {
        // An event read has a deadline, and a person who answers a dialog has none.
        if (access === "not-determined" || pendingRequest !== null) {
          await untilAborted(requestAccess(), signal);
        }
        const output = await runSwiftHelper(signal);
        recordAccess("granted");
        const { events, diagnostics } = parseEvents(output);
        const darwinPartialRefreshDiagnostics = aggregateParseDiagnostics(diagnostics);
        // Any record diagnostic makes the live result partial (not silent drop of the fetch).
        const completeness = darwinPartialRefreshDiagnostics.total > 0 ? "partial" : "complete";
        reportRecords(darwinPartialRefreshDiagnostics);
        calendarLog.working("events");
        return {
          kind: "ok",
          source: "live",
          completeness,
          observedAt: Date.now(),
          events: [...events],
          ...(darwinPartialRefreshDiagnostics.total > 0 ? { darwinPartialRefreshDiagnostics } : {}),
        };
      } catch (err) {
        if (!signal.aborted) calendarLog.failing("events", { error: err });
        if (err instanceof SwiftHelperError) {
          const code = calendarErrorCodeFromSwift(err);
          if (code === "permission-denied") recordAccess("denied");
          return { kind: "err", error: formatAppError(err.toAppError()), code };
        }
        const stderr = getErrorStderr(err);
        const message = stderr || (err instanceof Error ? err.message : "Unknown error");
        return { kind: "err", error: message, code: "unknown" };
      }
    },

    requestPermission(): Promise<CalendarPermission> {
      clearBuildCooldown();
      return requestAccess();
    },

    async getPermissionStatus(): Promise<CalendarPermission> {
      try {
        // A status check must not wait for a build, or start one.
        if (await isSwiftHelperReady()) {
          recordAccess(toPermission(await runSwiftHelper(undefined, "status")));
          calendarLog.working("status");
        }
      } catch (err) {
        // The last known status still holds.
        calendarLog.failing("status", { error: err });
      }
      return access;
    },

    startWatch(onChange: () => void): void {
      startWatchSidecar(onChange);
      console.log("[calendar:darwin] Watch sidecar started (EKEventStoreChangedNotification)");
    },

    stopWatch(): void {
      stopWatchSidecar();
      console.log("[calendar:darwin] Watch sidecar stopped");
    },

    reviveWatch(): void {
      clearBuildCooldown();
      reviveWatchSidecar();
    },
    async getAccountLabel(): Promise<string | null> {
      return null;
    },

    isOAuthConfigured(): boolean {
      return false;
    },

    isOAuthInFlight(): boolean {
      return false;
    },

    async warmup(): Promise<void> {
      await ensureBinary();
    },
  };
}
