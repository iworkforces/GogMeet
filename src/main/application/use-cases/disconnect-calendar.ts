import type { CalendarPermission } from "../../../domain/entities/calendar-result.js";
import type { CalendarUiState } from "../../../domain/entities/calendar-ui-state.js";
import { defaultCalendarUiState } from "../../../domain/entities/calendar-ui-state.js";
import type { CalendarPort } from "../ports/calendar-port.js";
import type { EventPublisherPort } from "../ports/event-publisher-port.js";

export interface DisconnectCalendarDeps {
  calendar: CalendarPort;
  publisher: EventPublisherPort;
  resetProvider: () => void;
  setCachedPermission: (status: CalendarPermission | null) => void;
  setUiState: (state: CalendarUiState) => void;
}

export interface DisconnectCalendar {
  /** Always ends disconnected; rejects when the provider had to leave something behind. */
  execute(): Promise<void>;
}

export function createDisconnectCalendar(deps: DisconnectCalendarDeps): DisconnectCalendar {
  return {
    async execute(): Promise<void> {
      let failure: { readonly error: unknown } | null = null;
      try {
        await deps.calendar.disconnect?.();
      } catch (error) {
        failure = { error };
      }
      // Signing out does not change what this build can do, and the reset forgets who to ask.
      const oauthConfigured = deps.calendar.isOAuthConfigured?.() ?? false;
      deps.resetProvider();
      deps.setCachedPermission(null);
      const next: CalendarUiState = {
        ...defaultCalendarUiState(),
        oauthConfigured,
        phase: "disconnected",
        permission: "not-determined",
        lastError: failure === null ? null : errorText(failure.error),
      };
      deps.setUiState(next);
      deps.publisher.publishCalendarStatus(next);
      if (failure !== null) throw failure.error;
    },
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
