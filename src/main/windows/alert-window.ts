import { IPC_CHANNELS } from "../../shared/ipc-channels.js";
import type { AlertPayload } from "../../shared/alert.js";
import type { MeetingEvent } from "../../domain/entities/meeting-event.js";
import { BrowserWindow, type WebContents } from "electron";
import type { AlertPresentationOrigin } from "./alert-presentation.js";
import { isUpdateInstalling } from "./update-install.js";
import {
  SECURE_WEB_PREFERENCES,
  getPreloadPath,
  loadWindowContent,
  onPageLost,
} from "../utils/browser-window.js";
import {
  applyAlertAlwaysOnTop,
  platformWindowChrome,
  removeDefaultMenu,
} from "../utils/window-chrome.js";
import { isDarwin } from "../platform/os.js";
import { windowLog } from "../utils/log.js";

import { typedSend } from "../ipc-handlers/shared.js";
import type { EventId, IsoUtc } from "../../domain/entities/brand.js";

const ALERT_WIDTH = 500;
const MIN_ALERT_HEIGHT = 280;
const MAX_ALERT_HEIGHT = 480;

/** How long a page may take to load, to clear its old card or to report its height. */
const PAGE_STEP_LIMIT_MS = 10_000;
/**
 * A dying page rejects the measurement just before Electron reports it gone. Wait this long for
 * that report before showing the alert unmeasured.
 */
const PAGE_LOSS_GRACE_MS = 250;
/** How long the page may take to render the card before the alert is shown unmeasured. */
const CARD_WAIT_MS = 250;
/** How long an unanswered alert keeps the window while another one waits. */
const MIN_DISPLAY_MS = 10_000;

interface AlertPresentation {
  event: MeetingEvent;
  onDismiss: () => void;
  autoOpenAt?: IsoUtc;
  canShow: () => boolean;
  /** Set once its page broke before anyone saw it, so that it gets only one more window. */
  retried?: true;
  /** Set once it has been on screen. */
  shown?: true;
}

function toAlertPayload(event: MeetingEvent, autoOpenAt?: IsoUtc): AlertPayload {
  const payload: AlertPayload = {
    id: event.id,
    title: event.title,
    startDate: event.startDate,
    endDate: event.endDate,
    calendarName: event.calendarName,
    isAllDay: event.isAllDay,
    hasMeetUrl: !!event.meetUrl,
  };
  if (event.description !== undefined) {
    payload.description = event.description;
  }
  if (autoOpenAt !== undefined) {
    payload.autoOpenAt = autoOpenAt;
  }
  return payload;
}

let alertWindow: BrowserWindow | null = null;
let isAlertShowing = false;
let activePresentation: AlertPresentation | null = null;
let activeOrigin: AlertPresentationOrigin | null = null;
let completionReason: "explicit" | "joined" | null = null;
let alertReady = false;
/** When the active alert appeared on screen; null while it is being prepared. */
let onScreenSinceMs: number | null = null;
/** Whether the alert window had the keyboard when the last turn ended. */
let turnKeepsFocus = false;
/** The one deadline of the active presentation. */
let presentationTimer: ReturnType<typeof setTimeout> | null = null;
/** FIFO queue preserves optional autoOpenAt for stacked presentations. */
const pendingAlerts: AlertPresentation[] = [];
/** Prefer hide/show reuse when the prior window is still alive (same security prefs). */
let reuseGeneration = 0;
/** At most one reserved dequeue → present handoff (module-owned). */
let queuedImmediate: ReturnType<typeof setImmediate> | null = null;

/**
 * Reserve the presentation slot, then shift+present on the next tick.
 * Destroy clears `queuedImmediate` and bumps generation so stale callbacks no-op.
 */
