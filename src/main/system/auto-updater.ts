import { autoUpdater } from "electron-updater";
import type { UpdateCheckResult } from "electron-updater";
import { app, autoUpdater as nativeUpdater, shell } from "electron";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

import { isDarwin, isWin32 } from "../platform/os.js";
import { loggableVersion, updaterLog } from "../utils/log.js";
import { getPackageInfo } from "../utils/packageInfo.js";
import {
  beginUpdateDialogSession,
  isUpdateSessionDismissed,
  presentUpdateDialog,
  type UpdateDialogOptions,
  type UpdateDialogResult,
} from "../windows/update-window.js";
import { setUpdateInstalling } from "../windows/update-install.js";

const execFileAsync = promisify(execFile);

const BACKGROUND_CHECK_DELAY_MS = 5000;
const BACKGROUND_CHECK_INTERVAL_MS = 24 * 60 * 60_000;
/** Wait after a background check that failed or had to be skipped. */
const BACKGROUND_RETRY_INTERVAL_MS = 60 * 60_000;
/** How often the wall clock is compared with the next background check. */
const CLOCK_CHECK_INTERVAL_MS = 15 * 60_000;
/** electron-updater's own timeout has no effect on Electron's network stack. */
const CHECK_TIMEOUT_MS = 60_000;
/** How long a download may go without receiving any bytes. */
const DOWNLOAD_STALL_MS = 120_000;
const CODESIGN_TIMEOUT_MS = 5000;
const CODESIGN_BIN = "/usr/bin/codesign";
/** Canonical Releases URL — pinned host/path; package.json may only confirm the same repo. */
export const CANONICAL_RELEASES_URL = "https://github.com/iWorkforces/GogMeet/releases";

/**
 * What electron-updater reports beyond its events, found by the words it uses. Its lines quote
 * links, paths, certificates and server answers, so only our word for one reaches the log.
 */
export const LIBRARY_REPORTS = [
  ["differential-download-failed", "Cannot download differentially"],
  ["checksum-mismatch", "sha512 checksum mismatch"],
  ["signature-wrong", "Sign verification failed"],
  ["signature-not-checked", "Ignoring signature validation"],
  ["installer-not-started", "Cannot run installer"],
  ["installing-on-quit", "Auto install update on quit"],
] as const;

function reportFromLibrary(level: "info" | "warn" | "error"): (message: unknown) => void {
  return (message) => {
    const text = String(message);
    const report = LIBRARY_REPORTS.find(([, words]) => text.includes(words));
    if (report) updaterLog[level]("library-report", { reason: report[0] });
  };
}

export type UpdaterAvailability = { kind: "ready" } | { kind: "portable" } | { kind: "unpackaged" };

/** How this install may apply updates (resolved once per configure). */
export type UpdateInstallPolicy =
  | { kind: "disabled-unpackaged" }
  | { kind: "disabled-portable" }
  /** `unconfirmed`: codesign gave no answer, so the next check asks it again. */
  | { kind: "feed-only"; unconfirmed?: true }
  | { kind: "full" };

export type UpdaterUiState = "idle" | "checking" | "downloading" | "ready-to-install" | "error";

export interface UpdaterMenuPresentation {
  readonly label: string;
  readonly enabled: boolean;
}

/** A wait this module ended itself; the user is shown its message. */
class UpdateWaitError extends Error {}

/** One download of a new version, from its start until it settles or is given up. */
interface UpdateDownload {
  readonly version: string;
  readonly done: Promise<unknown>;
  readonly giveUp: () => void;
}

interface UpdateCheck {
  readonly result: UpdateCheckResult | null;
  /** The download this check started, if any. */
  readonly download: UpdateDownload | null;
}

type TimerName = "background" | "check" | "download";

/** True when this process is the electron-builder portable build (K26). */
export function isPortableInstall(): boolean {
  const portableDir = process.env["PORTABLE_EXECUTABLE_DIR"];
  if (typeof portableDir === "string" && portableDir.length > 0) {
    return true;
  }
  const portableFile = process.env["PORTABLE_EXECUTABLE_FILE"];
  if (typeof portableFile === "string" && portableFile.length > 0) {
    return true;
  }
  if (process.env["GOGMEET_PORTABLE"] === "1") {
    return true;
  }
  return false;
}

