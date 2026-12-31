/**
 * Packaged alert probe: how long an alert takes from `showAlert` until it is on screen, with the
 * window kept between alerts and with a new window each time.
 * Synthetic events only; no payload content in traces.
 */

import { app, type BrowserWindow } from "electron";

import { asEventId, asIsoUtc } from "../../../domain/entities/brand.js";
import type { MeetingEvent } from "../../../domain/entities/meeting-event.js";
import {
  captureAlertPresentation,
  destroyAlertWindow,
  handleAlertDismissal,
  showAlert,
} from "../../windows/alert-window.js";
import { flushPerfTraceToUserData } from "../../utils/performance-trace-file.js";
import { perfTrace } from "../../utils/performance-trace.js";

/** Measured alerts per sequence. The harness wants all of them (`MIN_ALERT_SAMPLES`). */
const SAMPLES = 20;
/** How long a window may take to appear or to go. One such wait has to fit the surface budget. */
const WINDOW_REPORT_LIMIT_MS = 10_000;

/** The `count` of a row says how its window came about. */
const KEPT_WINDOW = 1;
const NEW_WINDOW = 2;

const noop = (): void => undefined;
const canShowSyntheticAlert = (): boolean => true;

function syntheticMeeting(seed: number): MeetingEvent {
  const now = Date.now();
  const start = new Date(now + 60_000).toISOString();
  const end = new Date(now + 120_000).toISOString();
  const id = asEventId(`syn-alert-${seed}`);
  const s = asIsoUtc(start);
  const e = asIsoUtc(end);
  if (!id.ok || !s.ok || !e.ok) {
    throw new Error("synthetic meeting brand failed");
  }
  // Long / CJK synthetic titles for layout stress (not logged to traces).
  const title =
    seed % 3 === 0 ? `会議 ${seed} ` + "漢".repeat(40) : `syn-alert-${seed}-` + "x".repeat(80);
  return {
    id: id.value,
    title,
    startDate: s.value,
    endDate: e.value,
    calendarName: "probe",
    isAllDay: false,
  };
}

type WindowReport = "show" | "hide";

/** Every window that opens during this probe is an alert window. */
interface AlertWindows {
  opened: number;
  onReport: (win: BrowserWindow, report: WindowReport) => void;
}

/** Run `act` and wait until an alert window reports that it appeared or went. */
function reported(windows: AlertWindows, report: WindowReport, act: () => void) {
  return new Promise<BrowserWindow>((resolve, reject) => {
    const limit = setTimeout(() => {
      reject(new Error(`alert window: no ${report} within ${WINDOW_REPORT_LIMIT_MS} ms`));
    }, WINDOW_REPORT_LIMIT_MS);
    windows.onReport = (win, seen) => {
      if (seen !== report) return;
      clearTimeout(limit);
      resolve(win);
    };
    act();
  });
}

/** Answer the alert the way the page does when the user dismisses it. */
function dismiss(win: BrowserWindow, { id }: MeetingEvent): void {
  const origin = captureAlertPresentation(win.webContents, {
    id,
    epoch: win.__alertGeneration ?? -1,
  });
  if (origin === null) throw new Error("alert window: shows another alert");
  handleAlertDismissal(origin, "begin", noop);
  handleAlertDismissal(origin, "finish", noop);
}

/** One alert at a time: the next one is asked for only after the last one has left the screen. */
async function runSequence(
  windows: AlertWindows,
  sequence: typeof KEPT_WINDOW | typeof NEW_WINDOW,
): Promise<void> {
  windows.opened = 0;
  for (let alert = 0; alert <= SAMPLES; alert++) {
    const meeting = syntheticMeeting(alert);
    const startMs = performance.now();
    const win = await reported(windows, "show", () => {
      showAlert(meeting, noop, undefined, canShowSyntheticAlert);
    });
    const durationMs = performance.now() - startMs;
    await reported(windows, "hide", () => {
      dismiss(win, meeting);
    });

    const expected = sequence === KEPT_WINDOW ? 1 : alert + 1;
    if (windows.opened !== expected) {
      throw new Error(`alert probe: ${windows.opened} windows instead of ${expected}`);
    }
    if (sequence === NEW_WINDOW) destroyAlertWindow();
    // The first alert has to open the kept window too, so neither sequence counts its first one.
    if (alert === 0) continue;
    perfTrace({
      operation: "alert-lifecycle",
      outcome: "ok",
      startMs,
      durationMs,
      count: sequence,
    });
  }
}

export async function runAlertProbe(userDataPath: string): Promise<void> {
  const windows: AlertWindows = { opened: 0, onReport: noop };
  const watch = (_event: unknown, win: BrowserWindow): void => {
    windows.opened += 1;
    win.on("show", () => {
      windows.onReport(win, "show");
    });
    win.on("hide", () => {
      windows.onReport(win, "hide");
    });
  };
  app.on("browser-window-created", watch);
  try {
    await runSequence(windows, KEPT_WINDOW);
    destroyAlertWindow();
    await runSequence(windows, NEW_WINDOW);
  } finally {
    app.off("browser-window-created", watch);
    destroyAlertWindow();
  }
  flushPerfTraceToUserData(userDataPath);
}
