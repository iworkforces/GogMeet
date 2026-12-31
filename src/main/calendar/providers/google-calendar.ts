/**
 * Google Calendar API provider (Windows MVP).
 * Maps API responses directly to MeetingEvent[] — no JSON Lines.
 */

import type {
  CalendarPermission,
  CalendarResult,
} from "../../../domain/entities/calendar-result.js";
import {
  calendarErr,
  calendarLiveOk,
  calendarOfflineOk,
} from "../../../domain/entities/calendar-result.js";
import type { MeetingEvent } from "../../../domain/entities/meeting-event.js";
import { asEventId, asIsoUtc } from "../../../domain/entities/brand.js";
import { formatAppError } from "../../../domain/entities/errors.js";
import { isObjectRecord } from "../../../domain/entities/type-guards.js";
import { cleanDescription } from "../../../domain/services/clean-description.js";
import { extractMeetingUrl } from "../../../domain/services/url-extract.js";
import { validateMeetUrl } from "../../../domain/services/url-validation.js";
import type { CalendarRefreshReason } from "../../../domain/entities/calendar-publication.js";
import type { CalendarProvider } from "../provider.js";
import {
  clearGoogleTokens,
  clearGoogleTokensIfCurrent,
  loadGoogleTokens,
  type GoogleTokenFileV1,
} from "../auth/google-token-store.js";
import {
  clearAllGoogleSyncTokens,
  loadGoogleSyncTokens,
  updateGoogleSyncToken,
} from "../auth/google-sync-tokens.js";
import {
  abortGoogleTokenRefreshLifecycle,
  ensureFreshGoogleAccessToken,
  hasCalendarScope,
  isGoogleOAuthInFlight,
  refreshGoogleAccessToken,
  runGooglePkceLogin,
  type GoogleTokenFailure,
} from "../auth/google-oauth.js";
import { isGoogleOAuthConfigured } from "../auth/google-client-id.js";
import { clearOfflineCache, loadOfflineCache, saveOfflineCache } from "../offline-cache.js";
import {
  createPollBudgetSignal,
  GOOGLE_MAX_BACKOFF_MS,
  GOOGLE_POLL_BUDGET_MS,
  googleHttpRequest,
  type GoogleHttpErrorClass,
  isGoogleRateLimit,
  parseGoogleApiErrorCode,
} from "../google-http.js";
import { calendarLog, type LogFields } from "../../utils/log.js";

const MAX_PAGES = 50;
/** Calendars fetched at the same time. */
const CALENDAR_CONCURRENCY = 4;
/** Ceiling of the first pause after throttling; it doubles up to GOOGLE_MAX_BACKOFF_MS. */
const BACKOFF_BASE_MS = 4 * 60_000;

const API_ROOT = "https://www.googleapis.com/calendar/v3";
/** Everything `listSelectedCalendarIds` reads. */
const CALENDAR_LIST_FIELDS = "nextPageToken,items(id,selected,primary)";
/** Everything `mapGoogleEvent` reads; paging and sync stop working without the two tokens. */
const EVENT_FIELDS =
  "nextPageToken,nextSyncToken,items(id,status,summary,start(date,dateTime),end(date,dateTime)," +
  "hangoutLink,location,description,attendees(self,responseStatus),conferenceData/entryPoints/uri)";

/** A calendar's meetings in one window, and the token that continues from exactly them. */
type SyncPair = {
  readonly token: string;
  readonly events: readonly MeetingEvent[];
  readonly timeMin: string;
  readonly timeMax: string;
  readonly timezone: string;
  readonly account: string;
};

const workingPairs = new Map<string, SyncPair>();
/** Replaced on disconnect and sign-in, so a poll still running cannot pass its wait on. */
let backoff = { until: 0, throttledPolls: 0 };
/** Bumped by every poll and disconnect; only the latest poll may commit or return events. */
let pollRevision = 0;
let disconnectBarrier: Promise<void> = Promise.resolve();

class AuthError extends Error {
  constructor() {
    super("Google rejected the access token (401)");
    this.name = "AuthError";
  }
}

class NetworkError extends Error {
  readonly status: number | undefined;
  constructor(message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "NetworkError";
    this.status = options.status;
  }
}

