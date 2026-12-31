import type {
  CalendarPublication,
  CalendarRefreshReason,
} from "../../domain/entities/calendar-publication.js";
import {
  calendarErr,
  type CalendarPermission,
  type CalendarResult,
} from "../../domain/entities/calendar-result.js";
import type { CalendarUiState } from "../../domain/entities/calendar-ui-state.js";
import { defaultCalendarUiState } from "../../domain/entities/calendar-ui-state.js";
import type { MeetingEvent } from "../../domain/entities/meeting-event.js";
import type { CalendarPort } from "../application/ports/calendar-port.js";
import type { EventPublisherPort } from "../application/ports/event-publisher-port.js";
import {
  createDisconnectCalendar,
  type DisconnectCalendar,
} from "../application/use-cases/disconnect-calendar.js";
import {
  createGetCalendarPermissionStatus,
  type GetCalendarPermissionStatus,
} from "../application/use-cases/get-calendar-permission-status.js";
import { createGetMeetings, type GetMeetings } from "../application/use-cases/get-meetings.js";
import {
  createRequestCalendarAccess,
  type RequestCalendarAccess,
} from "../application/use-cases/request-calendar-access.js";
import type { CalendarProvider } from "../calendar/provider.js";
import { getActiveCalendarProvider, resetCalendarProvider } from "../calendar/factory.js";
import { createCalendarRefreshCoordinator } from "../calendar/refresh-coordinator.js";
import { mainBus } from "../events.js";
import { isDarwin } from "../platform/os.js";
import { calendarLog } from "../utils/log.js";

export interface CalendarFacadeDependencies {
  readonly resolveProvider?: () => Promise<CalendarProvider>;
  readonly resetProvider?: () => void;
  readonly publisher?: EventPublisherPort;
  readonly isDarwin?: () => boolean;
}

export interface CalendarFacade {
  readonly getCalendarUiState: () => CalendarUiState;
  readonly refreshCalendarPublication: (
    reason?: CalendarRefreshReason,
  ) => Promise<CalendarPublication>;
  readonly getCalendarEventsResult: () => Promise<CalendarResult>;
  readonly getLastPublication: () => CalendarPublication | null;
  readonly cancelActiveCalendarRefresh: () => void;
  readonly requestCalendarPermission: () => Promise<CalendarPermission>;
  readonly getCalendarPermissionStatus: () => Promise<CalendarPermission>;
  readonly invalidateCalendarPermissionCache: () => void;
  readonly shouldAutoRequestCalendarPermission: () => boolean;
  readonly warmupCalendarProvider: () => Promise<void>;
  readonly disconnectCalendar: () => Promise<void>;
  readonly reportCalendarPollError: (error: string, lastEvents: MeetingEvent[] | null) => void;
  readonly getCalendarPort: () => Promise<CalendarPort>;
}

class CalendarProviderLifecycleInvalidatedError extends Error {
  constructor() {
    super("Calendar provider lifecycle invalidated");
    this.name = "CalendarProviderLifecycleInvalidatedError";
  }
}

interface PendingProviderResolution {
  readonly generation: number;
  readonly promise: Promise<CalendarProvider>;
}

function asCalendarPort(provider: CalendarProvider): CalendarPort {
  const port: CalendarPort = {
    getEvents: (signal, reason) => provider.getEvents(signal, reason),
    getPermissionStatus: () => provider.getPermissionStatus(),
    requestPermission: () => provider.requestPermission(),
  };
  if (provider.startWatch) port.startWatch = provider.startWatch.bind(provider);
  if (provider.stopWatch) port.stopWatch = provider.stopWatch.bind(provider);
  if (provider.disconnect) port.disconnect = provider.disconnect.bind(provider);
  if (provider.warmup) port.warmup = provider.warmup.bind(provider);
  if (provider.getAccountLabel) port.getAccountLabel = provider.getAccountLabel.bind(provider);
  if (provider.isOAuthConfigured) {
    port.isOAuthConfigured = provider.isOAuthConfigured.bind(provider);
  }
  if (provider.isOAuthInFlight) port.isOAuthInFlight = provider.isOAuthInFlight.bind(provider);
  if (provider.reviveWatch) port.reviveWatch = provider.reviveWatch.bind(provider);
  return port;
}

