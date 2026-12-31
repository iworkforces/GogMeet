import type { BrowserWindow } from "electron";
import type { AppGraph } from "./composition/app-graph.js";
import {
  Tray,
  nativeImage,
  nativeTheme,
  Menu,
  app,
  type MenuItemConstructorOptions,
} from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { EventId } from "../domain/entities/brand.js";
import type { MeetingEvent } from "../domain/entities/meeting-event.js";
import {
  defaultCalendarUiState,
  type CalendarUiState,
} from "../domain/entities/calendar-ui-state.js";
import { createSettingsWindow } from "./windows/settings-window.js";
import { getLastCalendarStatus } from "./facades/calendar-status.js";
import { formatRemainingTime, startOfDay } from "../domain/services/time.js";
import { eventListSignature } from "../domain/services/event-signature.js";
import { filterUpcomingMeetings, isMeetingInProgress } from "../domain/services/meeting-time.js";
import {
  buildCalendarTrayMenuTemplate,
  buildCheckingTrayMenuTemplate,
  formatOfflineCacheAgeLabel,
} from "./menu/meeting-menu.js";
import { mainBus } from "./events.js";
import { showAbout } from "./windows/about-window.js";
import { isDarwin } from "./platform/os.js";
import { isPerfTraceEnabled, perfTrace } from "./utils/performance-trace.js";
import { calendarLog, mainLog } from "./utils/log.js";
import {
  checkForUpdatesManual,
  getUpdaterMenuPresentation,
  setUpdaterUiStateListener,
} from "./system/auto-updater.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let tray: Tray | null = null;
let cachedMeetings: MeetingEvent[] | null = null;
let cachedUi: CalendarUiState | null = null;
/** When `cachedUi` arrived. Its offline age counts on from here. */
let cachedUiAtMs = 0;
/** Next change of the offline "last synced" text. */
let cacheAgeTimer: ReturnType<typeof setTimeout> | null = null;
let themeListener: (() => void) | null = null;
let meetingsListener: ((events: MeetingEvent[]) => void) | null = null;
let statusListener: ((status: CalendarUiState) => void) | null = null;
/** Last tooltip text applied (Windows) — skip redundant setToolTip to reduce flicker. */
let lastToolTip: string | null = null;
/** Built menu held for Windows popUpContextMenu on left-click. */
let lastContextMenu: Electron.Menu | null = null;
/** Signature of the last installed menu template (skip redundant rebuilds). */
let lastMenuSignature: string | null = null;
/** At most one microtask-coalesced rebuild while signals burst. */
let rebuildCoalesceScheduled = false;

let beforeQuitRegistered = false;
/** Graph used for tray actions (set in setupTray). */
let trayGraph: AppGraph | null = null;
/** Main window last used for menu rebuild (horizon / force refresh). */
let lastRebuildWindow: BrowserWindow | null = null;

/** Max characters for the event title portion of the macOS status-item title */
const TRAY_TITLE_MAX_CHARS = 12;

/** Windows notification-area tooltip practical limit (characters). */
export const TRAY_TOOLTIP_MAX_CHARS = 63;

const DEFAULT_TRAY_TOOLTIP = "GogMeet";
const OFFLINE_TRAY_TOOLTIP = "GogMeet — Offline";

function assetsDir(): string {
  // In dev:      __dirname = lib/main/   → ../../src/assets
  // In packaged: __dirname = app.asar/lib/main/ → ../../src/assets (inside asar)
  return path.join(__dirname, "..", "..", "src", "assets");
}

/** User-intent refresh: always re-fetch (bypass 10s coalesce), then force menu rebuild. */
function userForcePollAndRebuild(mainWindow: BrowserWindow, graph: AppGraph): void {
  void graph.scheduler.forcePoll({ reason: "user" }).then(() => {
    requestTrayRebuild(mainWindow, { force: true });
  });
}