export function getUpdaterAvailability(): UpdaterAvailability {
  if (!app.isPackaged) {
    return { kind: "unpackaged" };
  }
  if (isPortableInstall()) {
    return { kind: "portable" };
  }
  return { kind: "ready" };
}

let uiState: UpdaterUiState = "idle";
/** False until the install policy is definite; every check asks for it until then. */
let configured = false;
let listenersWired = false;
let backgroundScheduled = false;
/** Wall-clock time of the next background check. */
let nextBackgroundCheckAt = 0;
/** Install capability applied at configure (`full` vs `feed-only`). */
let installMode: "full" | "feed-only" = "full";
/** True while a user-initiated check should surface dialogs. */
let userSessionActive = false;
/** Sync gate for the whole manual entry (including dialogs). */
let manualGate = false;
/** True while a message box from this module is open. */
let dialogOpen = false;
/** Prevents double error dialogs when both event + promise reject. */
let userErrorDialogShown = false;
/** Version string from last successful download (for Restart dialog). */
let readyVersion: string | null = null;
/** Single-flight electron-updater check promise (manual + background). */
let checkInFlight: Promise<UpdateCheck> | null = null;
/** A request this module stopped waiting for while electron-updater still holds it. */
let abandonedRequest: Promise<unknown> | null = null;
let activeDownload: UpdateDownload | null = null;
const timers = new Map<TimerName, NodeJS.Timeout>();
let quitting = false;
/**
 * macOS install eligibility cache:
 * - true: Developer ID Application (auto-install eligible)
 * - false: unsigned / ad-hoc / other (feed-only)
 * - null: not probed, or codesign gave no answer
 */
let macInstallEligibleCache: boolean | null = null;
/** Optional listener so tray can rebuild “Checking…” labels. */
let uiStateListener: (() => void) | null = null;

/** Injected dialog host for tests (native update window in production). */
let showMessageBoxImpl: (options: UpdateDialogOptions) => Promise<UpdateDialogResult> = (options) =>
  presentUpdateDialog(options);
/** Injected open-external for tests. */
let openExternalImpl: (url: string) => Promise<void> = (url) => shell.openExternal(url);
/** Injected mac install-eligibility probe for tests. */
let macInstallEligibleProbe: (() => Promise<boolean>) | null = null;

export function getUpdaterUiState(): UpdaterUiState {
  return uiState;
}

export function getInstallModeForTests(): "full" | "feed-only" {
  return installMode;
}

export function getUpdaterMenuPresentation(): UpdaterMenuPresentation {
  if (dialogOpen || manualGate) {
    if (uiState === "ready-to-install") {
      return { label: "Restart to Update…", enabled: false };
    }
    if (uiState === "downloading") {
      return { label: "Downloading Update…", enabled: false };
    }
    if (uiState === "checking") {
      return { label: "Checking for Updates…", enabled: false };
    }
  }
  switch (uiState) {
    case "checking":
      return { label: "Checking for Updates…", enabled: false };
    case "downloading":
      return { label: "Downloading Update…", enabled: false };
    case "ready-to-install":
      // feed-only never arms ready-to-install; full mode allows re-offer
      return { label: "Restart to Update…", enabled: !dialogOpen };
    case "error":
    case "idle":
    default:
      return { label: "Check for Updates…", enabled: !manualGate && !dialogOpen };
  }
}

export function setUpdaterUiStateListener(listener: (() => void) | null): void {
  uiStateListener = listener;
}

/** Test-only: swap dialog / openExternal / codesign probe. */
export function _setAutoUpdaterTestHooks(hooks: {
  showMessageBox?: (options: UpdateDialogOptions) => Promise<UpdateDialogResult>;
  openExternal?: (url: string) => Promise<void>;
  /** When set, overrides Developer ID eligibility probe (true = full install). */
  isMacInstallEligible?: () => Promise<boolean>;
}): void {
  if (hooks.showMessageBox) {
    showMessageBoxImpl = hooks.showMessageBox;
  }
  if (hooks.openExternal) {
    openExternalImpl = hooks.openExternal;
  }
  if (hooks.isMacInstallEligible) {
    macInstallEligibleProbe = hooks.isMacInstallEligible;
  }
}

function notifyUiListener(): void {
  try {
    uiStateListener?.();
  } catch (err: unknown) {
    updaterLog.error("menu-update-failed", { error: err });
  }
}