/** Thrown when a page chain is cut off by MAX_PAGES or by a malformed page. */
class IncompletePagesError extends Error {
  constructor() {
    super("events.list ended before its last page");
    this.name = "IncompletePagesError";
  }
}

/** Google asked for fewer requests: HTTP 429, or a 403 that names a quota. */
class RateLimitError extends Error {
  readonly errorClass = "rate-limit" satisfies GoogleHttpErrorClass;
  readonly retryAfterMs: number | undefined;
  constructor(retryAfterMs?: number) {
    super("Google Calendar is limiting requests");
    this.name = "RateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

function dayBoundsLocal(): { timeMin: string; timeMax: string; timezone: string } {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 2);
  return {
    timeMin: start.toISOString(),
    timeMax: end.toISOString(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

type Poll = {
  /** Aborts when the budget runs out as well as when the poll is cancelled. */
  readonly signal: AbortSignal;
  /** False once a disconnect, a newer poll or the caller has ended this one. */
  readonly isCurrent: () => boolean;
  /** Set by the first throttled reply; the poll sends nothing after it. */
  throttle: RateLimitError | undefined;
};

/** One run over the calendars with one access token. */
type Pass = {
  readonly poll: Poll;
  /** The poll's signal, plus a 401 from any calendar in this pass. */
  readonly signal: AbortSignal;
  readonly accessToken: string;
  readonly userEmail: string | undefined;
  readonly account: string;
  readonly window: ReturnType<typeof dayBoundsLocal>;
  /** What went wrong without ending the pass, for the log. */
  readonly failedDeltas: Error[];
  readonly forbidden: Error[];
};

function requireCurrent(poll: Poll): void {
  if (!poll.isCurrent()) throw new NetworkError("Google calendar poll cancelled");
}

/**
 * The only place that talks to the Calendar API. It refuses to send anything once the poll
 * has ended, run out of time or been throttled, and gives every status its meaning.
 */
async function fetchJson(url: URL, { poll, signal, accessToken }: Pass): Promise<unknown> {
  requireCurrent(poll);
  if (poll.throttle !== undefined) throw poll.throttle;
  const res = await googleHttpRequest({
    url: url.toString(),
    headers: { Authorization: `Bearer ${accessToken}` },
    signal,
  }).catch((err: unknown) => {
    throw new NetworkError(err instanceof Error ? err.message : String(err), { cause: err });
  });
  if (res.ok) {
    try {
      return JSON.parse(res.bodyText) as unknown;
    } catch (cause) {
      throw new NetworkError("Google Calendar sent invalid JSON", { cause });
    }
  }
  if (isGoogleRateLimit(res.status, parseGoogleApiErrorCode(res.bodyText))) {
    poll.throttle ??= new RateLimitError(res.retryAfterMs);
    throw poll.throttle;
  }
  if (res.status === 401) throw new AuthError();
  // Bodies and calendar ids stay out of messages, which end up in logs and the tray.
  throw new NetworkError(`Google Calendar request failed (${res.status})`, { status: res.status });
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Walk one page chain, sending the same query with every page. An incomplete chain
 * was cut off by MAX_PAGES or a malformed page, and gives no sync token.
 */
async function walkPages(
  url: URL,
  pass: Pass,
  visit: (item: unknown) => void,
): Promise<{ complete: boolean; syncToken: string | undefined }> {
  url.searchParams.set("maxResults", "250");
  for (let page = 0; page < MAX_PAGES; page++) {
    const json = await fetchJson(url, pass);
    const body: Record<string, unknown> = isObjectRecord(json) ? json : {};
    const nextPage = nonEmptyString(body["nextPageToken"]);
    const syncToken = nonEmptyString(body["nextSyncToken"]);
    // A `fields` selector may drop an empty list; a token still marks a genuine page.
    const isEmptyPage = body["items"] === undefined && (nextPage ?? syncToken) !== undefined;
    const items: unknown = isEmptyPage ? [] : body["items"];
    if (!Array.isArray(items)) break;
    for (const item of items) visit(item);
    if (nextPage === undefined) return { complete: true, syncToken };
    url.searchParams.set("pageToken", nextPage);
  }
  return { complete: false, syncToken: undefined };
}

async function listSelectedCalendarIds(
  pass: Pass,
): Promise<{ complete: boolean; calendarIds: string[] }> {
  const ids = new Set<string>();
  const url = new URL(`${API_ROOT}/users/me/calendarList`);
  url.searchParams.set("fields", CALENDAR_LIST_FIELDS);
  const { complete } = await walkPages(url, pass, (item) => {
    if (!isObjectRecord(item) || typeof item["id"] !== "string") return;
    if (item["selected"] === true || item["primary"] === true) ids.add(item["id"]);
  });
  return { complete, calendarIds: ids.size > 0 ? [...ids] : ["primary"] };
}

function parseGoogleEventDate(value: string, allDay: boolean): string | null {
  const calendarDate = allDay ? value : value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(calendarDate)) return null;
  const midnight = new Date(`${calendarDate}T00:00:00.000Z`);
  if (
    !Number.isFinite(midnight.getTime()) ||
    midnight.toISOString().slice(0, 10) !== calendarDate
  ) {
    return null;
  }
  const date = allDay ? midnight : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function mapGoogleEvent(
  raw: unknown,
  calendarId: string,
  calendarName: string,
  userEmail: string | undefined,
): MeetingEvent | null {
  if (!isObjectRecord(raw)) return null;
  if (raw["status"] === "cancelled") return null;

  const attendees = raw["attendees"];
  if (Array.isArray(attendees)) {
    for (const a of attendees) {
      if (isObjectRecord(a) && a["self"] === true && a["responseStatus"] === "declined") {
        return null;
      }
    }
  }

  const idRaw = raw["id"];
  if (typeof idRaw !== "string") return null;
  const title = typeof raw["summary"] === "string" ? raw["summary"] : "(No title)";

  const startObj = isObjectRecord(raw["start"]) ? raw["start"] : null;
  const endObj = isObjectRecord(raw["end"]) ? raw["end"] : null;
  if (!startObj || !endObj) return null;

  let isAllDay = false;
  let startIso: string | null;
  let endIso: string | null;

  if (typeof startObj["dateTime"] === "string" && typeof endObj["dateTime"] === "string") {
    startIso = parseGoogleEventDate(startObj["dateTime"], false);
    endIso = parseGoogleEventDate(endObj["dateTime"], false);
  } else if (typeof startObj["date"] === "string" && typeof endObj["date"] === "string") {
    isAllDay = true;
    startIso = parseGoogleEventDate(startObj["date"], true);
    endIso = parseGoogleEventDate(endObj["date"], true);
  } else {
    return null;
  }
  if (startIso === null || endIso === null) return null;

  const startBrand = asIsoUtc(startIso);
  const endBrand = asIsoUtc(endIso);
  const idBrand = asEventId(`${calendarId}:${idRaw}`);
  if (!startBrand.ok || !endBrand.ok || !idBrand.ok) return null;

  const hangout = typeof raw["hangoutLink"] === "string" ? raw["hangoutLink"] : undefined;
  const location = typeof raw["location"] === "string" ? raw["location"] : undefined;
  const descriptionRaw = typeof raw["description"] === "string" ? raw["description"] : undefined;
  // Extract join URLs from raw HTML descriptions before tag stripping (href-only links).
  const description = descriptionRaw !== undefined ? cleanDescription(descriptionRaw) : undefined;

  const entryPoints: string[] = [];
  const conf = raw["conferenceData"];
  if (isObjectRecord(conf) && Array.isArray(conf["entryPoints"])) {
    for (const ep of conf["entryPoints"]) {
      if (isObjectRecord(ep) && typeof ep["uri"] === "string") {
        entryPoints.push(ep["uri"]);
      }
    }
  }

  const extracted = extractMeetingUrl(
    hangout,
    ...entryPoints,
    location,
    descriptionRaw,
    description,
  );
  let meetUrl: MeetingEvent["meetUrl"];
  if (extracted !== undefined) {
    const branded = validateMeetUrl(extracted);
    if (branded.ok) meetUrl = branded.value;
  }

  return {
    id: idBrand.value,
    title,
    startDate: startBrand.value,
    endDate: endBrand.value,
    calendarName,
    isAllDay,
    ...(meetUrl !== undefined ? { meetUrl } : {}),
    ...(userEmail !== undefined ? { userEmail } : {}),
    ...(description !== undefined && description.length > 0 ? { description } : {}),
  };
}

/** Seeds and deltas must send the same query, apart from the parameters given here. */
function eventsUrl(calendarId: string, params: Record<string, string>): URL {
  const url = new URL(`${API_ROOT}/calendars/${encodeURIComponent(calendarId)}/events`);
  url.searchParams.set("singleEvents", "true");
  url.searchParams.set("fields", EVENT_FIELDS);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url;
}

type SyncedEvents = {
  readonly events: MeetingEvent[];
  /** Absent when Google gave none; the next poll then has to seed again. */
  readonly syncToken: string | undefined;
};

/** Fetch the polled days from scratch. `orderBy` would cost the sync token. */
async function fetchWindow(calendarId: string, pass: Pass): Promise<SyncedEvents> {
  const { timeMin, timeMax } = pass.window;
  const events: MeetingEvent[] = [];
  const { complete, syncToken } = await walkPages(
    eventsUrl(calendarId, { timeMin, timeMax }),
    pass,
    (item) => {
      const event = mapGoogleEvent(item, calendarId, calendarId, pass.userEmail);
      if (event) events.push(event);
    },
  );
  if (!complete) throw new IncompletePagesError();
  return { events: filterEventsInWindow(events, timeMin, timeMax), syncToken };
}

/** Apply the changes since `pair`. They cover the whole calendar, so filter them as well. */
async function fetchDelta(calendarId: string, pair: SyncPair, pass: Pass): Promise<SyncedEvents> {
  const events = new Map<string, MeetingEvent>(pair.events.map((event) => [event.id, event]));
  const { complete, syncToken } = await walkPages(
    eventsUrl(calendarId, { syncToken: pair.token }),
    pass,
    (item) => {
      if (!isObjectRecord(item) || typeof item["id"] !== "string") return;
      const event = mapGoogleEvent(item, calendarId, calendarId, pass.userEmail);
      if (event) events.set(event.id, event);
      else events.delete(`${calendarId}:${item["id"]}`);
    },
  );
  if (!complete) throw new IncompletePagesError();
  const { timeMin, timeMax } = pass.window;
  return { events: filterEventsInWindow([...events.values()], timeMin, timeMax), syncToken };
}

function filterEventsInWindow(
  events: MeetingEvent[],
  timeMin: string,
  timeMax: string,
): MeetingEvent[] {
  const minMs = new Date(timeMin).getTime();
  const maxMs = new Date(timeMax).getTime();
  return events.filter((e) => {
    if (e.isAllDay) {
      const startDay = new Date(e.startDate);
      const endDay = new Date(e.endDate);
      const localStart = new Date(
        startDay.getUTCFullYear(),
        startDay.getUTCMonth(),
        startDay.getUTCDate(),
      ).getTime();
      const localEnd = new Date(
        endDay.getUTCFullYear(),
        endDay.getUTCMonth(),
        endDay.getUTCDate(),
      ).getTime();
      return localEnd > minMs && localStart < maxMs;
    }
    const start = new Date(e.startDate).getTime();
    const end = new Date(e.endDate).getTime();
    return Number.isFinite(start) && Number.isFinite(end) && end > minMs && start < maxMs;
  });
}

/**
 * Replace a calendar's token and index together, or drop both. When the token cannot be stored
 * neither changes: the events are still good to show, and the next poll repeats this request.
 */
async function commitPair(
  calendarId: string,
  next: SyncedEvents | null,
  { poll, window, account }: Pass,
): Promise<void> {
  const token = next?.syncToken ?? null;
  // A failed write has been logged by the store.
  const saved = await updateGoogleSyncToken(calendarId, token, poll.isCurrent).catch(() => false);
  requireCurrent(poll);
  if (!saved) return;
  if (next === null || token === null) workingPairs.delete(calendarId);
  else workingPairs.set(calendarId, { token, events: next.events, ...window, account });
}

/** The calendar's pair, if it still belongs to this window, account and stored token. */
function usablePair(
  calendarId: string,
  storedToken: string | undefined,
  { window, account }: Pass,
): SyncPair | undefined {
  const pair = workingPairs.get(calendarId);
  return pair !== undefined &&
    pair.token === storedToken &&
    pair.timeMin === window.timeMin &&
    pair.timeMax === window.timeMax &&
    pair.timezone === window.timezone &&
    pair.account === account
    ? pair
    : undefined;
}

async function fetchCalendar(
  calendarId: string,
  storedToken: string | undefined,
  pass: Pass,
): Promise<MeetingEvent[]> {
  let pair = usablePair(calendarId, storedToken, pass);
  if (pair !== undefined) {
    try {
      const delta = await fetchDelta(calendarId, pair, pass);
      await commitPair(calendarId, delta, pass);
      return delta.events;
    } catch (err) {
      if (!(err instanceof NetworkError) || pass.signal.aborted) throw err;
      if (err.status === 410) {
        await commitPair(calendarId, null, pass);
        pair = undefined;
      }
      // The two days below replace it.
      pass.failedDeltas.push(err);
    }
  }
  try {
    const fetched = await fetchWindow(calendarId, pass);
    // After a failed delta this is for display only: the next poll resumes from the kept pair.
    if (pair === undefined) await commitPair(calendarId, fetched, pass);
    return fetched.events;
  } catch (err) {
    if (!(err instanceof NetworkError) || (err.status !== 403 && err.status !== 404)) throw err;
    pass.forbidden.push(err);
    await commitPair(calendarId, null, pass);
    return [];
  }
}

/** Drop the state of calendars the user no longer shows. Needs a complete calendar list. */
async function forgetOtherCalendars(
  calendarIds: readonly string[],
  storedTokens: Record<string, string>,
  pass: Pass,
): Promise<void> {
  const known = new Set([...workingPairs.keys(), ...Object.keys(storedTokens)]);
  for (const id of calendarIds) known.delete(id);
  for (const id of known) await commitPair(id, null, pass);
}

/**
 * One line for all calendars, whose ids are addresses. They fail in any order, so the same one
 * is picked every time.
 */
function reportCalendars(
  task: "calendar-read" | "calendar-access" | "incremental-sync",
  failures: readonly Error[],
): void {
  const [error] = failures.toSorted((a, b) => a.message.localeCompare(b.message));
  if (error === undefined) calendarLog.working(task);
  else calendarLog.failing(task, { count: failures.length, error });
}

async function fetchAllEvents(
  tokens: GoogleTokenFileV1,
  poll: Poll,
): Promise<{ events: MeetingEvent[]; completeness: "complete" | "partial" }> {
  const unauthorized = new AbortController();
  const pass: Pass = {
    poll,
    signal: AbortSignal.any([poll.signal, unauthorized.signal]),
    accessToken: tokens.accessToken,
    userEmail: tokens.email,
    account: tokens.email ?? tokens.refreshToken ?? tokens.accessToken,
    window: dayBoundsLocal(),
    failedDeltas: [],
    forbidden: [],
  };
  const list = await listSelectedCalendarIds(pass);
  requireCurrent(poll);
  const storedTokens = await loadGoogleSyncTokens();
  requireCurrent(poll);
  if (list.complete) await forgetOtherCalendars(list.calendarIds, storedTokens, pass);

  // Results keep the order of the calendar list, whichever calendar answers first.
  const batches: (MeetingEvent[] | undefined)[] = list.calendarIds.map(() => undefined);
  const failures: Error[] = [];
  const queue = list.calendarIds.entries();
  const work = async (): Promise<void> => {
    for (const [index, calendarId] of queue) {
      try {
        batches[index] = await fetchCalendar(calendarId, storedTokens[calendarId], pass);
      } catch (err) {
        failures.push(err instanceof Error ? err : new Error(String(err)));
        if (err instanceof AuthError) unauthorized.abort();
      }
    }
  };
  await Promise.all(Array.from({ length: CALENDAR_CONCURRENCY }, work));
  requireCurrent(poll);

  const authError = failures.find((failure) => failure instanceof AuthError);
  if (authError !== undefined) throw authError;
  const finished = batches.filter((batch) => batch !== undefined);
  if (finished.length === 0) {
    throw failures.at(-1) ?? new NetworkError("No Google calendar was read");
  }
  reportCalendars("calendar-read", failures);
  reportCalendars("calendar-access", pass.forbidden);
  reportCalendars("incremental-sync", pass.failedDeltas);
  return {
    events: finished
      .flat()
      .sort((a, b) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime()),
    // Only a whole list with every calendar on it read to the end is complete.
    completeness:
      list.complete && finished.length === list.calendarIds.length ? "complete" : "partial",
  };
}

/**
 * The cached list with its real age, or a network error when there is none.
 * @param failure what the log says about `reason`
 */
async function offlineResult(
  reason: string,
  failure: LogFields<Extract<GoogleTokenFailure, { kind: "transient" }>["reason"]>,
  poll: Poll,
): Promise<CalendarResult> {
  const message = poll.signal.aborted ? "Google Calendar timed out" : reason;
  const cache = await loadOfflineCache();
  requireCurrent(poll);
  calendarLog.failing("events", poll.signal.aborted ? { reason: "timeout" } : failure);
  if (cache !== null) {
    return calendarOfflineOk(cache.events, cache.observedAt, cache.cachedAt);
  }
  return calendarErr(formatAppError({ kind: "calendar-network", message }), "runtime");
}

/** The tray shows the first 80 characters of an error, so keep these short. */
async function withoutToken(failure: GoogleTokenFailure, poll: Poll): Promise<CalendarResult> {
  if (failure.kind !== "transient") calendarLog.failing("events", { reason: failure.kind });
  const denied = (
    kind: "calendar-permission-denied" | "calendar-auth",
    message: string,
  ): CalendarResult => calendarErr(formatAppError({ kind, message }), "permission-denied");
  switch (failure.kind) {
    case "no-tokens":
      return denied(
        "calendar-permission-denied",
        "Connect Google Calendar from the tray or Settings.",
      );
    case "missing-scope":
      return denied("calendar-permission-denied", "Reconnect and tick the calendar permission.");
    case "invalidated":
      return denied("calendar-auth", "Google session expired. Please reconnect.");
    case "unusable":
      return denied("calendar-auth", "Saved sign-in can't be used. Please reconnect.");
    case "transient":
      if (failure.reason === "rate-limit") poll.throttle ??= new RateLimitError();
      return offlineResult(
        `Google sign-in could not be renewed (${failure.reason})`,
        { reason: failure.reason },
        poll,
      );
  }
}

/** Fetch and publish with one access token; null when Google rejects that token. */
async function pollCalendars(
  tokens: GoogleTokenFileV1,
  poll: Poll,
): Promise<CalendarResult | null> {
  try {
    const { events, completeness } = await fetchAllEvents(tokens, poll);
    const observedAt = Date.now();
    // Only complete live snapshots may overwrite the encrypted cache.
    if (completeness === "complete") await saveOfflineCache(events, observedAt, poll.isCurrent);
    requireCurrent(poll);
    return calendarLiveOk(events, completeness, observedAt);
  } catch (err) {
    requireCurrent(poll);
    if (err instanceof AuthError) return null;
    return offlineResult(err instanceof Error ? err.message : String(err), { error: err }, poll);
  }
}

async function runPoll(poll: Poll): Promise<CalendarResult> {
  const tokens = await ensureFreshGoogleAccessToken("if-needed", poll.signal);
  requireCurrent(poll);
  if ("kind" in tokens) return withoutToken(tokens, poll);
  const result = await pollCalendars(tokens, poll);
  if (result !== null) return result;

  // API 401: force one real refresh, then one retry.
  const forced = await refreshGoogleAccessToken("force", poll.signal);
  requireCurrent(poll);
  if (forced.kind !== "ok") return withoutToken(forced, poll);
  const retried = await pollCalendars(forced.tokens, poll);
  if (retried !== null) return retried;
  // Google refused exactly these tokens; a sign-in finished meanwhile stays for the next poll.
  // The store logs a file that it cannot delete.
  await clearGoogleTokensIfCurrent(forced.tokens, poll.isCurrent).catch(() => false);
  requireCurrent(poll);
  return withoutToken({ kind: "invalidated" }, poll);
}

/** Try every stored file of the account; the error for a leftover is short enough for the tray. */
async function deleteAccountFiles(): Promise<void> {
  const [signIn, ...others] = await Promise.allSettled([
    clearGoogleTokens(),
    clearAllGoogleSyncTokens(),
    clearOfflineCache(),
  ]);
  if ([signIn, ...others].every((result) => result.status === "fulfilled")) return;
  throw new Error(
    signIn.status === "rejected"
      ? "Disconnected only until restart: the saved sign-in could not be deleted."
      : "Disconnected, but some saved calendar data could not be deleted.",
  );
}

/**
 * Create the Google Calendar provider used on Windows (and non-Darwin auto).
 * @param random spreads the pauses after throttling; tests pass a fixed value
 */
export function createGoogleCalendarProvider(random: () => number = Math.random): CalendarProvider {
  return {
    id: "google-calendar",

    async getEvents(
      upstreamSignal: AbortSignal,
      reason?: CalendarRefreshReason,
    ): Promise<CalendarResult> {
      // 60 s overall poll budget for list + pages + await of refresh/retry.
      // Composed with upstream coordinator signal; does not cancel shared OAuth.
      const budget = createPollBudgetSignal(GOOGLE_POLL_BUDGET_MS, upstreamSignal);
      const revision = ++pollRevision;
      const wait = backoff;
      const poll: Poll = {
        signal: budget.signal,
        isCurrent: () => revision === pollRevision && !upstreamSignal.aborted,
        throttle: undefined,
      };
      try {
        await disconnectBarrier;
        requireCurrent(poll);
        if (reason !== "user" && Date.now() < wait.until) {
          return await offlineResult(
            "Waiting because Google limited requests",
            { reason: "rate-limit" },
            poll,
          );
        }
        const result = await runPoll(poll);
        if (poll.throttle !== undefined) {
          const ceiling = Math.min(
            BACKOFF_BASE_MS * 2 ** wait.throttledPolls,
            GOOGLE_MAX_BACKOFF_MS,
          );
          wait.throttledPolls++;
          // Half fixed, half random: copies that share a quota should not come back together.
          const pause = Math.max(ceiling * (0.5 + random() / 2), poll.throttle.retryAfterMs ?? 0);
          wait.until = Math.max(wait.until, Date.now() + pause);
        } else if (result.kind === "ok" && result.source === "live") {
          calendarLog.working("events");
          wait.until = 0;
          wait.throttledPolls = 0;
        }
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (poll.isCurrent()) calendarLog.failing("events", { error: err });
        return calendarErr(formatAppError({ kind: "calendar-runtime", message }), "runtime");
      } finally {
        budget.cleanup();
      }
    },

    async getPermissionStatus(): Promise<CalendarPermission> {
      if (isGoogleOAuthInFlight()) return "not-determined";
      if (!isGoogleOAuthConfigured()) return "denied";
      const tokens = await loadGoogleTokens();
      if (tokens === null) return "not-determined";
      return hasCalendarScope(tokens) ? "granted" : "denied";
    },

    async requestPermission(): Promise<CalendarPermission> {
      if (!isGoogleOAuthConfigured()) {
        calendarLog.error("sign-in-failed", { reason: "client-id-missing" });
        return "denied";
      }
      const result = await runGooglePkceLogin();
      if (result === "granted") backoff = { until: 0, throttledPolls: 0 };
      return result;
    },

    async disconnect(): Promise<void> {
      pollRevision++;
      workingPairs.clear();
      backoff = { until: 0, throttledPolls: 0 };
      abortGoogleTokenRefreshLifecycle();
      const cleanup = disconnectBarrier.then(deleteAccountFiles);
      // Polls wait until the cleanup is over, whether or not it worked.
      disconnectBarrier = cleanup.catch(() => undefined);
      await cleanup;
    },

    async getAccountLabel(): Promise<string | null> {
      return (await loadGoogleTokens())?.email ?? null;
    },

    isOAuthConfigured(): boolean {
      return isGoogleOAuthConfigured();
    },

    isOAuthInFlight(): boolean {
      return isGoogleOAuthInFlight();
    },

    async warmup(): Promise<void> {
      // Soft-refresh tokens if present; ignore failures
      await ensureFreshGoogleAccessToken().catch(() => null);
    },
  };
}