function menuCallbacks(mainWindow: BrowserWindow, graph: AppGraph) {
  return {
    onAbout: () => showAbout(mainWindow),
    onOpenSettings: () => createSettingsWindow(),
    onConnectGoogle: () => {
      void graph.calendar.requestPermission().then((status) => {
        if (status === "granted") {
          userForcePollAndRebuild(mainWindow, graph);
        }
      });
    },
    onDisconnectGoogle: () => {
      void graph.calendar
        .disconnect()
        .catch((err: unknown) => {
          // The menu shows it too: the calendar status holds the same text.
          calendarLog.error("disconnect-failed", { error: err });
        })
        .then(() => {
          cachedMeetings = null;
          requestTrayRebuild(mainWindow, { force: true });
        });
    },
    onRetryPoll: () => {
      userForcePollAndRebuild(mainWindow, graph);
    },
    onJoinMeeting: (id: EventId) => {
      void graph.join.byId(id);
    },
    onForcePoll: () => {
      userForcePollAndRebuild(mainWindow, graph);
    },
    onCheckForUpdates: () => {
      void checkForUpdatesManual();
    },
    getUpdaterPresentation: () => getUpdaterMenuPresentation(),
  };
}

/** The last status, with the age of its offline data brought up to now. */
function currentUi(graph: AppGraph): CalendarUiState {
  const ui = cachedUi ?? graph.calendar.getUiState();
  if (ui.cacheAgeMs === null) return ui;
  return { ...ui, cacheAgeMs: ui.cacheAgeMs + Date.now() - cachedUiAtMs };
}

/**
 * Nothing is known yet. On macOS that lasts while access is undecided, because GogMeet is asking
 * for it then. Elsewhere it ends with the first status, which may say that nobody has signed in.
 */
function isCheckingCalendar(ui: CalendarUiState): boolean {
  if (ui.permission !== "not-determined" || (cachedMeetings ?? ui.events) !== null) return false;
  return isDarwin()
    ? ui.phase !== "error"
    : cachedUi === null && ui.phase === "disconnected" && ui.lastError === null;
}

function clearCacheAgeTimer(): void {
  if (cacheAgeTimer === null) return;
  clearTimeout(cacheAgeTimer);
  cacheAgeTimer = null;
}

/** The text changes on whole minutes of the age, and polls are further apart than that. */
function armCacheAgeTimer(mainWindow: BrowserWindow, cacheAgeMs: number | null): void {
  clearCacheAgeTimer();
  if (cacheAgeMs === null) return;
  cacheAgeTimer = setTimeout(
    () => {
      requestTrayRebuild(mainWindow);
    },
    60_000 - (cacheAgeMs % 60_000),
  );
}

function buildContextMenuTemplate(mainWindow: BrowserWindow): MenuItemConstructorOptions[] {
  const graph = trayGraph;
  if (!graph) {
    return [{ label: "Loading…", enabled: false }];
  }
  const ui = currentUi(graph);
  if (isCheckingCalendar(ui)) {
    return buildCheckingTrayMenuTemplate(menuCallbacks(mainWindow, graph));
  }
  const events = cachedMeetings ?? ui.events ?? [];

  const snapshot: CalendarUiState = {
    ...ui,
    events: cachedMeetings ?? ui.events,
  };
  const status = getLastCalendarStatus();

  const settings = graph.settings.get();
  if (cachedMeetings && snapshot.permission === "not-determined" && isDarwin()) {
    return buildCalendarTrayMenuTemplate(
      {
        ...snapshot,
        permission: "granted",
        phase: cachedMeetings.length === 0 ? "empty" : "ready",
        events: cachedMeetings,
      },
      settings.showTomorrowMeetings,
      menuCallbacks(mainWindow, graph),
      status,
      settings.showCompletedTodayMeetings,
    );
  }

  // Always build a full menu (Join Next / Refresh / footer) so the first
  // tray activation has usable items — not a bare Loading placeholder.
  return buildCalendarTrayMenuTemplate(
    snapshot.events !== undefined && snapshot.events !== null
      ? snapshot
      : { ...snapshot, events: events.length > 0 ? events : [] },
    settings.showTomorrowMeetings,
    menuCallbacks(mainWindow, graph),
    status,
    settings.showCompletedTodayMeetings,
  );
}

/**
 * Coalesce bursty updates into a single rebuild on the next microtask. Without `force` the menu
 * is replaced only when its signature has changed.
 */
export function requestTrayRebuild(mainWindow: BrowserWindow, options?: { force?: boolean }): void {
  lastRebuildWindow = mainWindow;
  if (options?.force) {
    lastMenuSignature = null;
  }
  if (rebuildCoalesceScheduled) return;
  rebuildCoalesceScheduled = true;
  queueMicrotask(() => {
    rebuildCoalesceScheduled = false;
    if (lastRebuildWindow) {
      refreshContextMenu(lastRebuildWindow);
    }
  });
}