function setUiState(next: UpdaterUiState): void {
  if (uiState === next) return;
  uiState = next;
  notifyUiListener();
}

/**
 * Safe Releases URL: pinned to iWorkforces/GogMeet on github.com, or package
 * repository only when it matches that host+path.
 */
export function releasesUrl(): string {
  try {
    const info = getPackageInfo();
    const base = info.repository.replace(/\/$/, "");
    const parsed = new URL(base);
    if (
      parsed.protocol === "https:" &&
      parsed.hostname === "github.com" &&
      parsed.username === "" &&
      parsed.password === "" &&
      (parsed.pathname === "/iWorkforces/GogMeet" || parsed.pathname === "/iWorkforces/GogMeet/")
    ) {
      return `${base}/releases`;
    }
  } catch {
    // fall through
  }
  return CANONICAL_RELEASES_URL;
}

async function openReleasesPage(): Promise<void> {
  const url = releasesUrl();
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== "github.com" ||
      !parsed.pathname.startsWith("/iWorkforces/GogMeet")
    ) {
      updaterLog.error("releases-page-refused");
      return;
    }
  } catch {
    updaterLog.error("releases-page-refused");
    return;
  }
  try {
    await openExternalImpl(url);
  } catch (err: unknown) {
    updaterLog.error("releases-page-failed", { error: err });
  }
}

async function showInfoDialog(
  message: string,
  detail?: string,
  buttons: string[] = [],
  type: UpdateDialogOptions["type"] = "info",
  /**
   * Escape / window close response. Defaults to last button index, or 0 when
   * there are no buttons (dismiss-only). Pass `buttons.length` when a single
   * action button should not fire on dismiss (e.g. Open Releases only).
   */
  cancelId?: number,
): Promise<number> {
  const resolvedCancel = cancelId ?? (buttons.length > 0 ? buttons.length - 1 : 0);
  // User already closed the checking window — skip terminal dialogs.
  if (isUpdateSessionDismissed()) {
    return resolvedCancel;
  }
  dialogOpen = true;
  try {
    notifyUiListener();
    const result = await showMessageBoxImpl({
      type,
      buttons,
      defaultId: 0,
      cancelId: resolvedCancel,
      title: "GogMeet Updates",
      message,
      phase: "result",
      ...(detail !== undefined ? { detail } : {}),
    });
    // Checking stub returns -1; treat as dismiss.
    if (result.response < 0) {
      return resolvedCancel;
    }
    return result.response;
  } finally {
    dialogOpen = false;
    notifyUiListener();
  }
}

/** Open the aurora update window in checking phase (non-blocking for the poll). */
async function showCheckingDialog(): Promise<void> {
  dialogOpen = true;
  notifyUiListener();
  try {
    await showMessageBoxImpl({
      type: "info",
      title: "GogMeet Updates",
      message: "Checking for Updates…",
      detail: "Looking for a newer version of GogMeet.",
      buttons: [],
      phase: "checking",
    });
  } catch (err: unknown) {
    updaterLog.error("dialog-failed", { error: err });
    dialogOpen = false;
    notifyUiListener();
  }
  // Keep dialogOpen true while the check runs so the tray item stays disabled.
  // Terminal showInfoDialog / dismiss clears it.
}

/**
 * Resolve path to the .app bundle from the running executable (macOS).
 * Exported for unit tests.
 */
export function macAppBundlePathFromExe(exePath: string): string | null {
  // …/GogMeet.app/Contents/MacOS/GogMeet → …/GogMeet.app
  const macosDir = path.dirname(exePath);
  const contentsDir = path.dirname(macosDir);
  const appDir = path.dirname(contentsDir);
  if (appDir.endsWith(".app")) {
    return appDir;
  }
  return null;
}

/**
 * True when codesign -dvv reports Developer ID Application (not ad-hoc / other).
 * Exported for unit tests of the parser.
 */
export function parseMacDeveloperIdFromCodesignDvv(stderrOrStdout: string): boolean {
  // Reject explicit ad-hoc markers
  if (/Signature=adhoc/i.test(stderrOrStdout) || /flags=.*adhoc/i.test(stderrOrStdout)) {
    return false;
  }
  // Require Developer ID Application authority line
  return /Authority=Developer ID Application:/i.test(stderrOrStdout);
}