function processNextAlert(): void {
  if (queuedImmediate !== null) return;
  if (isAlertShowing || pendingAlerts.length === 0) return;

  // Reserve before scheduling so concurrent showAlert queues behind this owner.
  isAlertShowing = true;
  const reservedGeneration = reuseGeneration;
  queuedImmediate = setImmediate(() => {
    queuedImmediate = null;
    if (reservedGeneration !== reuseGeneration) {
      // Generation advanced via destroy or in-place reschedule while we waited.
      // Do NOT clear isAlertShowing: a live reschedule already owns the slot, and
      // destroy already cleared flags/queue. Only re-drive if nobody is presenting.
      if (!isAlertShowing && pendingAlerts.length > 0) {
        processNextAlert();
      }
      return;
    }
    const next = pendingAlerts.shift();
    if (!next) {
      isAlertShowing = false;
      return;
    }
    if (!isWorthShowing(next)) {
      isAlertShowing = false;
      processNextAlert();
      return;
    }
    showAlertInternal(next);
  });
}

/** Every eligible alert is shown once. It comes round again only until its meeting starts. */
function isWorthShowing({ event, canShow, shown }: AlertPresentation): boolean {
  return canShow() && (shown === undefined || new Date(event.startDate).getTime() > Date.now());
}

function setPresentationTimer(delayMs: number, onExpire: () => void): void {
  if (presentationTimer !== null) clearTimeout(presentationTimer);
  presentationTimer = setTimeout(() => {
    presentationTimer = null;
    onExpire();
  }, delayMs);
}

/** End ownership of the slot. Everything the presentation still has in flight becomes stale. */
function releasePresentation(): void {
  if (presentationTimer !== null) clearTimeout(presentationTimer);
  presentationTimer = null;
  reuseGeneration += 1;
  activeOrigin = null;
  completionReason = null;
  activePresentation = null;
  onScreenSinceMs = null;
  isAlertShowing = false;
}

/** Limit the turn of the alert on screen once another alert waits for the window. */
function scheduleTurnEnd(): void {
  if (onScreenSinceMs === null || pendingAlerts.length === 0) return;
  setPresentationTimer(Math.max(0, onScreenSinceMs + MIN_DISPLAY_MS - performance.now()), endTurn);
}

/**
 * Give the window to the next waiting alert and queue the current one again. This is not a
 * dismissal: its handler does not run and its pending browser open stays armed.
 */
function endTurn(): void {
  const origin = activeOrigin;
  const current = activePresentation;
  if (origin === null || current === null) return;
  if (completionReason !== null) {
    // Already answered. Only the page's exit animation is still running.
    finishAnsweredAlert(origin);
    return;
  }
  if (!pendingAlerts.some(isWorthShowing)) return;

  const win = origin.window;
  turnKeepsFocus = win.isFocused();
  releasePresentation();
  delete win.__alertUid;
  win.hide();
  if (isWorthShowing(current)) pendingAlerts.push(current);
  processNextAlert();
}

function isCurrentPresentation(win: BrowserWindow, generation: number): boolean {
  return (
    !win.isDestroyed() &&
    !win.webContents.isDestroyed() &&
    alertWindow === win &&
    generation === reuseGeneration
  );
}

export function isAlertSender(sender: WebContents | undefined): sender is WebContents {
  return (
    !!sender &&
    alertWindow !== null &&
    !alertWindow.isDestroyed() &&
    !sender.isDestroyed() &&
    alertWindow.webContents === sender
  );
}

export function captureAlertPresentation(
  sender: WebContents,
  identity: { readonly id: EventId; readonly epoch: number },
): AlertPresentationOrigin | null {
  const origin = activeOrigin;
  return origin &&
    isAlertSender(sender) &&
    origin.webContents === sender &&
    origin.id === identity.id &&
    origin.epoch === identity.epoch &&
    isCurrentPresentation(origin.window, origin.epoch)
    ? origin
    : null;
}

export function closeAlertPresentation(origin: AlertPresentationOrigin): boolean {
  if (activeOrigin !== origin || !isCurrentPresentation(origin.window, origin.epoch)) return false;
  // Invalidate before hide or user callbacks can reenter the state machine.
  releasePresentation();
  origin.window.hide();
  processNextAlert();
  return true;
}