/** Build a stable signature for tray menu content (status + events + settings). */
export function trayMenuSignature(
  ui: CalendarUiState,
  events: MeetingEvent[] | null | undefined,
  showTomorrow: boolean,
  statusKind: string,
  statusCode: string | null,
  nowMs: number = Date.now(),
  showCompletedToday: boolean = false,
  checking: boolean = false,
): string {
  const list = events ?? [];
  const eventSig = eventListSignature(list);
  // Upcoming membership is wall-clock dependent: ended meetings must invalidate the menu
  // even when the raw calendar payload (and content signature) is unchanged.
  const upcoming = filterUpcomingMeetings(list, nowMs, { excludeAllDay: true });
  const upcomingSig = eventListSignature(upcoming);
  // A meeting that starts gets another label and becomes the join target.
  const inProgressSig = eventListSignature(upcoming.filter((e) => isMeetingInProgress(e, nowMs)));
  const diagnosticsSignature =
    ui.darwinPartialRefreshDiagnostics === null
      ? "none"
      : [
          ui.darwinPartialRefreshDiagnostics.total,
          ui.darwinPartialRefreshDiagnostics.malformedRecord,
          ui.darwinPartialRefreshDiagnostics.malformedFieldCount,
          ui.darwinPartialRefreshDiagnostics.invalidIso,
          ui.darwinPartialRefreshDiagnostics.invalidId,
          ui.darwinPartialRefreshDiagnostics.duplicateUid,
        ].join(":");
  return [
    ui.permission,
    ui.phase,
    ui.offline ? "1" : "0",
    ui.oauthConfigured ? "1" : "0",
    ui.accountEmail ?? "",
    ui.lastError ?? "",
    diagnosticsSignature,
    showTomorrow ? "1" : "0",
    showCompletedToday ? "1" : "0",
    statusKind,
    statusCode ?? "",
    eventSig,
    upcomingSig,
    inProgressSig,
    // The Today and Tomorrow headings move at local midnight.
    startOfDay(new Date(nowMs)).getTime(),
    ui.offline ? formatOfflineCacheAgeLabel(ui.cacheAgeMs) : "",
    // The first answer can equal the state before it.
    checking ? "1" : "0",
  ].join("|");
}

function refreshContextMenu(mainWindow: BrowserWindow, options?: { force?: boolean }): void {
  const graph = trayGraph;
  const ui = graph ? currentUi(graph) : defaultCalendarUiState();
  armCacheAgeTimer(mainWindow, ui.cacheAgeMs);
  const events = cachedMeetings ?? ui.events ?? [];
  const showTomorrow = graph?.settings.get().showTomorrowMeetings ?? true;
  const showCompletedToday = graph?.settings.get().showCompletedTodayMeetings ?? false;
  const status = getLastCalendarStatus();
  const statusKind = status.kind;
  const statusCode = status.kind === "err" ? status.code : null;
  const signature = trayMenuSignature(
    ui,
    events,
    showTomorrow,
    statusKind,
    statusCode,
    Date.now(),
    showCompletedToday,
    isCheckingCalendar(ui),
  );
  if (options?.force !== true && signature === lastMenuSignature && lastContextMenu !== null) {
    if (isPerfTraceEnabled()) {
      perfTrace({
        operation: "tray-rebuild",
        outcome: "ok",
        startMs: 0,
        durationMs: 0,
        count: 0, // signature skip
      });
    }
    return;
  }
  lastMenuSignature = signature;
  const t0 = performance.now();
  const template = buildContextMenuTemplate(mainWindow);
  const menu = Menu.buildFromTemplate(template);
  lastContextMenu = menu;
  // Install so right-click / status-item activation works before first click (macOS + Windows).
  tray?.setContextMenu(menu);
  if (isPerfTraceEnabled()) {
    perfTrace({
      operation: "tray-rebuild",
      outcome: "ok",
      startMs: t0,
      durationMs: Math.max(0, performance.now() - t0),
      count: events.length,
    });
  }
}

/**
 * macOS menu-bar icon: 18pt + 36pt (@2x) dark/light PNGs.
 */
