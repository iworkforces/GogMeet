import type { CalendarPermission, DarwinPartialRefreshDiagnostics } from "./calendar-result.js";
import type { MeetingEvent } from "./meeting-event.js";

/** High-level tray/settings presentation phase for calendar connectivity. */
export type CalendarUiPhase =
  "disconnected" | "connecting" | "ready" | "empty" | "error" | "offline-cached" | "limited";

/**
 * Snapshot for tray menu and Settings account section.
 * Produced by calendar facade; not an IPC brand boundary.
 */
export interface CalendarUiState {
  readonly permission: CalendarPermission;
  readonly phase: CalendarUiPhase;
  readonly lastError: string | null;
  readonly accountEmail: string | null;
  /** null = never successfully loaded this session */
  readonly events: MeetingEvent[] | null;
  readonly offline: boolean;
  readonly oauthConfigured: boolean;
  readonly darwinPartialRefreshDiagnostics: DarwinPartialRefreshDiagnostics | null;
  /**
   * Age of offline cache in ms when phase is offline-cached; null otherwise.
   * Derived from cachedAt at publish time.
   */
  readonly cacheAgeMs: number | null;
}

export function defaultCalendarUiState(): CalendarUiState {
  return {
    permission: "not-determined",
    phase: "disconnected",
    lastError: null,
    accountEmail: null,
    events: null,
    offline: false,
    oauthConfigured: false,
    darwinPartialRefreshDiagnostics: null,
    cacheAgeMs: null,
  };
}

/** User-facing copy for the limited (live partial) phase. */
export const CALENDAR_LIMITED_COPY = "Some calendars could not be refreshed";

/** Shown when macOS refuses access. Short, because the tray shows 80 characters of an error. */
export const CALENDAR_DENIED_MACOS_COPY =
  "Allow GogMeet in System Settings > Privacy & Security > Calendars.";