/** codesign ran and exited by itself, so its verdict counts. A timeout or failed launch has none. */
function isCodesignAnswer(err: unknown): boolean {
  const answered = typeof (err as { code?: unknown }).code === "number";
  if (!answered) updaterLog.failing("codesign", { error: err });
  return answered;
}

/**
 * Probe whether this macOS install is eligible for Squirrel auto-install
 * (Developer ID Application). A definite answer is cached for the process
 * lifetime; null means codesign gave none and the next call asks again.
 */
export async function isMacInstallEligible(): Promise<boolean | null> {
  if (!isDarwin()) {
    return false;
  }
  if (macInstallEligibleProbe) {
    return macInstallEligibleProbe();
  }
  if (macInstallEligibleCache !== null) {
    return macInstallEligibleCache;
  }
  const exe = app.getPath("exe");
  const bundle = macAppBundlePathFromExe(exe);
  const target = bundle ?? exe;
  try {
    await execFileAsync(CODESIGN_BIN, ["--verify", "--verbose=0", target], {
      timeout: CODESIGN_TIMEOUT_MS,
    });
  } catch (err: unknown) {
    if (!isCodesignAnswer(err)) return null;
    macInstallEligibleCache = false;
    return false;
  }
  // codesign -dvv prints certificate chain to stderr (exit may be 0 or non-zero).
  let detail: string;
  try {
    const { stderr, stdout } = await execFileAsync(CODESIGN_BIN, ["-dvv", target], {
      timeout: CODESIGN_TIMEOUT_MS,
      encoding: "utf8",
    });
    detail = `${stderr ?? ""}\n${stdout ?? ""}`;
  } catch (err: unknown) {
    if (!isCodesignAnswer(err)) return null;
    const e = err as { stderr?: string | Buffer; stdout?: string | Buffer };
    detail = `${e.stderr?.toString() ?? ""}\n${e.stdout?.toString() ?? ""}`;
  }
  macInstallEligibleCache = parseMacDeveloperIdFromCodesignDvv(detail);
  updaterLog.working("codesign");
  return macInstallEligibleCache;
}

/**
 * Resolve install policy for this process (availability + mac Developer ID).
 */
export async function getUpdateInstallPolicy(): Promise<UpdateInstallPolicy> {
  const availability = getUpdaterAvailability();
  if (availability.kind === "unpackaged") {
    return { kind: "disabled-unpackaged" };
  }
  if (availability.kind === "portable") {
    return { kind: "disabled-portable" };
  }
  if (isDarwin()) {
    const eligible = await isMacInstallEligible();
    if (eligible) return { kind: "full" };
    return eligible === null ? { kind: "feed-only", unconfirmed: true } : { kind: "feed-only" };
  }
  // Windows packaged non-portable: full NSIS path (sha512 always; Authenticode
  // when publisherName is present in app-update.yml from a signed build).
  return { kind: "full" };
}

/**
 * Windows: electron-updater skips Authenticode when publisherName is absent.
 * GOGMEET_UNSIGNED=1 forces skip only on packaged dogfood (never unpackaged).
 */
function applyWindowsSignaturePolicy(): void {
  if (!isWin32()) return;
  if (!app.isPackaged) return;
  if (process.env["GOGMEET_UNSIGNED"] !== "1") return;
  try {
    const nsis = autoUpdater as unknown as {
      verifyUpdateCodeSignature: (
        _publisherNames: string[],
        _path: string,
      ) => Promise<string | null>;
    };
    nsis.verifyUpdateCodeSignature = async () => null;
    updaterLog.info("signature-check-off");
  } catch (err: unknown) {
    updaterLog.warn("signature-check-still-on", { error: err });
  }
}

/** Say what happened when this module gave up itself, and `fallback` for any other failure. */
function userFailureMessage(err: unknown, fallback: string): string {
  return err instanceof UpdateWaitError ? err.message : fallback;
}

async function showUserErrorDialog(message: string, detail: string): Promise<void> {
  if (!userSessionActive || userErrorDialogShown) return;
  userErrorDialogShown = true;
  setUiState("error");
  await showInfoDialog(message, detail, [], "error");
  userSessionActive = false;
  setUiState(readyVersion && installMode === "full" ? "ready-to-install" : "idle");
}