export function createCalendarFacade(
  dependencies: CalendarFacadeDependencies = {},
): CalendarFacade {
  const resolveProviderDependency = dependencies.resolveProvider ?? getActiveCalendarProvider;
  const resetProviderDependency = dependencies.resetProvider ?? resetCalendarProvider;
  const isDarwinDependency = dependencies.isDarwin ?? isDarwin;
  const publisher: EventPublisherPort = dependencies.publisher ?? {
    publishCalendarStatus: (state) => mainBus.emit("calendar-status-updated", state),
  };

  let cachedPermissionStatus: CalendarPermission | null = null;
  let uiState = defaultCalendarUiState();
  let cachedProvider: CalendarProvider | null = null;
  let pendingProviderResolution: PendingProviderResolution | null = null;
  let calendarPort: CalendarPort | null = null;
  /** Last answer of a provider. It belongs to the build, so it outlives a provider reset. */
  let oauthConfigured = false;
  let getMeetings: GetMeetings | null = null;
  let requestAccess: RequestCalendarAccess | null = null;
  let permissionStatus: GetCalendarPermissionStatus | null = null;
  let disconnect: DisconnectCalendar | null = null;
  let providerLifecycleGeneration = 0;
  let permissionLifecycleController = new AbortController();

  function setUiState(partial: Partial<CalendarUiState>): void {
    uiState = { ...uiState, ...partial };
  }

  async function resolveProvider(): Promise<CalendarProvider> {
    if (cachedProvider !== null) return cachedProvider;

    const lifecycleGeneration = providerLifecycleGeneration;
    let pendingResolution = pendingProviderResolution;
    if (pendingResolution === null || pendingResolution.generation !== lifecycleGeneration) {
      pendingResolution = {
        generation: lifecycleGeneration,
        promise: resolveProviderDependency(),
      };
      pendingProviderResolution = pendingResolution;
    }

    try {
      const provider = await pendingResolution.promise;
      if (providerLifecycleGeneration !== pendingResolution.generation) {
        throw new CalendarProviderLifecycleInvalidatedError();
      }
      cachedProvider = provider;
      return provider;
    } finally {
      if (pendingProviderResolution === pendingResolution) {
        pendingProviderResolution = null;
      }
    }
  }

  function resetPermissionLifecycle(): void {
    permissionLifecycleController.abort(new CalendarProviderLifecycleInvalidatedError());
    permissionLifecycleController = new AbortController();
  }

  function getLazyCalendarPort(): CalendarPort {
    if (calendarPort !== null) return calendarPort;
    calendarPort = {
      getEvents: async (signal, reason) =>
        asCalendarPort(await resolveProvider()).getEvents(signal, reason),
      getPermissionStatus: async () =>
        asCalendarPort(await resolveProvider()).getPermissionStatus(),
      requestPermission: async () => asCalendarPort(await resolveProvider()).requestPermission(),
      disconnect: async () => asCalendarPort(await resolveProvider()).disconnect?.(),
      warmup: async () => asCalendarPort(await resolveProvider()).warmup?.(),
      getAccountLabel: async () =>
        (await asCalendarPort(await resolveProvider()).getAccountLabel?.()) ?? null,
      isOAuthConfigured: () => {
        oauthConfigured = cachedProvider?.isOAuthConfigured?.() ?? oauthConfigured;
        return oauthConfigured;
      },
      isOAuthInFlight: () => cachedProvider?.isOAuthInFlight?.() ?? false,
    };
    return calendarPort;
  }

  function getMeetingsUseCase(): GetMeetings {
    getMeetings ??= createGetMeetings({
      calendar: getLazyCalendarPort(),
      publisher,
      getUiState: () => uiState,
      setUiState,
      setCachedPermission: (status) => {
        cachedPermissionStatus = status;
      },
    });
    return getMeetings;
  }

  function getRequestAccessUseCase(): RequestCalendarAccess {
    requestAccess ??= createRequestCalendarAccess({
      calendar: getLazyCalendarPort(),
      publisher,
      getUiState: () => uiState,
      setUiState,
      setCachedPermission: (status) => {
        cachedPermissionStatus = status;
      },
      reportFailure: (error) => calendarLog.error("access-request-failed", { error }),
    });
    return requestAccess;
  }

  function getPermissionStatusUseCase(): GetCalendarPermissionStatus {
    permissionStatus ??= createGetCalendarPermissionStatus({
      calendar: getLazyCalendarPort(),
      publisher,
      getCachedPermission: () => cachedPermissionStatus,
      setCachedPermission: (status) => {
        cachedPermissionStatus = status;
      },
      getUiState: () => uiState,
      setUiState,
    });
    return permissionStatus;
  }

  function getDisconnectUseCase(): DisconnectCalendar {
    disconnect ??= createDisconnectCalendar({
      calendar: getLazyCalendarPort(),
      publisher,
      resetProvider: () => {
        resetPermissionLifecycle();
        providerLifecycleGeneration += 1;
        cachedProvider = null;
        resetProviderDependency();
      },
      setCachedPermission: (status) => {
        cachedPermissionStatus = status;
      },
      setUiState: (state) => {
        uiState = state;
      },
    });
    return disconnect;
  }

  const refreshCoordinator = createCalendarRefreshCoordinator((signal, reason) =>
    getMeetingsUseCase().execute(signal, reason),
  );

  /** Replaces the last publication, which still lists the old account's meetings. */
  function publishDisconnected(): void {
    refreshCoordinator.reset(
      calendarErr(uiState.lastError ?? "Calendar disconnected", "permission-denied"),
    );
  }

  async function disconnectCalendar(): Promise<void> {
    publishDisconnected();
    resetPermissionLifecycle();
    providerLifecycleGeneration += 1;
    try {
      await getDisconnectUseCase().execute();
    } finally {
      // A refresh may have started or finished while the provider was still cleaning up.
      publishDisconnected();
    }
  }

  return {
    getCalendarUiState: () => uiState,
    refreshCalendarPublication: (reason) => refreshCoordinator.requestRefresh(reason),
    getCalendarEventsResult: async () => (await refreshCoordinator.requestRefresh()).result,
    getLastPublication: () => refreshCoordinator.getLastPublication(),
    cancelActiveCalendarRefresh: () => refreshCoordinator.cancel(),
    requestCalendarPermission: () =>
      getRequestAccessUseCase().execute(permissionLifecycleController.signal),
    getCalendarPermissionStatus: () =>
      getPermissionStatusUseCase().execute(permissionLifecycleController.signal),
    invalidateCalendarPermissionCache: () => {
      cachedPermissionStatus = null;
    },
    shouldAutoRequestCalendarPermission: () => isDarwinDependency(),
    warmupCalendarProvider: async () => {
      await getLazyCalendarPort().warmup?.();
    },
    disconnectCalendar,
    reportCalendarPollError: (error, lastEvents) => {
      const hasRetainedEvents = lastEvents !== null && lastEvents.length > 0;
      setUiState({
        phase: hasRetainedEvents ? "offline-cached" : "error",
        lastError: error,
        events: lastEvents,
        offline: hasRetainedEvents,
        oauthConfigured: getLazyCalendarPort().isOAuthConfigured?.() ?? false,
        darwinPartialRefreshDiagnostics: null,
        cacheAgeMs: null,
      });
      publisher.publishCalendarStatus(uiState);
    },
    getCalendarPort: async () => asCalendarPort(await resolveProvider()),
  };
}
