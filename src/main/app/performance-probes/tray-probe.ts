/**
 * Packaged tray rebuild probe: drives the production tray through the calendar signals and
 * through forced rebuilds. It marks what it asks for; the tray alone writes what came of it.
 * Synthetic markers only (no real titles/URLs).
 */

import { BrowserWindow } from "electron";

import { asEventId, asIsoUtc } from "../../../domain/entities/brand.js";
import type { MeetingEvent } from "../../../domain/entities/meeting-event.js";
import type { CalendarUiState } from "../../../domain/entities/calendar-ui-state.js";
import { createAppGraph } from "../../composition/app-graph.js";
import { mainBus } from "../../events.js";
import { destroyTray, setupTray, requestTrayRebuild } from "../../tray.js";
import { SECURE_WEB_PREFERENCES, getPreloadPath } from "../../utils/browser-window.js";
import { flushPerfTraceToUserData } from "../../utils/performance-trace-file.js";
import { type PerfTraceTrayPhase, perfTrace } from "../../utils/performance-trace.js";

/** Menu sizes, as in `TRAY_SIZES` of the harness. */
const SIZES = [20, 200, 1000] as const;
/** Pairs of refreshes for each size and spacing. The second one brings the same meetings again. */
const REFRESH_PAIRS = 5;
/** Rebuilds for each size that only serve to time the menu. */
const FORCED_REBUILDS = 30;

function syntheticEvents(count: number, nowMs: number, revision: number): MeetingEvent[] {
  const events: MeetingEvent[] = [];
  for (let i = 0; i < count; i++) {
    // From an hour ahead on, because a meeting that starts changes the menu by itself.
    const startMs = nowMs + (i + 60) * 60_000;
    const start = new Date(startMs).toISOString();
    const end = new Date(startMs + 30 * 60_000).toISOString();
    const id = asEventId(`syn-tray-${i}`);
    const s = asIsoUtc(start);
    const e = asIsoUtc(end);
    if (!id.ok || !s.ok || !e.ok) continue;
    events.push({
      id: id.value,
      title: `m-${i}-${revision}`,
      startDate: s.value,
      endDate: e.value,
      calendarName: "probe",
      isAllDay: false,
    });
  }
  return events;
}

function syntheticUi(events: MeetingEvent[]): CalendarUiState {
  return {
    permission: "granted",
    phase: events.length > 0 ? "ready" : "empty",
    lastError: null,
    accountEmail: null,
    events,
    offline: false,
    oauthConfigured: true,
    darwinPartialRefreshDiagnostics: null,
    cacheAgeMs: null,
  };
}

/** Note a request right before it is made, so its row comes before the row of the rebuild. */
function markRequest(phase: PerfTraceTrayPhase, size: number): void {
  perfTrace({
    operation: "tray-request",
    phase,
    outcome: "ok",
    startMs: performance.now(),
    durationMs: 0,
    count: size,
  });
}

/** Let the tray answer everything it has been asked so far. */
function trayAnswered(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** The two signals of one calendar refresh. After a poll the list follows the status in a later turn. */
async function sendRefresh(events: MeetingEvent[], spacing: "poll" | "burst"): Promise<void> {
  markRequest("signal", events.length);
  mainBus.emit("calendar-status-updated", syntheticUi(events));
  if (spacing === "poll") await trayAnswered();
  markRequest("signal", events.length);
  mainBus.emit("meeting-list-updated", events);
  await trayAnswered();
}

export async function runTrayProbe(userDataPath: string): Promise<void> {
  const win = new BrowserWindow({
    show: false,
    width: 1,
    height: 1,
    webPreferences: {
      preload: getPreloadPath(),
      ...SECURE_WEB_PREFERENCES,
    },
  });
  try {
    const graph = createAppGraph();
    // The menu reads the settings on every rebuild.
    const settings = await graph.settings.load();
    if (!settings.ok) throw new Error(settings.error);
    setupTray(win, graph);
    // The first menu, which the tray builds without being asked.
    await trayAnswered();

    const nowMs = Date.now();
    let revision = 0;
    for (const size of SIZES) {
      for (const spacing of ["poll", "burst"] as const) {
        for (let pair = 0; pair < REFRESH_PAIRS; pair++) {
          revision += 1;
          await sendRefresh(syntheticEvents(size, nowMs, revision), spacing);
          await sendRefresh(syntheticEvents(size, nowMs, revision), spacing);
        }
      }
      for (let i = 0; i < FORCED_REBUILDS; i++) {
        markRequest("forced", size);
        requestTrayRebuild(win, { force: true });
        await trayAnswered();
      }
    }
    flushPerfTraceToUserData(userDataPath);
  } finally {
    destroyTray();
    if (!win.isDestroyed()) {
      win.destroy();
    }
  }
}