function wireEventListeners(): void {
  autoUpdater.on("checking-for-update", () => {
    if (userSessionActive) {
      setUiState("checking");
    }
  });

  autoUpdater.on("update-available", (info) => {
    updaterLog.info("update-available", { version: loggableVersion(info.version) });
    if (userSessionActive && installMode === "full" && !abandonedRequest) {
      setUiState("downloading");
    }
  });

  autoUpdater.on("update-not-available", (info) => {
    updaterLog.info("no-update", { version: loggableVersion(info.version) });
  });

  autoUpdater.on("download-progress", () => {
    restartStallTimer();
    if (userSessionActive && installMode === "full" && uiState !== "downloading") {
      setUiState("downloading");
    }
  });

  autoUpdater.on("update-downloaded", (info) => {
    updaterLog.info("update-downloaded", { version: loggableVersion(info.version) });
    // Should not download in feed-only; never arm install-on-quit UI.
    if (installMode !== "full") return;
    if (abandonedRequest) return;
    // Everything is here; handing it to the installer needs no network.
    stopTimer("download");
    readyVersion = info.version;
    setUiState("ready-to-install");
    // Manual path presents after downloadPromise; background stays quiet (label only).
  });

  // Fires before the native updater closes the windows; electron-updater does not pass it on.
  nativeUpdater.on("before-quit-for-update", () => setUpdateInstalling(true));

  autoUpdater.on("error", (err) => {
    updaterLog.failing("update", { error: err });
    setUpdateInstalling(false);
    if (abandonedRequest) return;
    if (userSessionActive) {
      const msg =
        uiState === "downloading" ? "Couldn’t download the update" : "Couldn’t check for updates";
      void showUserErrorDialog(
        msg,
        "Check your network connection and try again. Details are in the log.",
      );
    } else if (uiState !== "ready-to-install") {
      setUiState("idle");
    }
  });
}

/**
 * Configure electron-updater once for packaged non-portable installs.
 * Applies full vs feed-only policy (mac Developer ID).
 */
async function ensureConfigured(): Promise<boolean> {
  const availability = getUpdaterAvailability();
  if (availability.kind !== "ready") {
    return false;
  }
  if (configured) {
    return true;
  }

  const policy = await getUpdateInstallPolicy();
  // A concurrent check may have got its definite answer meanwhile.
  if (configured) return true;
  if (policy.kind !== "full" && policy.kind !== "feed-only") {
    return false;
  }

  installMode = policy.kind === "full" ? "full" : "feed-only";
  applyAutoDownload();
  autoUpdater.autoInstallOnAppQuit = installMode === "full";
  if (!listenersWired) {
    listenersWired = true;
    autoUpdater.logger = {
      info: reportFromLibrary("info"),
      warn: reportFromLibrary("warn"),
      error: reportFromLibrary("error"),
    };
    applyWindowsSignaturePolicy();
    wireEventListeners();
  }
  configured = policy.kind === "full" || !policy.unconfirmed;
  updaterLog.info("configured", { part: installMode });
  return true;
}

/** (Re)start one of this module's timers. None of them keeps the app alive or outlives a quit. */
function startTimer(name: TimerName, delayMs: number, onElapsed: () => void): void {
  stopTimer(name);
  if (quitting) return;
  const timer = setTimeout(() => {
    timers.delete(name);
    onElapsed();
  }, delayMs);
  timer.unref();
  timers.set(name, timer);
}

function stopTimer(name: TimerName): void {
  clearTimeout(timers.get(name));
  timers.delete(name);
}

function stopAllTimers(): void {
  for (const name of [...timers.keys()]) stopTimer(name);
}

/** electron-updater reads this when a check returns; an abandoned check must not start a download. */
function applyAutoDownload(): void {
  autoUpdater.autoDownload = installMode === "full" && !abandonedRequest;
}

/**
 * Stop waiting for a request electron-updater cannot cancel. It hands that request to every new
 * caller until it settles, so no check starts before then and nothing it still delivers counts.
 * Closing the connections settles a stuck request at once over HTTP/2, which GitHub speaks. An
 * HTTP/1.1 peer that stays silent (some proxies) can hold it until that peer or the OS hangs up.
 */
