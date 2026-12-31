import { describe, expect, it, vi } from "vitest";
import type { CalendarPermission } from "../../src/domain/entities/calendar-result.js";
import {
  defaultCalendarUiState,
  type CalendarUiState,
} from "../../src/domain/entities/calendar-ui-state.js";
import type { CalendarPort } from "../../src/main/application/ports/calendar-port.js";
import { createRequestCalendarAccess } from "../../src/main/application/use-cases/request-calendar-access.js";

const { isDarwinMock } = vi.hoisted(() => ({ isDarwinMock: vi.fn<() => boolean>() }));
vi.mock("../../src/main/platform/os.js", () => ({ isDarwin: isDarwinMock }));

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve = (_value: T): void => {};
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("createRequestCalendarAccess", () => {
  it("does not mutate state when already aborted", async () => {
    const requestPermission = vi.fn().mockResolvedValue("granted");
    const setUiState = vi.fn();
    const setCachedPermission = vi.fn();
    const publishCalendarStatus = vi.fn();
    const useCase = createRequestCalendarAccess({
      calendar: {
        getEvents: vi.fn(),
        getPermissionStatus: vi.fn(),
        requestPermission,
      },
      publisher: { publishCalendarStatus },
      getUiState: defaultCalendarUiState,
      setUiState,
      setCachedPermission,
      reportFailure: vi.fn(),
    });
    const controller = new AbortController();
    controller.abort();

    await expect(useCase.execute(controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(requestPermission).not.toHaveBeenCalled();
    expect(setUiState).not.toHaveBeenCalled();
    expect(setCachedPermission).not.toHaveBeenCalled();
    expect(publishCalendarStatus).not.toHaveBeenCalled();
  });

  it("does not cache or publish when permission resolves after cancellation", async () => {
    const deferred = createDeferred<CalendarPermission>();
    const requestPermission = vi.fn(() => deferred.promise);
    const setUiState = vi.fn();
    const setCachedPermission = vi.fn();
    const publishCalendarStatus = vi.fn();
    const calendar: CalendarPort = {
      getEvents: vi.fn(),
      getPermissionStatus: vi.fn(),
      requestPermission,
    };
    const useCase = createRequestCalendarAccess({
      calendar,
      publisher: { publishCalendarStatus },
      getUiState: defaultCalendarUiState,
      setUiState,
      setCachedPermission,
      reportFailure: vi.fn(),
    });
    const controller = new AbortController();

    const execution = useCase.execute(controller.signal);
    controller.abort();
    deferred.resolve("granted");

    await expect(execution).rejects.toMatchObject({ name: "AbortError" });
    expect(setUiState).toHaveBeenCalledOnce();
    expect(setCachedPermission).not.toHaveBeenCalled();
    expect(publishCalendarStatus).toHaveBeenCalledOnce();
  });

  it("does not cache or publish when account label resolves after cancellation", async () => {
    const deferred = createDeferred<string | null>();
    const getAccountLabel = vi.fn(() => deferred.promise);
    const setUiState = vi.fn();
    const setCachedPermission = vi.fn();
    const publishCalendarStatus = vi.fn();
    const calendar: CalendarPort = {
      getEvents: vi.fn(),
      getPermissionStatus: vi.fn(),
      requestPermission: vi.fn().mockResolvedValue("granted"),
      getAccountLabel,
    };
    const useCase = createRequestCalendarAccess({
      calendar,
      publisher: { publishCalendarStatus },
      getUiState: defaultCalendarUiState,
      setUiState,
      setCachedPermission,
      reportFailure: vi.fn(),
    });
    const controller = new AbortController();

    const execution = useCase.execute(controller.signal);
    await vi.waitFor(() => expect(getAccountLabel).toHaveBeenCalledOnce());
    controller.abort();
    deferred.resolve("stale@example.com");

    await expect(execution).rejects.toMatchObject({ name: "AbortError" });
    expect(setUiState).toHaveBeenCalledOnce();
    expect(setCachedPermission).not.toHaveBeenCalled();
    expect(publishCalendarStatus).toHaveBeenCalledOnce();
  });

  describe("without access", () => {
    function create(requestPermission: () => Promise<CalendarPermission>) {
      let uiState: CalendarUiState = { ...defaultCalendarUiState(), permission: "granted" };
      const setCachedPermission = vi.fn();
      const reportFailure = vi.fn();
      const useCase = createRequestCalendarAccess({
        calendar: { getEvents: vi.fn(), getPermissionStatus: vi.fn(), requestPermission },
        publisher: { publishCalendarStatus: vi.fn() },
        getUiState: () => uiState,
        setUiState: (partial) => {
          uiState = { ...uiState, ...partial };
        },
        setCachedPermission,
        reportFailure,
      });
      return { useCase, setCachedPermission, reportFailure, getUiState: () => uiState };
    }

    it.each([
      ["macOS", true, "Allow GogMeet in System Settings > Privacy & Security > Calendars."],
      ["Windows", false, "Google Calendar not connected. Sign in and tick the calendar permission."],
    ])("explains a refusal on %s in its own words", async (_system, darwin, lastError) => {
      isDarwinMock.mockReturnValue(darwin);
      const { useCase, getUiState } = create(async () => "denied");

      expect(await useCase.execute()).toBe("denied");
      expect(getUiState()).toMatchObject({ permission: "denied", phase: "error", lastError });
      // The tray shows the first 80 characters.
      expect(lastError.length).toBeLessThanOrEqual(80);
    });

    it("reports a request that failed as an error and keeps the known permission", async () => {
      const failure = new Error("Failed to compile Swift helper");
      const { useCase, setCachedPermission, reportFailure, getUiState } = create(() =>
        Promise.reject(failure),
      );

      expect(await useCase.execute()).toBe("granted");
      expect(getUiState()).toMatchObject({
        permission: "granted",
        phase: "error",
        lastError: "Failed to compile Swift helper",
      });
      expect(setCachedPermission).not.toHaveBeenCalled();
      expect(reportFailure).toHaveBeenCalledExactlyOnceWith(failure);
    });

    it("stays silent when a cancelled request fails", async () => {
      const { useCase, reportFailure, getUiState } = create(() =>
        Promise.reject(new Error("late failure")),
      );
      const controller = new AbortController();

      const execution = useCase.execute(controller.signal);
      controller.abort();

      await expect(execution).rejects.toMatchObject({ name: "AbortError" });
      expect(getUiState().phase).toBe("connecting");
      expect(reportFailure).not.toHaveBeenCalled();
    });
  });
});