function buildDarwinIcon(isDark: boolean): Electron.NativeImage {
  const dir = assetsDir();
  const suffix = isDark ? "dark" : "light";
  const icon1x = nativeImage.createFromPath(path.join(dir, `tray-icon-${suffix}.png`));
  const icon2x = nativeImage.createFromPath(path.join(dir, `tray-icon-${suffix}@2x.png`));
  if (icon1x.isEmpty() || icon2x.isEmpty()) {
    mainLog.error("tray-icon-missing");
    return nativeImage.createEmpty();
  }
  const icon = nativeImage.createEmpty();
  icon.addRepresentation({ scaleFactor: 1.0, buffer: icon1x.toPNG() });
  icon.addRepresentation({ scaleFactor: 2.0, buffer: icon2x.toPNG() });
  return icon;
}

/**
 * Windows notification-area icon: dedicated 16×16 and 32×32 PNGs (no templates).
 * Falls back to resizing macOS assets if win assets are missing.
 */
function buildWindowsIcon(isDark: boolean): Electron.NativeImage {
  const dir = assetsDir();
  const suffix = isDark ? "dark" : "light";
  const icon16 = nativeImage.createFromPath(path.join(dir, `tray-icon-win-${suffix}-16.png`));
  const icon32 = nativeImage.createFromPath(path.join(dir, `tray-icon-win-${suffix}-32.png`));

  if (!icon16.isEmpty() && !icon32.isEmpty()) {
    const icon = nativeImage.createEmpty();
    icon.addRepresentation({ scaleFactor: 1.0, buffer: icon16.toPNG() });
    icon.addRepresentation({ scaleFactor: 2.0, buffer: icon32.toPNG() });
    return icon;
  }

  // Fallback: resize existing macOS tray assets
  const fallback = nativeImage.createFromPath(path.join(dir, `tray-icon-${suffix}@2x.png`));
  if (fallback.isEmpty()) {
    mainLog.error("tray-icon-missing");
    return nativeImage.createEmpty();
  }
  return fallback.resize({ width: 16, height: 16 });
}

function buildIcon(isDark: boolean): Electron.NativeImage {
  return isDarwin() ? buildDarwinIcon(isDark) : buildWindowsIcon(isDark);
}

function applyToolTip(text: string): void {
  if (!tray) return;
  if (lastToolTip === text) return;
  lastToolTip = text;
  tray.setToolTip(text);
}

/**
 * Build the countdown label shared by macOS title and Windows tooltip.
 * Exported for unit tests.
 */
export function formatTrayCountdownLabel(
  title: string,
  minsRemaining?: number,
  inMeeting?: boolean,
): string {
  const truncated =
    title.length > TRAY_TITLE_MAX_CHARS ? title.slice(0, TRAY_TITLE_MAX_CHARS) + "\u2026" : title;
  if (minsRemaining !== undefined && minsRemaining > 0) {
    if (inMeeting) {
      return truncated + " " + formatRemainingTime(minsRemaining);
    }
    const suffix = minsRemaining === 1 ? " in 1 min" : ` in ${minsRemaining} mins`;
    return truncated + suffix;
  }
  return truncated;
}

/**
 * Truncate a string to maxLen with an ellipsis when needed.
 * Exported for unit tests.
 */
export function truncateTrayTooltip(text: string, maxLen: number = TRAY_TOOLTIP_MAX_CHARS): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return "\u2026";
  return text.slice(0, maxLen - 1) + "\u2026";
}

/**
 * Build the Windows tooltip string for a countdown (or idle/offline).
 * Exported for unit tests.
 */
export function buildWindowsTrayTooltip(
  title: string | null,
  minsRemaining?: number,
  inMeeting?: boolean,
  offline?: boolean,
): string {
  if (!title) {
    return offline ? OFFLINE_TRAY_TOOLTIP : DEFAULT_TRAY_TOOLTIP;
  }
  const label = formatTrayCountdownLabel(title, minsRemaining, inMeeting);
  const full = `${DEFAULT_TRAY_TOOLTIP} — ${label}`;
  return truncateTrayTooltip(full);
}

