import { describe, it, expect, vi } from "vitest";
import { createDisconnectCalendar } from "../../src/main/application/use-cases/disconnect-calendar.js";
import {
  defaultCalendarUiState,
  type CalendarUiState,
} from "../../src/domain/entities/calendar-ui-state.js";

describe("createDisconnectCalendar", () => {
  /** A calendar whose provider is gone after the reset, as in the real facade. */
  function connected(disconnect: () => Promise<void>, oauthConfigured = true) {
    let provider: { isOAuthConfigured: () => boolean } | null = {
      isOAuthConfigured: () => oauthConfigured,
    };
    const published: CalendarUiState[] = [];
    const setUiState = vi.fn();
    const setCachedPermission = vi.fn();
    const uc = createDisconnectCalendar({
      calendar: {
        getEvents: vi.fn(),
        getPermissionStatus: vi.fn(),
        requestPermission: vi.fn(),
        disconnect,
        isOAuthConfigured: () => provider?.isOAuthConfigured() ?? false,
      },
      publisher: { publishCalendarStatus: (state) => published.push(state) },
      resetProvider: () => {
        provider = null;
      },
      setCachedPermission,
      setUiState,
    });
    return { uc, published, setUiState, setCachedPermission, isReset: () => provider === null };
  }

  it.each([true, false])(
    "publishes the disconnected state with oauthConfigured %s kept across the reset",
    async (oauthConfigured) => {
      const disconnect = vi.fn(async () => {});
      const { uc, published, setUiState, setCachedPermission, isReset } = connected(
        disconnect,
        oauthConfigured,
      );

      await uc.execute();

      const expected = { ...defaultCalendarUiState(), oauthConfigured };
      expect(disconnect).toHaveBeenCalledOnce();
      expect(isReset()).toBe(true);
      expect(setCachedPermission).toHaveBeenCalledWith(null);
      expect(setUiState).toHaveBeenCalledExactlyOnceWith(expected);
      expect(published).toEqual([expected]);
    },
  );

  it("still disconnects when the cleanup fails, shows why and tells the caller", async () => {
    const failure = new Error("Something was left behind.");
    const { uc, published, setCachedPermission, isReset } = connected(() =>
      Promise.reject(failure),
    );

    await expect(uc.execute()).rejects.toBe(failure);

    expect(isReset()).toBe(true);
    expect(setCachedPermission).toHaveBeenCalledWith(null);
    expect(published).toEqual([
      { ...defaultCalendarUiState(), oauthConfigured: true, lastError: failure.message },
    ]);
  });

  it("works when disconnect is omitted", async () => {
    const setUiState = vi.fn();
    const uc = createDisconnectCalendar({
      calendar: {
        getEvents: vi.fn(),
        getPermissionStatus: vi.fn(),
        requestPermission: vi.fn(),
        isOAuthConfigured: () => false,
      },
      publisher: { publishCalendarStatus: vi.fn(), publishMeetingList: vi.fn() },
      resetProvider: vi.fn(),
      setCachedPermission: vi.fn(),
      setUiState,
    });
    await uc.execute();
    expect(setUiState).toHaveBeenCalledWith(
      expect.objectContaining({
        ...defaultCalendarUiState(),
        oauthConfigured: false,
        phase: "disconnected",
        permission: "not-determined",
      }),
    );
  });
});