function abandonRequest(request: Promise<unknown>): void {
  abandonedRequest = request;
  applyAutoDownload();
  void request
    .then(
      () => updaterLog.info("abandoned-request-ended"),
      (err: unknown) => updaterLog.info("abandoned-request-ended", { error: err }),
    )
    .finally(() => {
      abandonedRequest = null;
      applyAutoDownload();
    });
  autoUpdater.netSession.closeAllConnections().catch((err: unknown) => {
    updaterLog.error("connections-not-closed", { error: err });
  });
}

/** Give the running download another full period to receive its next bytes. */
function restartStallTimer(): void {
  if (activeDownload) startTimer("download", DOWNLOAD_STALL_MS, activeDownload.giveUp);
}

/** Watch a download from start to end, whether or not a dialog is following it. */
function trackDownload(result: UpdateCheckResult | null): UpdateDownload | null {
  const request = result?.downloadPromise;
  if (!request) return null;
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  request.then(resolve, reject);
  const download: UpdateDownload = {
    version: result.updateInfo.version,
    done: promise.finally(() => {
      stopTimer("download");
      activeDownload = null;
    }),
    giveUp: () => {
      updaterLog.error("download-stalled");
      abandonRequest(request);
      result.cancellationToken?.cancel();
      reject(new UpdateWaitError("The update download stalled"));
    },
  };
  download.done.then(
    () => updaterLog.working("download"),
    (err: unknown) => updaterLog.failing("download", { error: err }),
  );
  activeDownload = download;
  restartStallTimer();
  return download;
}

/** Single-flight check with a deadline, shared by background and manual paths. */
function runCheckForUpdates(): Promise<UpdateCheck> {
  if (checkInFlight) {
    return checkInFlight;
  }
  if (abandonedRequest) {
    return Promise.reject(new UpdateWaitError("Still waiting for the last update request"));
  }
  const { promise, resolve, reject } = Promise.withResolvers<UpdateCheckResult | null>();
  const request = autoUpdater.checkForUpdates();
  request.then(resolve, reject);
  startTimer("check", CHECK_TIMEOUT_MS, () => {
    abandonRequest(request);
    reject(new UpdateWaitError("The update check timed out"));
  });
  checkInFlight = promise
    .then((result) => ({ result, download: trackDownload(result) }))
    .finally(() => {
      stopTimer("check");
      checkInFlight = null;
    });
  return checkInFlight;
}

async function presentReadyToInstallDialog(version: string): Promise<void> {
  if (installMode !== "full") {
    const response = await showInfoDialog(
      `Version ${version} is available`,
      "Automatic install isn’t available for this build. Open the release page to download the update.",
      ["Open Releases", "Later"],
    );
    if (response === 0) {
      await openReleasesPage();
    }
    userSessionActive = false;
    setUiState("idle");
    readyVersion = null;
    return;
  }

  const response = await showInfoDialog(
    `Version ${version} is ready to install`,
    "Restart GogMeet to apply the update now, or choose Later to install when you quit.",
    ["Restart Now", "Later"],
  );
  userSessionActive = false;
  if (response === 0) {
    updaterLog.info("restart-chosen");
    try {
      autoUpdater.quitAndInstall(false, true);
    } catch (err: unknown) {
      updaterLog.error("install-failed", { error: err });
      setUpdateInstalling(false);
      setUiState("error");
      const r = await showInfoDialog(
        "Couldn’t install the update",
        "Try quitting GogMeet and reopening it, or download the latest release from GitHub.",
        ["Open Releases"],
        "error",
        1, // Escape / close dismisses without opening Releases
      );
      if (r === 0) await openReleasesPage();
      setUiState("ready-to-install");
    }
  } else {
    updaterLog.info("restart-postponed");
    setUiState("ready-to-install");
  }
}

/** Show a running download to the user and offer the install once it is done. */
async function followDownload(download: UpdateDownload): Promise<void> {
  setUiState("downloading");
  // Refresh the open dialog so the aurora keeps playing while we download.
  if (!isUpdateSessionDismissed()) {
    await showMessageBoxImpl({
      type: "info",
      title: "GogMeet Updates",
      message: `Downloading v${download.version}…`,
      detail: "GogMeet will notify you when the update is ready to install.",
      buttons: [],
      phase: "checking",
    });
    dialogOpen = true;
    notifyUiListener();
  }
  try {
    await download.done;
    // The event may lag behind the download; the feed version is the same one.
    readyVersion ??= download.version;
    setUiState("ready-to-install");
    // After a dismissal the tray item re-offers the install.
    if (isUpdateSessionDismissed()) {
      dialogOpen = false;
    } else {
      await presentReadyToInstallDialog(readyVersion);
    }
  } catch (err: unknown) {
    await showUserErrorDialog(
      userFailureMessage(err, "Couldn’t download the update"),
      "Check your network connection and try again. Details are in the log.",
    );
  } finally {
    // Always clear user session ownership when leaving the download branch.
    userSessionActive = false;
  }
}