export function authorizeAlertJoinCompletion(origin: AlertPresentationOrigin): void {
  if (activeOrigin !== origin || !isCurrentPresentation(origin.window, origin.epoch)) {
    // It gave way while its meeting was opening, so it need not come round again.
    const queued = pendingAlerts.findIndex(
      (entry) => entry.event.id === origin.id && entry.onDismiss === origin.onDismiss,
    );
    if (queued !== -1) pendingAlerts.splice(queued, 1);
    return;
  }
  completionReason ??= "joined";
}

function finishAnsweredAlert(origin: AlertPresentationOrigin): void {
  const reason = completionReason;
  if (reason !== null && closeAlertPresentation(origin) && reason === "explicit")
    origin.onDismiss();
}

export function handleAlertDismissal(
  origin: AlertPresentationOrigin,
  phase: "begin" | "finish",
  cancel: (id: EventId) => void,
): void {
  if (activeOrigin !== origin || !isCurrentPresentation(origin.window, origin.epoch)) return;
  switch (phase) {
    case "begin":
      if (completionReason !== null) return;
      completionReason = "explicit";
      cancel(origin.id);
      return;
    case "finish":
      finishAnsweredAlert(origin);
      return;
  }
}

function installOrigin(
  win: BrowserWindow,
  generation: number,
  presentation: AlertPresentation,
): void {
  activeOrigin = Object.freeze({
    window: win,
    webContents: win.webContents,
    epoch: generation,
    id: presentation.event.id,
    onDismiss: presentation.onDismiss,
  });
  completionReason = null;
}

export function showAlert(
  event: MeetingEvent,
  onDismiss: () => void,
  autoOpenAt: IsoUtc | undefined,
  canShow: () => boolean,
): void {
  const startMs = new Date(event.startDate).getTime();
  // If same uid but different startMs, the meeting was rescheduled — replace in-place.
  if (
    isAlertShowing &&
    alertWindow &&
    !alertWindow.isDestroyed() &&
    alertWindow.__alertUid === event.id
  ) {
    const sameStart = alertWindow.__alertStartMs === startMs;
    if (sameStart) {
      if (activePresentation?.canShow()) return;
    }
    if (!canShow()) {
      if (sameStart && !alertWindow.isVisible()) {
        consumePresentation(alertWindow, alertWindow.__alertGeneration ?? -1);
      }
      return;
    }
    // Rescheduling replaces presentation ownership without canceling the ID-based pending open.
    const presentation: AlertPresentation = { event, onDismiss, canShow };
    if (autoOpenAt !== undefined) presentation.autoOpenAt = autoOpenAt;
    showAlertInternal(presentation, sameStart && !alertReady);
    return;
  }
  const queuedIndex = pendingAlerts.findIndex((entry) => entry.event.id === event.id);
  if (queuedIndex !== -1) {
    const existing = pendingAlerts[queuedIndex];
    if (existing && new Date(existing.event.startDate).getTime() === startMs) {
      if (existing.canShow()) {
        if (autoOpenAt !== undefined) {
          existing.autoOpenAt = autoOpenAt;
        }
        return;
      }
    }
    // Replace queued entry in-place to preserve order (keep autoOpenAt).
    const next: AlertPresentation = { event, onDismiss, canShow };
    if (autoOpenAt !== undefined) next.autoOpenAt = autoOpenAt;
    pendingAlerts[queuedIndex] = next;
    scheduleTurnEnd();
    return;
  }

  if (isAlertShowing) {
    const entry: AlertPresentation = { event, onDismiss, canShow };
    if (autoOpenAt !== undefined) entry.autoOpenAt = autoOpenAt;
    pendingAlerts.push(entry);
    scheduleTurnEnd();
    return;
  }

  isAlertShowing = true;
  const presentation: AlertPresentation = { event, onDismiss, canShow };
  if (autoOpenAt !== undefined) presentation.autoOpenAt = autoOpenAt;
  showAlertInternal(presentation);
}

