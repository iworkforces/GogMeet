/**
 * Read-only Google Calendar shadow client for measurement.
 * Never logs credentials. Never writes cache or token stores.
 */
import { performance } from "node:perf_hooks";

const CALENDAR_API = "https://www.googleapis.com/calendar/v3";

/** The app's own ceilings: `providers/google-calendar.ts` and `google-http.ts`. */
export const MAX_PAGES = 50;
const REQUEST_TIMEOUT_MS = 15_000;
const BODY_LIMIT_BYTES = 8 * 1024 * 1024;

/** The app's selectors and user agent. A test compares them with the sources of the app. */
export const CALENDAR_LIST_FIELDS = "nextPageToken,items(id,selected,primary)";
export const EVENT_FIELDS =
  "nextPageToken,nextSyncToken,items(id,status,summary,start(date,dateTime),end(date,dateTime)," +
  "hangoutLink,location,description,attendees(self,responseStatus),conferenceData/entryPoints/uri)";
/** Google compresses a response only when the user agent contains "gzip". */
const USER_AGENT = "GogMeet (gzip)";

/** Google reports these quota errors with status 403 as well as 429. */
const RATE_LIMIT_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "dailyLimitExceeded",
]);

/**
 * One poll with the requests of the app's first sync: the calendar list, then two local days of
 * every selected calendar. `decodedBytes` counts the bodies after decompression.
 * @param {string} accessToken - never log
 * @param {{ apiBase?: string, requestTimeoutMs?: number, fields?: { calendarList: string, events: string } }} [opts]
 *   Without `fields` Google sends whole resources.
 * @returns {Promise<{ calendarIds: string[], calendarCount: number, pageCount: number, eventIds: string[], rawEventCount: number, errorClass: string | null, decodedBytes: number, durationMs: number }>}
 */
export async function shadowListSelectedCalendarsAndEvents(accessToken, opts = {}) {
  const { apiBase = CALENDAR_API, requestTimeoutMs = REQUEST_TIMEOUT_MS, fields } = opts;
  const started = performance.now();
  let decodedBytes = 0;
  let pageCount = 0;

  /** Every item of a list, or an error if Google has more pages than the app would read. */
  async function listAll(path, selector, params) {
    const items = [];
    let pageToken;
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(`${apiBase}${path}`);
      for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
      url.searchParams.set("maxResults", "250");
      if (selector) url.searchParams.set("fields", selector);
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const { json, bytes } = await boundedJsonGet(url, accessToken, requestTimeoutMs);
      decodedBytes += bytes;
      pageCount += 1;
      pageToken = json["nextPageToken"];
      // Like the app: a selector may drop an empty list, but then a token marks a genuine page.
      if (Array.isArray(json["items"])) items.push(...json["items"]);
      else if (!pageToken && !json["nextSyncToken"]) throw shadowError("protocol");
      if (typeof pageToken !== "string" || pageToken.length === 0) return items;
    }
    throw shadowError("truncated");
  }

  try {
    const calendarIds = new Set();
    for (const item of await listAll("/users/me/calendarList", fields?.calendarList, {})) {
      if (typeof item?.["id"] !== "string") continue;
      if (item["selected"] === true || item["primary"] === true) calendarIds.add(item["id"]);
    }
    if (calendarIds.size === 0) calendarIds.add("primary");

    const timeMin = new Date();
    timeMin.setHours(0, 0, 0, 0);
    const timeMax = new Date(timeMin);
    timeMax.setDate(timeMax.getDate() + 2);

    let eventCount = 0;
    for (const calendarId of calendarIds) {
      const path = `/calendars/${encodeURIComponent(calendarId)}/events`;
      const events = await listAll(path, fields?.events, {
        singleEvents: "true",
        timeMin: timeMin.toISOString(),
        timeMax: timeMax.toISOString(),
      });
      eventCount += events.filter(
        (item) => typeof item?.["id"] === "string" && item["status"] !== "cancelled",
      ).length;
    }

    return {
      // Placeholders: only counts leave this function, never an id.
      calendarIds: Array.from(calendarIds, () => "cal"),
      calendarCount: calendarIds.size,
      pageCount,
      eventIds: Array.from({ length: eventCount }, (_, i) => `evt-${i}`),
      rawEventCount: eventCount,
      errorClass: null,
      decodedBytes,
      durationMs: performance.now() - started,
    };
  } catch (err) {
    return {
      calendarIds: [],
      calendarCount: 0,
      pageCount,
      eventIds: [],
      rawEventCount: 0,
      errorClass: classifyShadowError(err),
      decodedBytes,
      durationMs: performance.now() - started,
    };
  }
}

/**
 * Equality for paired shadows — uses counts only (no raw calendar/event ids).
 * Null means two complete, equal answers; two equal failures compare nothing.
 */
export function compareShadowSnapshots(a, b) {
  if (a.errorClass !== b.errorClass) return "error-mismatch";
  if (a.errorClass !== null) return "both-failed";
  if (a.calendarCount !== b.calendarCount) return "calendar-mismatch";
  if (a.pageCount !== b.pageCount) return "page-count-mismatch";
  if (a.rawEventCount !== b.rawEventCount) return "event-mismatch";
  return null;
}

function shadowError(errorClass) {
  return Object.assign(new Error(errorClass), { errorClass });
}

async function boundedJsonGet(url, accessToken, timeoutMs) {
  // One deadline for the headers and the body.
  const res = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}`, "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const chunks = [];
  let bytes = 0;
  for await (const chunk of res.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > BODY_LIMIT_BYTES) throw shadowError("payload-too-large");
    chunks.push(chunk);
  }
  let json = null;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    // Reported below: as the status of an error answer, or as a protocol error.
  }
  if (!res.ok) throw shadowError(classifyHttpError(res.status, json));
  if (json === null || typeof json !== "object") throw shadowError("protocol");
  return { json, bytes };
}

function classifyHttpError(status, json) {
  const errors = json?.["error"]?.["errors"];
  const throttled =
    Array.isArray(errors) && errors.some((entry) => RATE_LIMIT_REASONS.has(entry?.["reason"]));
  if (status === 429 || (status === 403 && throttled)) return "rate-limit";
  if (status === 401 || status === 403) return "auth";
  return status >= 500 ? "server" : "protocol";
}

function classifyShadowError(err) {
  if (typeof err?.errorClass === "string") return err.errorClass;
  return err?.name === "TimeoutError" ? "timeout" : "network";
}