/** True while a check would disturb the user, a download or an update that is already here. */
function isBackgroundCheckBlocked(): boolean {
  const blocked =
    manualGate ||
    userSessionActive ||
    dialogOpen ||
    activeDownload !== null ||
    uiState === "ready-to-install";
  if (blocked) updaterLog.info("background-check-skipped");
  return blocked;
}

/** Check without any dialog. False means the next one should not wait a whole day. */
async function runBackgroundCheck(): Promise<boolean> {
  if (isBackgroundCheckBlocked()) return false;
  try {
    if (!(await ensureConfigured()) || isBackgroundCheckBlocked()) return false;
    const { download } = await runCheckForUpdates();
    await download?.done;
    updaterLog.working("update");
    updaterLog.working("background-check");
    return configured;
  } catch (err: unknown) {
    updaterLog.failing("background-check", { error: err });
    return false;
  }
}

function checkAndReschedule(): void {
  void runBackgroundCheck().then((done) => {
    nextBackgroundCheckAt =
      Date.now() + (done ? BACKGROUND_CHECK_INTERVAL_MS : BACKGROUND_RETRY_INTERVAL_MS);
    waitForNextCheck();
  });
}

/**
 * Timers may stand still while the machine sleeps, so compare the wall clock in short steps. A
 * slot missed asleep, or several of them, then leads to one check soon after waking.
 */
function waitForNextCheck(): void {
  // A clock that was set back must not postpone the check beyond one interval.
  const now = Date.now();
  nextBackgroundCheckAt = Math.min(nextBackgroundCheckAt, now + BACKGROUND_CHECK_INTERVAL_MS);
  startTimer("background", Math.min(nextBackgroundCheckAt - now, CLOCK_CHECK_INTERVAL_MS), () => {
    if (Date.now() >= nextBackgroundCheckAt) checkAndReschedule();
    else waitForNextCheck();
  });
}

/**
 * Initialize electron-updater for packaged non-portable installs.
 * Background checks are quiet (log only) and repeat daily. Manual checks use checkForUpdatesManual().
 */
export function initAutoUpdater(): void {
  if (!app.isPackaged) {
    return;
  }

  if (isPortableInstall()) {
    updaterLog.info("updates-disabled", { reason: "portable" });
    return;
  }

  if (backgroundScheduled) {
    return;
  }
  backgroundScheduled = true;
  app.on("before-quit", () => {
    quitting = true;
    stopAllTimers();
  });

  // Quiet startup check — short delay so init is not blocked
  startTimer("background", BACKGROUND_CHECK_DELAY_MS, checkAndReschedule);
}

/**
 * User-initiated “Check for Updates…” from the tray menu.
 * Always surfaces a dialog for terminal outcomes (unsupported, up-to-date, ready, error).
 */