function presentAlertPayload(
  win: BrowserWindow,
  presentation: AlertPresentation,
  generation: number,
): void {
  if (!isCurrentPresentation(win, generation)) return;
  if (!presentation.canShow()) {
    consumePresentation(win, generation);
    return;
  }
  typedSend(win.webContents, IPC_CHANNELS.ALERT_SHOW, {
    epoch: generation,
    payload: toAlertPayload(presentation.event, presentation.autoOpenAt),
  });
  limitPageStep(win);
  win.webContents
    .executeJavaScript(
      `new Promise((resolve) => {
          const measure = () => {
            const app = document.getElementById("app");
            const card = document.querySelector(".alert-card");
            if (!app || !card) return false;
            // A scrollbar left from a smaller window would narrow the card.
            app.style.overflow = "hidden";
            const appStyles = window.getComputedStyle(app);
            const paddingTop = Number.parseFloat(appStyles.paddingTop) || 0;
            const paddingBottom = Number.parseFloat(appStyles.paddingBottom) || 0;
            // The layout height ignores the entry animation's scale.
            const cardHeight = Number.parseFloat(window.getComputedStyle(card).height) || 0;
            app.style.overflow = "";
            resolve(Math.ceil(cardHeight + paddingTop + paddingBottom));
            return true;
          };
          if (measure()) return;
          // This script can overtake the alert message, so the card may still be missing.
          const observer = new window.MutationObserver(() => {
            if (!measure()) return;
            observer.disconnect();
            window.clearTimeout(giveUp);
          });
          observer.observe(document.documentElement, { childList: true, subtree: true });
          const giveUp = window.setTimeout(() => {
            observer.disconnect();
            resolve(0);
          }, ${CARD_WAIT_MS});
        })`,
    )
    .then((contentHeight: number) => {
      if (!isCurrentPresentation(win, generation)) return;
      if (!presentation.canShow()) {
        consumePresentation(win, generation);
        return;
      }
      putOnScreen(win, presentation, contentHeight);
    })
    .catch(() => {
      if (!isCurrentPresentation(win, generation)) return;
      setPresentationTimer(PAGE_LOSS_GRACE_MS, () => {
        if (!presentation.canShow()) {
          consumePresentation(win, generation);
          return;
        }
        putOnScreen(win, presentation);
      });
    });
}

/** Show the alert at its content height, or at the largest size when that height is unknown. */
function putOnScreen(win: BrowserWindow, presentation: AlertPresentation, contentHeight = 0): void {
  if (presentationTimer !== null) clearTimeout(presentationTimer);
  presentationTimer = null;
  const height =
    contentHeight > 0
      ? Math.max(MIN_ALERT_HEIGHT, Math.min(MAX_ALERT_HEIGHT, contentHeight))
      : MAX_ALERT_HEIGHT;
  // On Windows the outer size includes the title bar, which would cut off the buttons.
  if (isDarwin()) win.setSize(ALERT_WIDTH, height, false);
  else win.setContentSize(ALERT_WIDTH, height, false);
  // An alert that comes round again must not take the keyboard from another app.
  if (presentation.shown === undefined || turnKeepsFocus) win.show();
  else win.showInactive();
  presentation.shown = true;
  onScreenSinceMs = performance.now();
  scheduleTurnEnd();
}

function consumePresentation(win: BrowserWindow, generation: number): void {
  if (!isCurrentPresentation(win, generation)) return;
  releasePresentation();
  delete win.__alertUid;
  processNextAlert();
}

/** Replace the window when the page does not finish its current step in time. */
function limitPageStep(win: BrowserWindow): void {
  setPresentationTimer(PAGE_STEP_LIMIT_MS, () => {
    windowLog.error("page-unresponsive", { part: "alert" });
    discardBrokenWindow(win);
  });
}

/**
 * Drop a window whose page can't be used. This is not a dismissal: pending browser opens and
 * the queue stay. An alert nobody has seen yet is tried once more in a new window.
 */