export function setupTray(mainWindow: BrowserWindow, graph: AppGraph): void {
  trayGraph = graph;
  cachedUiAtMs = Date.now();
  // IMPORTANT: use nativeImage.createFromPath() — it understands asar virtual paths.
  // fs.readFileSync() does NOT resolve asar paths in the main process and will throw,
  // which silently prevents the tray from ever being created.
  tray = new Tray(buildIcon(nativeTheme.shouldUseDarkColors));
  lastToolTip = null;
  applyToolTip(DEFAULT_TRAY_TOOLTIP);

  themeListener = (): void => {
    tray?.setImage(buildIcon(nativeTheme.shouldUseDarkColors));
  };
  nativeTheme.on("updated", themeListener);

  if (!beforeQuitRegistered) {
    beforeQuitRegistered = true;
    app.once("before-quit", destroyTray);
  }

  if (!meetingsListener) {
    meetingsListener = (events: MeetingEvent[]): void => {
      cachedMeetings = events;
      requestTrayRebuild(mainWindow);
    };
    mainBus.on("meeting-list-updated", meetingsListener);
  }

  if (!statusListener) {
    statusListener = (status: CalendarUiState): void => {
      cachedUi = status;
      cachedUiAtMs = Date.now();
      if (status.events) {
        cachedMeetings = status.events;
      }
      requestTrayRebuild(mainWindow);
      // Refresh idle tooltip if offline flag flipped while no countdown title
      if (!isDarwin() && lastToolTip !== null && !lastToolTip.includes(" — ")) {
        applyToolTip(status.offline ? OFFLINE_TRAY_TOOLTIP : DEFAULT_TRAY_TOOLTIP);
      }
    };
    mainBus.on("calendar-status-updated", statusListener);
  }

  // Rebuild menu when updater label changes (Checking… / Restart to Update…).
  setUpdaterUiStateListener(() => {
    forceTrayMenuRefresh();
  });

  requestTrayRebuild(mainWindow, { force: true });

  tray.on("click", () => {
    // Soft refresh: keep 10s auto coalesce so rapid clicks do not thrash EventKit.
    // Explicit menu Refresh uses reason "user" (immediate re-fetch).
    void graph.scheduler.forcePoll({ reason: "auto" });
    // Windows: left-click should open the menu (right-click uses setContextMenu).
    // macOS: keep click = refresh only; menu is the status-item context menu.
    // Force sync rebuild from cache so ended meetings are filtered with Date.now()
    // before popup (forcePoll remains async for calendar freshness).
    if (!isDarwin() && tray) {
      refreshContextMenu(mainWindow, { force: true });
      if (lastContextMenu) {
        tray.popUpContextMenu(lastContextMenu);
      }
    }
  });
}

/**
 * Rebuild the tray menu at once, whatever its signature says (updater label, completed-meetings
 * toggle). Replacing an open menu can close it, so clock-driven callers use
 * {@link requestTrayRebuild} instead. Safe no-op when tray is not set up.
 */
export function forceTrayMenuRefresh(): void {
  if (!tray || !lastRebuildWindow) return;
  refreshContextMenu(lastRebuildWindow, { force: true });
}

/**
 * Destroy the tray and remove listeners.
 * Safe to call multiple times.
 */
export function destroyTray(): void {
  setUpdaterUiStateListener(null);
  trayGraph = null;
  lastRebuildWindow = null;
  if (meetingsListener) {
    mainBus.off("meeting-list-updated", meetingsListener);
    meetingsListener = null;
  }
  if (statusListener) {
    mainBus.off("calendar-status-updated", statusListener);
    statusListener = null;
  }
  cachedMeetings = null;
  cachedUi = null;
  lastToolTip = null;
  lastContextMenu = null;
  lastMenuSignature = null;
  clearCacheAgeTimer();
  rebuildCoalesceScheduled = false;
  beforeQuitRegistered = false;
  if (themeListener) {
    nativeTheme.removeListener("updated", themeListener);
    themeListener = null;
  }
  if (tray) {
    tray.destroy();
    tray = null;
  }
}

/**
 * Update the tray countdown label.
 * - macOS: status item title via `tray.setTitle`
 * - Windows: length-capped tooltip via `tray.setToolTip` (skips no-op updates)
 */
export function updateTrayTitle(
  title: string | null,
  minsRemaining?: number,
  inMeeting?: boolean,
): void {
  if (!tray) return;

  if (isDarwin()) {
    if (!title) {
      tray.setTitle("");
      return;
    }
    tray.setTitle(formatTrayCountdownLabel(title, minsRemaining, inMeeting));
    return;
  }

  const offline = (trayGraph?.calendar.getUiState() ?? cachedUi)?.offline ?? false;
  applyToolTip(buildWindowsTrayTooltip(title, minsRemaining, inMeeting, offline));
}