export async function checkForUpdatesManual(): Promise<void> {
  // Sync re-entry: dialog open or another manual already running
  if (manualGate || dialogOpen) {
    return;
  }
  manualGate = true;
  notifyUiListener();

  try {
    // Fresh session for every tray entry (unpackaged / portable / ready re-offer / check).
    // Prevents sticky sessionDismissed from a prior Escape from blocking Restart UI.
    beginUpdateDialogSession();

    const availability = getUpdaterAvailability();

    if (availability.kind === "unpackaged") {
      await showInfoDialog(
        "Updates are only available in packaged installs",
        "Run a packaged build (DMG/NSIS) to check for and install updates.",
      );
      return;
    }

    if (availability.kind === "portable") {
      const response = await showInfoDialog(
        "Portable builds can’t auto-update",
        "Download the latest installer from GitHub Releases and replace this portable copy.",
        ["Open Releases"],
        "info",
        1, // Escape / close dismisses without opening Releases
      );
      if (response === 0) {
        await openReleasesPage();
      }
      return;
    }

    // Already have a downloaded update — offer install again (full mode only).
    if (uiState === "ready-to-install" && readyVersion && installMode === "full") {
      userSessionActive = true;
      userErrorDialogShown = false;
      await presentReadyToInstallDialog(readyVersion);
      return;
    }

    if (activeDownload) {
      userSessionActive = true;
      userErrorDialogShown = false;
      await followDownload(activeDownload);
      return;
    }

    if (uiState === "checking" || uiState === "downloading") {
      return;
    }

    if (!(await ensureConfigured())) {
      await showInfoDialog("Updates are not available for this install.");
      return;
    }

    userSessionActive = true;
    userErrorDialogShown = false;
    setUiState("checking");
    await showCheckingDialog();

    // feed-only (unsigned / ad-hoc mac): compare feed, never download/install.
    if (installMode === "feed-only") {
      try {
        if (isUpdateSessionDismissed()) {
          dialogOpen = false;
          setUiState("idle");
          return;
        }
        const { result } = await runCheckForUpdates();
        if (isUpdateSessionDismissed()) {
          dialogOpen = false;
          setUiState("idle");
          return;
        }
        if (!result || !result.isUpdateAvailable) {
          await showInfoDialog(`GogMeet is up to date (v${app.getVersion()})`);
          setUiState("idle");
        } else {
          const version = result.updateInfo.version;
          const response = await showInfoDialog(
            `Version ${version} is available`,
            "Automatic install isn’t available for this build. Open the release page to download the update.",
            ["Open Releases", "Later"],
          );
          if (response === 0) {
            await openReleasesPage();
          }
          setUiState("idle");
        }
      } catch (err: unknown) {
        updaterLog.error("manual-check-failed", { error: err });
        await showUserErrorDialog(
          userFailureMessage(err, "Couldn’t check for updates"),
          "Check your network connection and try again. Details are in the log.",
        );
      } finally {
        userSessionActive = false;
      }
      return;
    }

    // full install mode
    try {
      if (isUpdateSessionDismissed()) {
        dialogOpen = false;
        setUiState("idle");
        return;
      }
      const { result, download } = await runCheckForUpdates();
      if (isUpdateSessionDismissed()) {
        dialogOpen = false;
        setUiState("idle");
        return;
      }
      if (!result) {
        await showInfoDialog("Updates are not available for this install.");
        setUiState("idle");
        return;
      }

      if (!result.isUpdateAvailable) {
        await showInfoDialog(`GogMeet is up to date (v${app.getVersion()})`);
        setUiState("idle");
        return;
      }

      if (download) {
        await followDownload(download);
        return;
      }

      // autoDownload false unexpected in full mode — fall back to Releases
      const version = result.updateInfo.version;
      const response = await showInfoDialog(
        `Version ${version} is available`,
        "Download the update from GitHub Releases.",
        ["Open Releases", "Later"],
      );
      if (response === 0) {
        await openReleasesPage();
      }
      setUiState("idle");
    } catch (err: unknown) {
      updaterLog.error("manual-check-failed", { error: err });
      await showUserErrorDialog(
        userFailureMessage(err, "Couldn’t check for updates"),
        "Check your network connection and try again. Details are in the log.",
      );
    } finally {
      userSessionActive = false;
    }
  } finally {
    manualGate = false;
    userSessionActive = false;
    // Dismiss during checking leaves dialogOpen true — clear so the tray recovers.
    if (isUpdateSessionDismissed()) {
      dialogOpen = false;
    }
    notifyUiListener();
  }
}

/** Test-only: reset module state between cases. */
export function _resetAutoUpdaterForTests(): void {
  uiState = "idle";
  configured = false;
  listenersWired = false;
  backgroundScheduled = false;
  installMode = "full";
  userSessionActive = false;
  manualGate = false;
  dialogOpen = false;
  userErrorDialogShown = false;
  readyVersion = null;
  checkInFlight = null;
  abandonedRequest = null;
  activeDownload = null;
  stopAllTimers();
  quitting = false;
  macInstallEligibleCache = null;
  uiStateListener = null;
  showMessageBoxImpl = (options) => presentUpdateDialog(options);
  openExternalImpl = (url) => shell.openExternal(url);
  macInstallEligibleProbe = null;
  setUpdateInstalling(false);
}