function discardBrokenWindow(win: BrowserWindow): void {
  if (alertWindow !== win) return;
  // Detach before destroying, because `closed` on the current window clears the queue.
  alertWindow = null;
  alertReady = false;
  win.__forceDestroy = true;
  win.destroy();

  const lost = activePresentation;
  // Nothing was presented. A reserved handoff creates its own window.
  if (lost === null) return;
  const wasSeen = onScreenSinceMs !== null;
  releasePresentation();
  if (!wasSeen && lost.retried === undefined && lost.canShow()) {
    lost.retried = true;
    isAlertShowing = true;
    showAlertInternal(lost);
    return;
  }
  processNextAlert();
}

function showAlertInternal(presentation: AlertPresentation, waitForReady = false): void {
  const { event } = presentation;
  const startMs = new Date(event.startDate).getTime();
  reuseGeneration += 1;
  const generation = reuseGeneration;
  activePresentation = presentation;
  onScreenSinceMs = null;

  // Prefer reusing a hidden-but-alive window (same SECURE_WEB_PREFERENCES, no recreate).
  if (alertWindow && !alertWindow.isDestroyed()) {
    const win = alertWindow;
    win.__alertUid = event.id;
    win.__alertStartMs = startMs;
    win.__alertGeneration = generation;
    installOrigin(win, generation, presentation);
    applyAlertAlwaysOnTop(win);
    limitPageStep(win);
    if (waitForReady) {
      win.once("ready-to-show", () => {
        if (!isCurrentPresentation(win, generation)) return;
        alertReady = true;
        presentAlertPayload(win, presentation, generation);
      });
      return;
    }
    if (win.isVisible()) {
      win.hide();
    }
    // Clear prior DOM then push the new synthetic generation's payload.
    void win.webContents
      .executeJavaScript(
        `(() => { const app = document.getElementById("app"); if (app) app.innerHTML = ""; return true; })()`,
      )
      .catch(() => undefined)
      .then(() => {
        if (!isCurrentPresentation(win, generation)) return;
        presentAlertPayload(win, presentation, generation);
      });
    return;
  }

  const chrome = platformWindowChrome("alert");
  const win = new BrowserWindow({
    width: ALERT_WIDTH,
    height: MAX_ALERT_HEIGHT,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    // One click answers an alert that came round again without taking the keyboard.
    acceptFirstMouse: true,
    show: false,
    ...chrome,
    webPreferences: {
      preload: getPreloadPath(),
      ...SECURE_WEB_PREFERENCES,
    },
  });
  alertWindow = win;
  alertReady = false;
  win.__alertUid = event.id;
  win.__alertStartMs = startMs;
  win.__alertGeneration = generation;
  installOrigin(win, generation, presentation);
  removeDefaultMenu(win);
  applyAlertAlwaysOnTop(win);
  limitPageStep(win);

  onPageLost(win, "alert", () => {
    discardBrokenWindow(win);
  });
  loadWindowContent(win, "alert");

  win.once("ready-to-show", () => {
    if (!isCurrentPresentation(win, generation)) return;
    alertReady = true;
    presentAlertPayload(win, presentation, generation);
  });

  // Prefer hide over destroy so the next alert can reuse this window (same webPreferences).
  win.on("close", (closeEvent) => {
    if (win.__forceDestroy || isUpdateInstalling()) return;
    closeEvent.preventDefault();
    // An anonymous native close cannot prove which presentation requested it.
  });

  win.on("closed", () => {
    // Only the current window ref may clear shared module state.
    if (alertWindow !== win) return;
    resetAlertState();
  });
}

/** Forget the window, the active alert and the queue. */
function resetAlertState(): void {
  if (queuedImmediate !== null) clearImmediate(queuedImmediate);
  queuedImmediate = null;
  releasePresentation();
  pendingAlerts.length = 0;
  alertReady = false;
  alertWindow = null;
}

/** Force-destroy any alert window (shutdown / tests). Does not cancel pending browser-open. */
export function destroyAlertWindow(): void {
  const win = alertWindow;
  resetAlertState();
  if (win && !win.isDestroyed()) {
    win.__forceDestroy = true;
    win.destroy();
  }
}

declare module "electron" {
  interface BrowserWindow {
    __alertUid?: EventId;
    __alertStartMs?: number;
    __alertGeneration?: number;
    __forceDestroy?: boolean;
  }
}
