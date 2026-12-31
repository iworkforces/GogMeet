import type { CalendarRefreshReason } from "../../../domain/entities/calendar-publication.js";
import type {
  CalendarPermission,
  CalendarResult,
} from "../../../domain/entities/calendar-result.js";
import type { CalendarUiState } from "../../../domain/entities/calendar-ui-state.js";
import { CALENDAR_LIMITED_COPY } from "../../../domain/entities/calendar-ui-state.js";
import type { CalendarPort } from "../ports/calendar-port.js";
import type { EventPublisherPort } from "../ports/event-publisher-port.js";

export interface GetMeetingsDeps {
  calendar: CalendarPort;
  publisher: EventPublisherPort;
  getUiState: () => CalendarUiState;
  setUiState: (partial: Partial<CalendarUiState>) => void;
  setCachedPermission: (status: CalendarPermission) => void;
}

export interface GetMeetings {
  execute(signal?: AbortSignal, reason?: CalendarRefreshReason): Promise<CalendarResult>;
}

export function createGetMeetings(deps: GetMeetingsDeps): GetMeetings {
  return {
    async execute(
      signal: AbortSignal = new AbortController().signal,
      reason: CalendarRefreshReason = "background",
    ): Promise<CalendarResult> {
      const result = await deps.calendar.getEvents(signal, reason);
      signal.throwIfAborted();
      const prev = deps.getUiState();
      const oauthConfigured = deps.calendar.isOAuthConfigured?.() ?? false;

      if (result.kind === "ok") {
        const email = (await deps.calendar.getAccountLabel?.()) ?? prev.accountEmail;
        signal.throwIfAborted();

        if (result.source === "offline-cache") {
          // Offline never sets permission from kind==="ok"; preserve last recorded.
          const permission: CalendarPermission =
            prev.permission === "granted" || prev.permission === "denied"
              ? prev.permission
              : "not-determined";
          const cacheAgeMs = Math.max(0, Date.now() - result.cachedAt);
          const next: Partial<CalendarUiState> = {
            permission,
            phase: "offline-cached",
            lastError: null,
            events: result.events,
            offline: true,
            accountEmail: email,
            oauthConfigured,
            darwinPartialRefreshDiagnostics: null,
            cacheAgeMs,
          };
          deps.setUiState(next);
          // Do not overwrite cached permission to granted from offline success.
          deps.publisher.publishCalendarStatus(deps.getUiState());
          return result;
        }

        // Live success
        if (result.completeness === "partial") {
          const next: Partial<CalendarUiState> = {
            permission: "granted",
            phase: "limited",
            lastError: CALENDAR_LIMITED_COPY,
            events: result.events,
            offline: false,
            accountEmail: email,
            oauthConfigured,
            darwinPartialRefreshDiagnostics: result.darwinPartialRefreshDiagnostics ?? null,
            cacheAgeMs: null,
          };
          deps.setUiState(next);
          deps.setCachedPermission("granted");
          deps.publisher.publishCalendarStatus(deps.getUiState());
          return result;
        }

        const next: Partial<CalendarUiState> = {
          permission: "granted",
          phase: result.events.length === 0 ? "empty" : "ready",
          lastError: null,
          events: result.events,
          offline: false,
          accountEmail: email,
          oauthConfigured,
          darwinPartialRefreshDiagnostics: null,
          cacheAgeMs: null,
        };
        deps.setUiState(next);
        deps.setCachedPermission("granted");
        deps.publisher.publishCalendarStatus(deps.getUiState());
        return result;
      }

      // EventKit itself has just refused. An OAuth provider uses the same code when nobody has
      // signed in yet, which is no refusal, so that one is asked.
      const permission =
        result.code === "permission-denied" && !oauthConfigured
          ? "denied"
          : await deps.calendar.getPermissionStatus().catch(() => prev.permission);
      signal.throwIfAborted();
      deps.setCachedPermission(permission);
      const next: Partial<CalendarUiState> = {
        permission,
        phase: "error",
        lastError: result.error,
        oauthConfigured,
        darwinPartialRefreshDiagnostics: null,
        cacheAgeMs: null,
      };
      deps.setUiState(next);
      deps.publisher.publishCalendarStatus(deps.getUiState());
      return result;
    },
  };
}
