import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  isCalendarAutomationEligible,
  type CalendarResult,
} from "../../src/domain/entities/calendar-result.js";
import { GOOGLE_MAX_BACKOFF_MS } from "../../src/main/calendar/google-http.js";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { captureLog } from "../helpers/main-log.js";
import { createMockEvent, asTestMeetUrl, asTestIsoUtc } from "../helpers/test-utils.js";
import { fsError, type FsHook } from "./fs-hook.js";
import { deferred, meeting, untilAborted } from "./google-sync-fixtures.js";

const {
  ensureFreshGoogleAccessToken,
  refreshGoogleAccessToken,
  abortGoogleTokenRefreshLifecycle,
  isGoogleOAuthInFlight,
  runGooglePkceLogin,
  loadGoogleTokens,
  loadGoogleTokensResult,
  saveGoogleTokens,
  saveGoogleTokensIfCurrent,
  clearGoogleTokens,
  clearGoogleTokensIfCurrent,
  isGoogleOAuthConfigured,
  loadOfflineCache,
  saveOfflineCache,
  clearOfflineCache,
  loadGoogleSyncTokens,
  updateGoogleSyncToken,
  clearGoogleSyncToken,
  clearAllGoogleSyncTokens,
} = vi.hoisted(() => ({
  ensureFreshGoogleAccessToken: vi.fn(),
  refreshGoogleAccessToken: vi.fn(),
  abortGoogleTokenRefreshLifecycle: vi.fn(),
  isGoogleOAuthInFlight: vi.fn(),
  runGooglePkceLogin: vi.fn(),
  loadGoogleTokens: vi.fn(),
  loadGoogleTokensResult: vi.fn(),
  saveGoogleTokens: vi.fn(),
  saveGoogleTokensIfCurrent: vi.fn(),
  clearGoogleTokens: vi.fn(),
  clearGoogleTokensIfCurrent: vi.fn(),
  isGoogleOAuthConfigured: vi.fn(),
  loadOfflineCache: vi.fn(),
  saveOfflineCache: vi.fn(),
  clearOfflineCache: vi.fn(),
  loadGoogleSyncTokens: vi.fn(),
  updateGoogleSyncToken: vi.fn(),
  clearGoogleSyncToken: vi.fn(),
  clearAllGoogleSyncTokens: vi.fn(),
}));

vi.mock("../../src/main/calendar/auth/google-oauth.js", () => ({
  ensureFreshGoogleAccessToken,
  refreshGoogleAccessToken,
  abortGoogleTokenRefreshLifecycle,
  isGoogleOAuthInFlight,
  runGooglePkceLogin,
  hasCalendarScope: ({ scope }: { scope?: string }) =>
    scope === undefined || scope.includes("calendar.readonly"),
}));
vi.mock("../../src/main/calendar/auth/google-token-store.js", () => ({
  loadGoogleTokens,
  loadGoogleTokensResult,
  saveGoogleTokens,
  saveGoogleTokensIfCurrent,
  clearGoogleTokens,
  clearGoogleTokensIfCurrent,
}));
vi.mock("../../src/main/calendar/auth/google-client-id.js", () => ({
  isGoogleOAuthConfigured,
  getGoogleOAuthClientId: () => "test-client",
}));
vi.mock("../../src/main/calendar/offline-cache.js", () => ({
  loadOfflineCache,
  saveOfflineCache,
  clearOfflineCache,
}));
vi.mock("../../src/main/calendar/auth/google-sync-tokens.js", () => ({
  loadGoogleSyncTokens,
  updateGoogleSyncToken,
  clearGoogleSyncToken,
  clearAllGoogleSyncTokens,
}));

/** The disk under the account files, for the suites that run on the real stores. */
const disk = vi.hoisted(() => ({
  userData: "",
  hook: { at: undefined } as FsHook,
  /** Names of files another program holds open, so they cannot be deleted. */
  held: new Set<string>(),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const { hookFs } = await import("./fs-hook.js");
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...hookFs(actual, disk.hook),
    unlink: async (path: string): Promise<void> => {
      if (!disk.held.has(basename(path))) return actual.unlink(path);
      const message = `EBUSY: resource busy or locked, unlink '${path}'`;
      throw Object.assign(new Error(message), { code: "EBUSY" });
    },
  };
});
vi.mock("electron", () => ({
  app: { isPackaged: true, getPath: () => disk.userData },
  net: { fetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init) },
  shell: { openExternal: vi.fn() },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text: string) =>
      Buffer.from(`enc:${Buffer.from(text).toString("base64")}`),
    decryptStringAsync: async (data: Buffer) => ({
      shouldReEncrypt: false,
      result: Buffer.from(data.toString().slice(4), "base64").toString(),
    }),
  },
}));

import { createGoogleCalendarProvider } from "../../src/main/calendar/providers/google-calendar.js";

const tokens = {
  authSchemaVersion: 1 as const,
  clientId: "test-client",
  accessToken: "access",
  refreshToken: "refresh",
  expiryMs: Date.now() + 3_600_000,
  email: "user@example.com",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Local noon, so the polled days are 27 and 28 July in every timezone.
const NOON = new Date(2026, 6, 27, 12).toISOString();
const CACHED_AT = new Date(2026, 6, 27, 11, 30).getTime();

function offlineCache(): object {
  return {
    version: 1 as const,
    observedAt: CACHED_AT - 1_000,
    cachedAt: CACHED_AT,
    events: [createMockEvent({ title: "Cached" })],
  };
}

/** Error body in the shape of the Calendar API error guide. */
function googleError(status: number, reason: string, headers: Record<string, string> = {}): Response {
  return new Response(
    JSON.stringify({
      error: {
        errors: [{ domain: "usageLimits", reason, message: "Secret plans calendar" }],
        code: status,
        message: "Secret plans calendar",
      },
    }),
    { status, headers },
  );
}

function titles(result: CalendarResult): string[] {
  return result.kind === "ok" ? result.events.map((event) => event.title) : [];
}

/** In-memory token file that honours the commit guard like the real store. */
function trackStoredTokens(): Record<string, string> {
  const stored: Record<string, string> = {};
  loadGoogleSyncTokens.mockImplementation(async () => ({ ...stored }));
  updateGoogleSyncToken.mockImplementation(
    async (id: string, token: string | null, isCurrent?: () => boolean) => {
      if (isCurrent?.() === false) return false;
      if (token === null) delete stored[id];
      else stored[id] = token;
      return true;
    },
  );
  return stored;
}

type Reply = (params: URLSearchParams, init?: RequestInit) => Response | Promise<Response>;

/** Serve a complete calendar list and one reply function per calendar. */
function serveCalendars(mock: ReturnType<typeof vi.fn>, calendars: Record<string, Reply>): void {
  mock.mockImplementation(async (url: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/calendarList")) {
      return jsonResponse({ items: Object.keys(calendars).map((id) => ({ id, selected: true })) });
    }
    return calendars[calendarOf(url)]!(searchParams, init);
  });
}

function calendarOf(url: string): string {
  return decodeURIComponent(new URL(url).pathname.split("/").at(-2) ?? "");
}

function eventRequests(mock: ReturnType<typeof vi.fn>, calendarId?: string): URL[] {
  return mock.mock.calls
    .map((call: unknown[]) => String(call[0]))
    .filter((url) => url.includes("/events"))
    .filter((url) => calendarId === undefined || calendarOf(url) === calendarId)
    .map((url) => new URL(url));
}

/** Trim a response the way Google applies a `fields` selector. */
function applyFields(value: unknown, fields: string): unknown {
  if (Array.isArray(value)) return value.map((entry) => applyFields(entry, fields));
  if (value === null || typeof value !== "object") return value;
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const parts = /(\w+)(?:\(((?:[^()]|\([^()]*\))*)\)|\/([\w/]+))?(?:,|$)/g;
  for (const [, name = "", group, path] of fields.matchAll(parts)) {
    const nested = group ?? path;
    if (name in source) {
      out[name] = nested === undefined ? source[name] : applyFields(source[name], nested);
    }
  }
  return out;
}
describe("createGoogleCalendarProvider", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    // The index, token pairs and back-off outlive a provider instance.
    await createGoogleCalendarProvider().disconnect?.();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOON));
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    ensureFreshGoogleAccessToken.mockReset();
    refreshGoogleAccessToken.mockReset();
    isGoogleOAuthInFlight.mockReset().mockReturnValue(false);
    runGooglePkceLogin.mockReset();
    loadGoogleTokens.mockReset();
    clearGoogleTokens.mockReset().mockResolvedValue(undefined);
    clearGoogleTokensIfCurrent.mockReset().mockResolvedValue(true);
    isGoogleOAuthConfigured.mockReset().mockReturnValue(true);
    loadOfflineCache.mockReset().mockResolvedValue(null);
    saveOfflineCache.mockReset().mockResolvedValue(undefined);
    clearOfflineCache.mockReset().mockResolvedValue(undefined);
    loadGoogleSyncTokens.mockReset().mockResolvedValue({});
    updateGoogleSyncToken.mockReset().mockResolvedValue(true);
    abortGoogleTokenRefreshLifecycle.mockReset();
    clearGoogleSyncToken.mockReset().mockResolvedValue(undefined);
    clearAllGoogleSyncTokens.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("returns permission-denied when no tokens", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue({ kind: "no-tokens" });
    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("err");
    if (result.kind === "err") expect(result.code).toBe("permission-denied");
  });

  it("fetches calendars and events then caches", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({
          items: [
            { id: "primary", primary: true, summary: "Primary" },
            { id: "work", selected: true },
          ],
        });
      }
      if (url.includes("/events")) {
        return jsonResponse({
          items: [
            {
              id: "e1",
              summary: "Standup",
              status: "confirmed",
              hangoutLink: "https://meet.google.com/aaa-bbbb-ccc",
              start: { dateTime: "2026-07-27T15:00:00.000Z" },
              end: { dateTime: "2026-07-27T15:30:00.000Z" },
            },
            {
              id: "e2",
              status: "cancelled",
              start: { dateTime: "2026-07-27T16:00:00.000Z" },
              end: { dateTime: "2026-07-27T16:30:00.000Z" },
            },
            {
              id: "e3",
              summary: "All day",
              start: { date: "2026-07-28" },
              end: { date: "2026-07-29" },
            },
            {
              id: "e4",
              summary: "Declined",
              attendees: [{ self: true, responseStatus: "declined" }],
              start: { dateTime: "2026-07-27T17:00:00.000Z" },
              end: { dateTime: "2026-07-27T18:00:00.000Z" },
            },
            {
              id: "e5",
              summary: "Zoom from conf",
              conferenceData: {
                entryPoints: [{ uri: "https://zoom.us/j/12345678901" }],
              },
              start: { dateTime: "2026-07-27T19:00:00.000Z" },
              end: { dateTime: "2026-07-27T20:00:00.000Z" },
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    });

    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    // cancelled + declined filtered; all-day + meet + zoom kept
    expect(result.events.length).toBeGreaterThanOrEqual(3);
    expect(result.events.some((e) => e.title === "Standup")).toBe(true);
    expect(result.events.some((e) => e.isAllDay)).toBe(true);
    expect(result.events.some((e) => e.meetUrl?.includes("zoom.us"))).toBe(true);
    expect(saveOfflineCache).toHaveBeenCalled();
  });

  it.each([
    {
      name: "invalid timed start",
      start: { dateTime: "not-a-date" },
      end: { dateTime: "2026-03-02T16:30:00.000Z" },
    },
    {
      name: "invalid timed end",
      start: { dateTime: "2026-03-02T16:00:00.000Z" },
      end: { dateTime: "not-a-date" },
    },
    {
      name: "rolled-over timed start",
      start: { dateTime: "2026-02-30T15:00:00.000Z" },
      end: { dateTime: "2026-03-02T15:30:00.000Z" },
    },
    { name: "invalid all-day start", start: { date: "not-a-date" }, end: { date: "2026-03-03" } },
    { name: "invalid all-day end", start: { date: "2026-03-02" }, end: { date: "not-a-date" } },
    {
      name: "rolled-over all-day start",
      start: { date: "2026-02-30" },
      end: { date: "2026-03-03" },
    },
    { name: "rolled-over all-day end", start: { date: "2026-03-02" }, end: { date: "2026-02-31" } },
  ])("keeps the valid sibling and full cursor after a $name", async ({ start, end }) => {
    vi.setSystemTime(new Date("2026-03-02T12:00:00.000Z"));
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("calendarList")
        ? jsonResponse({ items: [{ id: "primary", primary: true }] })
        : jsonResponse({
            items: [
              { id: "broken", summary: "Broken", start, end },
              {
                id: "valid",
                summary: "Valid",
                start: { dateTime: "2026-03-02T15:00:00.000Z" },
                end: { dateTime: "2026-03-02T15:30:00.000Z" },
              },
            ],
            nextSyncToken: "full-after-broken",
          }),
    );

    const result = await createGoogleCalendarProvider().getEvents(new AbortController().signal);

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok" || result.source !== "live") return;
    expect(result.completeness).toBe("complete");
    expect(result.events.map((event) => event.id)).toEqual(["primary:valid"]);
    expect(updateGoogleSyncToken).toHaveBeenCalledWith(
      "primary",
      "full-after-broken",
      expect.any(Function),
    );
  });

  it("projects date-only meetings by their local calendar dates across DST", async () => {
    const previousTimezone = process.env.TZ;
    process.env.TZ = "America/New_York";
    vi.setSystemTime(new Date("2026-03-08T12:00:00.000Z"));
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("calendarList")
        ? jsonResponse({ items: [{ id: "primary", primary: true }] })
        : jsonResponse({
            items: [
              {
                id: "today",
                summary: "Today",
                start: { date: "2026-03-08" },
                end: { date: "2026-03-09" },
              },
              {
                id: "tomorrow",
                summary: "Tomorrow",
                start: { date: "2026-03-09" },
                end: { date: "2026-03-10" },
              },
              {
                id: "later",
                summary: "Later",
                start: { date: "2026-03-10" },
                end: { date: "2026-03-11" },
              },
            ],
          }),
    );

    try {
      const result = await createGoogleCalendarProvider().getEvents(new AbortController().signal);
      expect(result.kind === "ok" ? result.events.map((event) => event.title) : []).toEqual([
        "Today",
        "Tomorrow",
      ]);
    } finally {
      if (previousTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimezone;
    }
  });

  it("falls back to offline cache on network error", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    fetchMock.mockRejectedValue(new Error("network down"));
    // listSelected will fail via fetch throw → outer catch network
    // Actually fetch rejection isn't handled as NetworkError in googleFetch - it will throw
    const cached = {
      version: 1 as const,
      observedAt: Date.now() - 1_000,
      cachedAt: Date.now(),
      events: [createMockEvent({ title: "Cached" })],
    };
    // First failure path: ensureFresh works, fetchAllEvents throws from fetch
    fetchMock.mockImplementation(async () => {
      throw new Error("ECONNRESET");
    });
    loadOfflineCache.mockResolvedValue(cached);

    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    // outer catch may return runtime or network via cache
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.events[0]?.title).toBe("Cached");
    }
  });

  it("returns network error when no cache", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    fetchMock.mockImplementation(async () => {
      throw new Error("offline");
    });
    loadOfflineCache.mockResolvedValue(null);

    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("err");
  });

  it("retries once on AuthError then succeeds with a different access token", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    refreshGoogleAccessToken.mockResolvedValue({
      kind: "ok",
      tokens: { ...tokens, accessToken: "new-access" },
      didRefresh: true,
    });

    let call = 0;
    const tokensSeen: string[] = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.["Authorization"];
      if (typeof auth === "string") tokensSeen.push(auth);
      if (url.includes("calendarList")) {
        call++;
        if (call === 1) return new Response("unauthorized", { status: 401 });
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      return jsonResponse({
        items: [
          {
            id: "ok",
            summary: "After retry",
            start: { dateTime: "2026-07-27T15:00:00.000Z" },
            end: { dateTime: "2026-07-27T16:00:00.000Z" },
          },
        ],
      });
    });

    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.events[0]?.title).toBe("After retry");
    }
    expect(refreshGoogleAccessToken).toHaveBeenCalledWith("force", expect.any(AbortSignal));
    expect(tokensSeen.some((h) => h.includes("new-access"))).toBe(true);
  });

  it("clears tokens when auth fails after forced refresh retry", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    refreshGoogleAccessToken.mockResolvedValue({
      kind: "ok",
      tokens: { ...tokens, accessToken: "new-access" },
      didRefresh: true,
    });
    fetchMock.mockImplementation(async () => new Response("nope", { status: 401 }));

    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("err");
    if (result.kind === "err") {
      expect(result.code).toBe("permission-denied");
    }
    expect(refreshGoogleAccessToken).toHaveBeenCalledWith("force", expect.any(AbortSignal));
    expect(clearGoogleTokensIfCurrent).toHaveBeenCalledExactlyOnceWith(
      { ...tokens, accessToken: "new-access" },
      expect.any(Function),
    );
    expect(clearGoogleTokens).not.toHaveBeenCalled();
  });

  it("skips 403 calendars and defaults to primary when list empty", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [] });
      }
      if (url.includes("/events") && url.includes("primary")) {
        return googleError(403, "forbidden");
      }
      return jsonResponse({ items: [] });
    });
    const lines = captureLog();
    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.events).toEqual([]);
      expect(result.completeness).toBe("complete");
    }
    await provider.getEvents(new AbortController().signal);
    expect(lines).toEqual([
      "[warn] (calendar) calendar-access-failed status=403 count=1 error=NetworkError message=[redacted]",
    ]);
  });

  it.each([
    { name: "first page missing items", later: false, body: {} },
    { name: "first page with non-array items", later: false, body: { items: {} } },
    { name: "later page missing items", later: true, body: {} },
    { name: "later page with non-array items", later: true, body: { items: {} } },
  ])("treats malformed calendarList $name as partial without caching", async ({ later, body }) => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        if (later && !url.includes("pageToken=")) {
          return jsonResponse({ items: [{ id: "primary", primary: true }], nextPageToken: "p2" });
        }
        return jsonResponse(body);
      }
      return jsonResponse({
        items: [
          {
            id: "meeting",
            summary: "Joinable",
            hangoutLink: "https://meet.google.com/aaa-bbbb-ccc",
            start: { dateTime: "2026-07-27T15:00:00.000Z" },
            end: { dateTime: "2026-07-27T15:30:00.000Z" },
          },
        ],
        nextSyncToken: "seed-token",
      });
    });

    const result = await createGoogleCalendarProvider().getEvents(new AbortController().signal);

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.completeness).toBe("partial");
    expect(result.events.map((event) => event.title)).toEqual(["Joinable"]);
    expect(saveOfflineCache).not.toHaveBeenCalled();
  });

  it("permission helpers and disconnect", async () => {
    const provider = createGoogleCalendarProvider();
    isGoogleOAuthInFlight.mockReturnValue(true);
    expect(await provider.getPermissionStatus()).toBe("not-determined");
    isGoogleOAuthInFlight.mockReturnValue(false);
    isGoogleOAuthConfigured.mockReturnValue(false);
    expect(await provider.getPermissionStatus()).toBe("denied");
    isGoogleOAuthConfigured.mockReturnValue(true);
    loadGoogleTokens.mockResolvedValue(tokens);
    expect(await provider.getPermissionStatus()).toBe("granted");
    loadGoogleTokens.mockResolvedValue(null);
    expect(await provider.getPermissionStatus()).toBe("not-determined");

    isGoogleOAuthConfigured.mockReturnValue(false);
    expect(await provider.requestPermission()).toBe("denied");
    isGoogleOAuthConfigured.mockReturnValue(true);
    runGooglePkceLogin.mockResolvedValue("granted");
    expect(await provider.requestPermission()).toBe("granted");
    runGooglePkceLogin.mockResolvedValue("denied");
    expect(await provider.requestPermission()).toBe("denied");
    runGooglePkceLogin.mockResolvedValue("not-determined");
    expect(await provider.requestPermission()).toBe("not-determined");

    loadGoogleTokens.mockResolvedValue(tokens);
    expect(await provider.getAccountLabel?.()).toBe("user@example.com");
    expect(provider.isOAuthConfigured?.()).toBe(true);
    isGoogleOAuthInFlight.mockReturnValue(true);
    expect(provider.isOAuthInFlight?.()).toBe(true);

    await provider.disconnect?.();
    expect(clearGoogleTokens).toHaveBeenCalled();
    expect(clearOfflineCache).toHaveBeenCalled();
    expect(clearAllGoogleSyncTokens).toHaveBeenCalled();
    expect(abortGoogleTokenRefreshLifecycle).toHaveBeenCalled();

    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    await provider.warmup?.();
    expect(ensureFreshGoogleAccessToken).toHaveBeenCalled();
  });

  it("maps event without summary and invalid JSON body", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      // 200 with non-JSON body → googleFetch ok:false → NetworkError → no offline cache
      return new Response("not-json", { status: 200 });
    });
    const provider = createGoogleCalendarProvider();
    loadOfflineCache.mockResolvedValue(null);
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("err");
    if (result.kind === "err") {
      expect(result.code).toBe("runtime");
      expect(result.error).toMatch(/events\.list failed|network|invalid/i);
    }
  });

  it("maps conference location description and empty calendar list to primary", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "work", selected: false, primary: false }] });
      }
      return jsonResponse({
        items: [
          {
            id: "loc",
            summary: "Room",
            location: "https://meet.google.com/loc-meet-url",
            description: "See https://zoom.us/j/11111111111",
            start: { dateTime: "2026-07-27T10:00:00.000Z" },
            end: { dateTime: "2026-07-27T11:00:00.000Z" },
          },
          {
            // missing id
            summary: "Bad",
            start: { dateTime: "2026-07-27T10:00:00.000Z" },
            end: { dateTime: "2026-07-27T11:00:00.000Z" },
          },
          {
            id: "bad-time",
            start: { foo: 1 },
            end: { bar: 2 },
          },
          null,
          "skip",
        ],
        nextPageToken: "",
      });
    });
    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("ok");
  });

  it("paginates calendarList and events", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    let listPages = 0;
    let eventPages = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        listPages++;
        if (listPages === 1) {
          return jsonResponse({
            items: [{ id: "c1", selected: true }],
            nextPageToken: "p2",
          });
        }
        return jsonResponse({ items: [{ id: "c2", primary: true }] });
      }
      eventPages++;
      if (eventPages === 1 && url.includes("c1")) {
        return jsonResponse({
          items: [
            {
              id: "e1",
              summary: "P1",
              start: { dateTime: "2026-07-27T10:00:00.000Z" },
              end: { dateTime: "2026-07-27T11:00:00.000Z" },
            },
          ],
          nextPageToken: "ep2",
        });
      }
      return jsonResponse({
        items: [
          {
            id: "e2",
            summary: "P2",
            start: { dateTime: "2026-07-27T12:00:00.000Z" },
            end: { dateTime: "2026-07-27T13:00:00.000Z" },
          },
        ],
      });
    });
    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.events.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("auth retry fails when force refresh returns no-tokens without clearing again", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    refreshGoogleAccessToken.mockResolvedValue({ kind: "no-tokens" });
    fetchMock.mockResolvedValue(new Response("nope", { status: 401 }));
    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("err");
    if (result.kind === "err") expect(result.code).toBe("permission-denied");
    // no-tokens path does not call clear again (nothing to clear / already gone)
    expect(clearGoogleTokens).not.toHaveBeenCalled();
  });

  it("transient force refresh preserves credentials and uses offline cache", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    refreshGoogleAccessToken.mockResolvedValue({
      kind: "transient",
      reason: "timeout",
    });
    fetchMock.mockResolvedValue(new Response("nope", { status: 401 }));
    loadOfflineCache.mockResolvedValue({
      version: 1 as const,
      observedAt: Date.now() - 1_000,
      cachedAt: Date.now(),
      events: [
        createMockEvent({
          id: "cached",
          title: "Cached",
          meetUrl: asTestMeetUrl("https://meet.google.com/aaa-bbb-ccc"),
          startDate: asTestIsoUtc("2026-07-27T15:00:00.000Z"),
          endDate: asTestIsoUtc("2026-07-27T16:00:00.000Z"),
        }),
      ],
    });
    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.source).toBe("offline-cache");
    }
    expect(clearGoogleTokens).not.toHaveBeenCalled();
  });

  it("persists nextSyncToken after full window fetch", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    const start = new Date();
    start.setHours(15, 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      if (url.includes("/events")) {
        return jsonResponse({
          items: [
            {
              id: "e1",
              summary: "Full",
              start: { dateTime: start.toISOString() },
              end: { dateTime: end.toISOString() },
            },
          ],
          nextSyncToken: "sync-token-1",
        });
      }
      return jsonResponse({}, 404);
    });

    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("ok");
    expect(updateGoogleSyncToken).toHaveBeenCalledWith(
      "primary",
      "sync-token-1",
      expect.any(Function),
    );
  });

  it("uses incremental syncToken on later poll and handles 410 full resync", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    const start = new Date();
    start.setHours(14, 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);
    const start2 = new Date(start.getTime() + 60 * 60_000);
    const end2 = new Date(start2.getTime() + 30 * 60_000);

    // In-memory token map for this provider instance sequence
    let stored: Record<string, string> = {};
    loadGoogleSyncTokens.mockImplementation(async () => ({ ...stored }));
    updateGoogleSyncToken.mockImplementation(async (id: string, token: string | null) => {
      if (token === null) delete stored[id];
      else stored[id] = token;
      return true;
    });
    clearGoogleSyncToken.mockImplementation(async (id: string) => {
      const next = { ...stored };
      delete next[id];
      stored = next;
    });

    let phase: "full" | "inc" | "gone" | "full2" = "full";
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      if (url.includes("/events")) {
        if (phase === "full") {
          phase = "inc";
          return jsonResponse({
            items: [
              {
                id: "e1",
                summary: "Original",
                start: { dateTime: start.toISOString() },
                end: { dateTime: end.toISOString() },
              },
            ],
            nextSyncToken: "tok-a",
          });
        }
        if (phase === "inc") {
          // Must request with syncToken
          expect(url).toContain("syncToken=");
          phase = "gone";
          return jsonResponse({
            items: [
              {
                id: "e2",
                summary: "Added",
                start: { dateTime: start2.toISOString() },
                end: { dateTime: end2.toISOString() },
              },
            ],
            nextSyncToken: "tok-b",
          });
        }
        if (phase === "gone") {
          expect(url).toContain("syncToken=");
          phase = "full2";
          return new Response("gone", { status: 410 });
        }
        // full resync after 410
        expect(url).not.toContain("syncToken=");
        return jsonResponse({
          items: [
            {
              id: "e3",
              summary: "AfterGone",
              start: { dateTime: start.toISOString() },
              end: { dateTime: end.toISOString() },
            },
          ],
          nextSyncToken: "tok-c",
        });
      }
      return jsonResponse({}, 404);
    });

    const provider = createGoogleCalendarProvider();
    const r1 = await provider.getEvents(new AbortController().signal);
    expect(r1.kind).toBe("ok");
    if (r1.kind === "ok") {
      expect(r1.events.some((e) => e.title === "Original")).toBe(true);
    }
    expect(stored["primary"]).toBe("tok-a");

    const r2 = await provider.getEvents(new AbortController().signal);
    expect(r2.kind).toBe("ok");
    if (r2.kind === "ok") {
      expect(r2.events.some((e) => e.title === "Original")).toBe(true);
      expect(r2.events.some((e) => e.title === "Added")).toBe(true);
    }
    expect(stored["primary"]).toBe("tok-b");

    const r3 = await provider.getEvents(new AbortController().signal);
    expect(r3.kind).toBe("ok");
    if (r3.kind === "ok") {
      expect(r3.events.some((e) => e.title === "AfterGone")).toBe(true);
      // index cleared on 410 — original/added not retained unless returned
      expect(r3.events.some((e) => e.title === "Added")).toBe(false);
    }
    expect(updateGoogleSyncToken).toHaveBeenCalledWith("primary", null, expect.any(Function));
    expect(stored["primary"]).toBe("tok-c");
  });

  it("removes declined and unmappable delta updates after a completed cursor", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    let stored: Record<string, string> = {};
    loadGoogleSyncTokens.mockImplementation(async () => ({ ...stored }));
    updateGoogleSyncToken.mockImplementation(async (calendarId: string, token: string | null) => {
      if (token === null) delete stored[calendarId];
      else stored[calendarId] = token;
      return true;
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      if (url.includes("syncToken=seed-token")) {
        return jsonResponse({
          items: [
            { id: "declined", attendees: [{ self: true, responseStatus: "declined" }] },
            { id: "unmappable", summary: "No dates" },
          ],
          nextSyncToken: "next-token",
        });
      }
      return jsonResponse({
        items: ["declined", "unmappable", "sibling"].map((id) => ({
          id,
          summary: id,
          hangoutLink: "https://meet.google.com/aaa-bbbb-ccc",
          start: { dateTime: "2026-07-27T15:00:00.000Z" },
          end: { dateTime: "2026-07-27T15:30:00.000Z" },
        })),
        nextSyncToken: "seed-token",
      });
    });
    const provider = createGoogleCalendarProvider();
    const initial = await provider.getEvents(new AbortController().signal);
    expect(initial.kind === "ok" ? initial.events.map((event) => event.title) : []).toEqual([
      "declined",
      "unmappable",
      "sibling",
    ]);

    const result = await provider.getEvents(new AbortController().signal);

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.events.map((event) => event.title)).toEqual(["sibling"]);
    expect(result.completeness).toBe("complete");
    expect(stored["primary"]).toBe("next-token");
  });

  it.each([
    {
      name: "invalid timed update",
      start: { dateTime: "not-a-date" },
      end: { dateTime: "2026-03-02T15:30:00.000Z" },
    },
    {
      name: "rolled-over all-day update",
      start: { date: "2026-02-30" },
      end: { date: "2026-03-03" },
    },
  ])("deletes a $name without losing its incremental sibling or cursor", async ({ start, end }) => {
    vi.setSystemTime(new Date("2026-03-02T12:00:00.000Z"));
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    let stored: Record<string, string> = {};
    loadGoogleSyncTokens.mockImplementation(async () => ({ ...stored }));
    updateGoogleSyncToken.mockImplementation(async (calendarId: string, token: string | null) => {
      if (token === null) delete stored[calendarId];
      else stored[calendarId] = token;
      return true;
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      if (url.includes("syncToken=seed-token")) {
        return jsonResponse({
          items: [
            { id: "replace", summary: "Broken update", start, end },
            {
              id: "added",
              summary: "Added sibling",
              start: { dateTime: "2026-03-02T16:00:00.000Z" },
              end: { dateTime: "2026-03-02T16:30:00.000Z" },
            },
          ],
          nextSyncToken: "next-token",
        });
      }
      return jsonResponse({
        items: ["replace", "keep"].map((id) => ({
          id,
          summary: id,
          start: { dateTime: "2026-03-02T15:00:00.000Z" },
          end: { dateTime: "2026-03-02T15:30:00.000Z" },
        })),
        nextSyncToken: "seed-token",
      });
    });

    const provider = createGoogleCalendarProvider();
    const seed = await provider.getEvents(new AbortController().signal);
    expect(seed.kind === "ok" ? seed.events.map((event) => event.title) : []).toEqual([
      "replace",
      "keep",
    ]);
    expect(stored["primary"]).toBe("seed-token");

    const result = await provider.getEvents(new AbortController().signal);

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok" || result.source !== "live") return;
    expect(result.completeness).toBe("complete");
    expect(result.events.map((event) => event.title)).toEqual(["keep", "Added sibling"]);
    expect(stored["primary"]).toBe("next-token");
  });

  it("incremental sync applies cancelled deletions and falls back on non-410 transport errors", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    const start = new Date();
    start.setHours(11, 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);

    let stored: Record<string, string> = {};
    loadGoogleSyncTokens.mockImplementation(async () => ({ ...stored }));
    updateGoogleSyncToken.mockImplementation(async (id: string, token: string | null) => {
      if (token === null) delete stored[id];
      else stored[id] = token;
      return true;
    });

    let phase: "full" | "inc-cancel" | "inc-fail" | "full-fallback" = "full";
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      if (url.includes("/events")) {
        if (phase === "full") {
          phase = "inc-cancel";
          return jsonResponse({
            items: [
              {
                id: "keep",
                summary: "Keep",
                start: { dateTime: start.toISOString() },
                end: { dateTime: end.toISOString() },
              },
              {
                id: "drop",
                summary: "Drop",
                start: { dateTime: start.toISOString() },
                end: { dateTime: end.toISOString() },
              },
            ],
            nextSyncToken: "s1",
          });
        }
        if (phase === "inc-cancel") {
          phase = "inc-fail";
          return jsonResponse({
            items: [{ id: "drop", status: "cancelled" }],
            nextSyncToken: "s2",
          });
        }
        if (phase === "inc-fail") {
          phase = "full-fallback";
          return new Response("nope", { status: 500 });
        }
        // two-day fallback after incremental transport failure
        return jsonResponse({
          items: [
            {
              id: "keep",
              summary: "Keep",
              start: { dateTime: start.toISOString() },
              end: { dateTime: end.toISOString() },
            },
          ],
          nextSyncToken: "s3",
        });
      }
      return jsonResponse({}, 404);
    });

    const provider = createGoogleCalendarProvider();
    const r1 = await provider.getEvents(new AbortController().signal);
    expect(r1.kind).toBe("ok");
    if (r1.kind === "ok") {
      expect(r1.events.map((e) => e.title).sort()).toEqual(["Drop", "Keep"]);
    }

    const r2 = await provider.getEvents(new AbortController().signal);
    expect(r2.kind).toBe("ok");
    if (r2.kind === "ok") {
      expect(r2.events.some((e) => e.title === "Drop")).toBe(false);
      expect(r2.events.some((e) => e.title === "Keep")).toBe(true);
    }

    const r3 = await provider.getEvents(new AbortController().signal);
    expect(r3.kind).toBe("ok");
    if (r3.kind === "ok") {
      expect(r3.events.some((e) => e.title === "Keep")).toBe(true);
    }
    // The fallback is for display only; the pair from the last good delta stays.
    expect(stored["primary"]).toBe("s2");
  });

  it("calendarList non-auth failure surfaces as error when no offline cache", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return new Response("nope", { status: 503 });
      }
      return jsonResponse({}, 404);
    });
    loadOfflineCache.mockResolvedValue(null);
    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("err");
  });

  it("skips unselected calendars and defaults to primary when none selected", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    const start = new Date();
    start.setHours(12, 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({
          items: [
            { id: "ignored", selected: false },
            { id: "not-an-id" }, // missing id
            "bad-item",
          ],
        });
      }
      if (url.includes("/calendars/primary/events") || url.includes("/calendars/primary%2F")) {
        return jsonResponse({
          items: [
            {
              id: "e1",
              summary: "Primary only",
              start: { dateTime: start.toISOString() },
              end: { dateTime: end.toISOString() },
            },
          ],
          nextSyncToken: "p1",
        });
      }
      // encodeURIComponent("primary") path
      if (url.includes("/events")) {
        return jsonResponse({
          items: [
            {
              id: "e1",
              summary: "Primary only",
              start: { dateTime: start.toISOString() },
              end: { dateTime: end.toISOString() },
            },
          ],
          nextSyncToken: "p1",
        });
      }
      return jsonResponse({}, 404);
    });
    const provider = createGoogleCalendarProvider();
    const result = await provider.getEvents(new AbortController().signal);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.events.some((e) => e.title === "Primary only")).toBe(true);
    }
  });

  it("incremental pageToken repeats the original syncToken param", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    const start = new Date();
    start.setHours(13, 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);
    let stored: Record<string, string> = {};
    loadGoogleSyncTokens.mockImplementation(async () => ({ ...stored }));
    updateGoogleSyncToken.mockImplementation(async (id: string, token: string | null) => {
      if (token === null) delete stored[id];
      else stored[id] = token;
      return true;
    });
    clearAllGoogleSyncTokens.mockImplementation(async () => {
      stored = {};
    });

    // Seed index via full then incremental with pagination
    let phase: "full" | "inc1" | "inc2" = "full";
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      if (url.includes("/events")) {
        if (phase === "full") {
          phase = "inc1";
          return jsonResponse({
            items: [
              {
                id: "a",
                summary: "A",
                start: { dateTime: start.toISOString() },
                end: { dateTime: end.toISOString() },
              },
            ],
            nextSyncToken: "sync-start",
          });
        }
        if (phase === "inc1") {
          phase = "inc2";
          expect(url).toContain("syncToken=");
          return jsonResponse({
            items: [
              {
                id: "b",
                summary: "B",
                start: { dateTime: start.toISOString() },
                end: { dateTime: end.toISOString() },
              },
            ],
            nextPageToken: "page-2",
          });
        }
        expect(url).toContain("pageToken=");
        expect(new URL(url).searchParams.get("syncToken")).toBe("sync-start");
        return jsonResponse({
          items: [
            {
              id: "c",
              summary: "C",
              start: { dateTime: start.toISOString() },
              end: { dateTime: end.toISOString() },
            },
          ],
          nextSyncToken: "sync-end",
        });
      }
      return jsonResponse({}, 404);
    });

    const provider = createGoogleCalendarProvider();
    // Clear process-local index left by prior tests in this file
    await provider.disconnect?.();
    clearGoogleTokens.mockClear();
    clearOfflineCache.mockClear();

    await provider.getEvents(new AbortController().signal); // full seed
    const r2 = await provider.getEvents(new AbortController().signal);
    expect(r2.kind).toBe("ok");
    if (r2.kind === "ok") {
      expect(r2.events.map((e) => e.title).sort()).toEqual(["A", "B", "C"]);
    }
    expect(stored["primary"]).toBe("sync-end");
  });

  it("incremental AuthError (401) propagates as permission-denied", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    refreshGoogleAccessToken.mockResolvedValue({ kind: "no-tokens" });
    const start = new Date();
    start.setHours(10, 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);
    let stored: Record<string, string> = {};
    loadGoogleSyncTokens.mockImplementation(async () => ({ ...stored }));
    updateGoogleSyncToken.mockImplementation(async (id: string, token: string | null) => {
      if (token === null) delete stored[id];
      else stored[id] = token;
      return true;
    });
    let phase: "full" | "inc" = "full";
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      if (url.includes("/events")) {
        if (phase === "full") {
          phase = "inc";
          return jsonResponse({
            items: [
              {
                id: "e1",
                summary: "X",
                start: { dateTime: start.toISOString() },
                end: { dateTime: end.toISOString() },
              },
            ],
            nextSyncToken: "t1",
          });
        }
        return new Response("auth", { status: 401 });
      }
      return jsonResponse({}, 404);
    });
    const provider = createGoogleCalendarProvider();
    await provider.getEvents(new AbortController().signal);
    const r2 = await provider.getEvents(new AbortController().signal);
    expect(r2.kind).toBe("err");
    if (r2.kind === "err") expect(r2.code).toBe("permission-denied");
  });

  it("incremental 429 does not full-window retry and preserves token/index/cache", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    const start = new Date();
    start.setHours(12, 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);
    let stored: Record<string, string> = {};
    loadGoogleSyncTokens.mockImplementation(async () => ({ ...stored }));
    updateGoogleSyncToken.mockImplementation(async (id: string, token: string | null) => {
      if (token === null) delete stored[id];
      else stored[id] = token;
      return true;
    });

    const offlineEvents = [
      createMockEvent({
        id: "cached",
        title: "Cached",
        startDate: asTestIsoUtc(start.toISOString()),
        endDate: asTestIsoUtc(end.toISOString()),
      }),
    ];
    loadOfflineCache.mockResolvedValue({
      version: 1 as const,
      observedAt: Date.now() - 1_000,
      cachedAt: Date.now(),
      events: offlineEvents,
    });

    let phase: "full" | "inc-429" = "full";
    let eventRequestCount = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      if (url.includes("/events")) {
        eventRequestCount++;
        if (phase === "full") {
          phase = "inc-429";
          return jsonResponse({
            items: [
              {
                id: "keep",
                summary: "Keep",
                start: { dateTime: start.toISOString() },
                end: { dateTime: end.toISOString() },
              },
            ],
            nextSyncToken: "tok-keep",
          });
        }
        // Incremental poll — rate limited. Must not be followed by a full-window request.
        expect(url).toContain("syncToken=");
        return new Response("rate limited", { status: 429 });
      }
      return jsonResponse({}, 404);
    });

    const provider = createGoogleCalendarProvider();
    await provider.disconnect?.();
    clearGoogleTokens.mockClear();
    clearOfflineCache.mockClear();
    stored = {};

    const r1 = await provider.getEvents(new AbortController().signal);
    expect(r1.kind).toBe("ok");
    if (r1.kind === "ok") {
      expect(r1.completeness).toBe("complete");
    }
    expect(stored["primary"]).toBe("tok-keep");
    const requestsAfterSeed = eventRequestCount;
    const tokenSnapshot = { ...stored };
    saveOfflineCache.mockClear();
    updateGoogleSyncToken.mockClear();
    refreshGoogleAccessToken.mockClear();

    const r2 = await provider.getEvents(new AbortController().signal);
    // Exactly one events request for the incremental 429 (no full fallback).
    expect(eventRequestCount).toBe(requestsAfterSeed + 1);
    expect(refreshGoogleAccessToken).not.toHaveBeenCalled();
    expect(clearGoogleTokens).not.toHaveBeenCalled();
    expect(stored).toEqual(tokenSnapshot);
    expect(updateGoogleSyncToken).not.toHaveBeenCalled();
    expect(saveOfflineCache).not.toHaveBeenCalled();
    // Zero complete calendars → offline display path.
    expect(r2.kind).toBe("ok");
    if (r2.kind === "ok") {
      expect(r2.source).toBe("offline-cache");
      expect(isCalendarAutomationEligible(r2)).toBe(false);
    }
  });

  it("multi-cal full pagination-limit yields live partial from complete siblings only", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    const start = new Date();
    start.setHours(15, 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);
    let fullPagesB = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({
          items: [
            { id: "a", selected: true },
            { id: "b", selected: true },
          ],
        });
      }
      if (
        url.includes("/calendars/a/") ||
        url.includes("/calendars/a%2F") ||
        url.includes("calendars/a/")
      ) {
        return jsonResponse({
          items: [
            {
              id: "ea",
              summary: "FromA",
              start: { dateTime: start.toISOString() },
              end: { dateTime: end.toISOString() },
            },
          ],
          nextSyncToken: "tok-a",
        });
      }
      if (url.includes("/events")) {
        // calendar b exhausts
        fullPagesB++;
        return jsonResponse({
          items: [
            {
              id: `eb-${fullPagesB}`,
              summary: `PartialB${fullPagesB}`,
              start: { dateTime: start.toISOString() },
              end: { dateTime: end.toISOString() },
            },
          ],
          nextPageToken: `b-page-${fullPagesB + 1}`,
        });
      }
      return jsonResponse({}, 404);
    });

    const provider = createGoogleCalendarProvider();
    await provider.disconnect?.();
    clearGoogleTokens.mockClear();
    clearOfflineCache.mockClear();
    saveOfflineCache.mockClear();
    updateGoogleSyncToken.mockClear();

    const result = await provider.getEvents(new AbortController().signal);
    expect(fullPagesB).toBe(50);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.source).toBe("live");
      expect(result.completeness).toBe("partial");
      expect(result.events.some((e) => e.title === "FromA")).toBe(true);
      expect(result.events.some((e) => e.title.startsWith("PartialB"))).toBe(false);
      expect(isCalendarAutomationEligible(result)).toBe(false);
    }
    expect(saveOfflineCache).not.toHaveBeenCalled();
    expect(updateGoogleSyncToken).toHaveBeenCalledWith("a", "tok-a", expect.any(Function));
  });

  it("calendarList pagination exhaustion yields live partial and skips aggregate cache write", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    const start = new Date();
    start.setHours(15, 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);
    let listPages = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        listPages++;
        // 50 pages each advertising another page — last response still has nextPageToken.
        return jsonResponse({
          items: listPages === 1 ? [{ id: "c1", selected: true }] : [],
          nextPageToken: `list-page-${listPages + 1}`,
        });
      }
      if (url.includes("/events")) {
        return jsonResponse({
          items: [
            {
              id: "e1",
              summary: "KnownCal",
              start: { dateTime: start.toISOString() },
              end: { dateTime: end.toISOString() },
            },
          ],
          nextSyncToken: "sync-c1",
        });
      }
      return jsonResponse({}, 404);
    });

    const provider = createGoogleCalendarProvider();
    await provider.disconnect?.();
    clearGoogleTokens.mockClear();
    clearOfflineCache.mockClear();
    saveOfflineCache.mockClear();
    updateGoogleSyncToken.mockClear();

    const result = await provider.getEvents(new AbortController().signal);
    expect(listPages).toBe(50);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.source).toBe("live");
      expect(result.completeness).toBe("partial");
      expect(result.events.some((e) => e.title === "KnownCal")).toBe(true);
      expect(isCalendarAutomationEligible(result)).toBe(false);
    }
    // Incomplete calendar-list must not authorize aggregate offline cache.
    expect(saveOfflineCache).not.toHaveBeenCalled();
    // Complete known calendars may still commit their own sync token.
    expect(updateGoogleSyncToken).toHaveBeenCalledWith("c1", "sync-c1", expect.any(Function));
  });

  it("seeds from the bounded window alone and continues from its cursor", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    trackStoredTokens();
    const start = new Date();
    start.setHours(15, 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);
    let unboundedPages = 0;
    let boundedPages = 0;
    const cursors: (string | null)[] = [];
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      const params = new URL(url).searchParams;
      expect(params.has("orderBy")).toBe(false);
      cursors.push(params.get("syncToken"));
      if (params.has("syncToken")) {
        expect(params.has("timeMin")).toBe(false);
        expect(params.has("timeMax")).toBe(false);
        return jsonResponse({ items: [], nextSyncToken: "after-delta" });
      }
      if (params.has("timeMin")) {
        boundedPages++;
        expect(params.has("timeMax")).toBe(true);
        return jsonResponse({
          items: [
            {
              id: "bounded",
              summary: "Bounded",
              start: { dateTime: start.toISOString() },
              end: { dateTime: end.toISOString() },
            },
          ],
          nextSyncToken: "bounded-token",
        });
      }
      unboundedPages++;
      return jsonResponse({ items: [], nextPageToken: `page-${unboundedPages + 1}` });
    });

    const provider = createGoogleCalendarProvider();
    const first = await provider.getEvents(new AbortController().signal);
    const second = await provider.getEvents(new AbortController().signal);

    for (const result of [first, second]) {
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.source).toBe("live");
        expect(result.events.map((event) => event.title)).toEqual(["Bounded"]);
      }
    }
    expect(unboundedPages).toBe(0);
    expect(boundedPages).toBe(1);
    expect(cursors).toEqual([null, "bounded-token"]);
    expect(updateGoogleSyncToken).toHaveBeenCalledTimes(2);
    expect(updateGoogleSyncToken).toHaveBeenLastCalledWith(
      "primary",
      "after-delta",
      expect.any(Function),
    );
    expect(saveOfflineCache).toHaveBeenCalledTimes(2);
  });
  it("discards an old cursor after a complete seed with no terminal token", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    let fullCalls = 0;
    let stored: Record<string, string> = {};
    loadGoogleSyncTokens.mockImplementation(async () => ({ ...stored }));
    updateGoogleSyncToken.mockImplementation(async (id: string, token: string | null) => {
      if (token === null) delete stored[id];
      else stored[id] = token;
      return true;
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      expect(new URL(url).searchParams.has("syncToken")).toBe(false);
      fullCalls++;
      return jsonResponse({
        items: [],
        ...(fullCalls === 2 ? {} : { nextSyncToken: fullCalls === 1 ? "old" : "new" }),
      });
    });

    const provider = createGoogleCalendarProvider();
    const seed = await provider.getEvents(new AbortController().signal);
    expect(seed.kind).toBe("ok");
    expect(stored["primary"]).toBe("old");
    vi.setSystemTime(new Date("2026-07-28T12:00:00.000Z"));
    const noToken = await provider.getEvents(new AbortController().signal);
    const reseed = await provider.getEvents(new AbortController().signal);

    expect(noToken.kind).toBe("ok");
    expect(reseed.kind).toBe("ok");
    expect(fullCalls).toBe(3);
    expect(updateGoogleSyncToken).toHaveBeenNthCalledWith(2, "primary", null, expect.any(Function));
    expect(updateGoogleSyncToken).toHaveBeenNthCalledWith(
      3,
      "primary",
      "new",
      expect.any(Function),
    );
    expect(stored["primary"]).toBe("new");
    expect(saveOfflineCache).toHaveBeenCalledTimes(3);
  });

  it("full-event pagination exhaustion discards the incomplete batch and reseeds", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    const start = new Date();
    start.setHours(14, 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);
    let stored: Record<string, string> = {};
    loadGoogleSyncTokens.mockImplementation(async () => ({ ...stored }));
    updateGoogleSyncToken.mockImplementation(async (id: string, token: string | null) => {
      if (token === null) delete stored[id];
      else stored[id] = token;
      return true;
    });

    let phase: "seed" | "exhaust-full" | "reseed" = "seed";
    let fullExhaustPages = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      if (url.includes("/events")) {
        if (phase === "seed") {
          phase = "exhaust-full";
          return jsonResponse({
            items: [
              {
                id: "seeded",
                summary: "Seeded",
                start: { dateTime: start.toISOString() },
                end: { dateTime: end.toISOString() },
              },
            ],
            nextSyncToken: "tok-seed",
          });
        }
        if (phase === "exhaust-full") {
          expect(url).not.toContain("syncToken=");
          fullExhaustPages++;
          return jsonResponse({
            items: [
              {
                id: `partial-${fullExhaustPages}`,
                summary: `Partial${fullExhaustPages}`,
                start: { dateTime: start.toISOString() },
                end: { dateTime: end.toISOString() },
              },
            ],
            nextPageToken: `full-page-${fullExhaustPages + 1}`,
            // Incomplete chain must not authorize this nextSyncToken.
            nextSyncToken: "tok-should-not-commit",
          });
        }
        expect(url).not.toContain("syncToken=");
        return jsonResponse({
          items: [
            {
              id: "seeded",
              summary: "Reseeded",
              start: { dateTime: start.toISOString() },
              end: { dateTime: end.toISOString() },
            },
          ],
          nextSyncToken: "tok-reseed",
        });
      }
      return jsonResponse({}, 404);
    });

    const provider = createGoogleCalendarProvider();
    await provider.disconnect?.();
    clearGoogleTokens.mockClear();
    clearOfflineCache.mockClear();
    stored = {};

    const r1 = await provider.getEvents(new AbortController().signal);
    expect(r1.kind).toBe("ok");
    if (r1.kind === "ok") {
      expect(r1.completeness).toBe("complete");
      expect(r1.events.some((e) => e.title === "Seeded")).toBe(true);
    }
    expect(stored["primary"]).toBe("tok-seed");

    // Clear sync token so next poll takes full-window path while process index remains.
    stored = {};
    saveOfflineCache.mockClear();
    updateGoogleSyncToken.mockClear();

    const r2 = await provider.getEvents(new AbortController().signal);
    expect(fullExhaustPages).toBe(50);
    // Single calendar incomplete → no complete success → error/offline path (no offline here).
    expect(r2.kind).toBe("err");
    // Prior token not replaced with incomplete-chain token; still empty after our clear.
    expect(stored["primary"]).toBeUndefined();
    expect(updateGoogleSyncToken).not.toHaveBeenCalled();
    expect(saveOfflineCache).not.toHaveBeenCalled();

    phase = "reseed";
    const r3 = await provider.getEvents(new AbortController().signal);
    expect(r3.kind).toBe("ok");
    if (r3.kind === "ok") {
      expect(r3.events.some((e) => e.title === "Reseeded")).toBe(true);
      expect(r3.events.some((e) => e.title.startsWith("Partial"))).toBe(false);
    }
    expect(stored["primary"]).toBe("tok-reseed");
  });

  it("incremental pagination exhaustion applies no upserts and preserves token/index", async () => {
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    const start = new Date();
    start.setHours(13, 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);
    let stored: Record<string, string> = {};
    loadGoogleSyncTokens.mockImplementation(async () => ({ ...stored }));
    updateGoogleSyncToken.mockImplementation(async (id: string, token: string | null) => {
      if (token === null) delete stored[id];
      else stored[id] = token;
      return true;
    });

    let phase: "seed" | "inc-exhaust" = "seed";
    let incPages = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      if (url.includes("/events")) {
        if (phase === "seed") {
          phase = "inc-exhaust";
          return jsonResponse({
            items: [
              {
                id: "keep",
                summary: "Keep",
                start: { dateTime: start.toISOString() },
                end: { dateTime: end.toISOString() },
              },
            ],
            nextSyncToken: "tok-keep",
          });
        }
        incPages++;
        expect(new URL(url).searchParams.get("syncToken")).toBe("tok-keep");
        return jsonResponse({
          items: [
            {
              id: `new-${incPages}`,
              summary: `New${incPages}`,
              start: { dateTime: start.toISOString() },
              end: { dateTime: end.toISOString() },
            },
          ],
          nextPageToken: `inc-page-${incPages + 1}`,
          nextSyncToken: "tok-must-not-commit",
        });
      }
      return jsonResponse({}, 404);
    });

    const provider = createGoogleCalendarProvider();
    await provider.disconnect?.();
    clearGoogleTokens.mockClear();
    clearOfflineCache.mockClear();
    stored = {};

    const r1 = await provider.getEvents(new AbortController().signal);
    expect(r1.kind).toBe("ok");
    if (r1.kind === "ok") {
      expect(r1.completeness).toBe("complete");
      expect(r1.events.map((e) => e.title)).toEqual(["Keep"]);
    }
    expect(stored["primary"]).toBe("tok-keep");

    saveOfflineCache.mockClear();
    updateGoogleSyncToken.mockClear();
    const tokenSnapshot = { ...stored };

    const r2 = await provider.getEvents(new AbortController().signal);
    expect(incPages).toBe(50);
    // Incomplete incremental calendar → not live complete; no offline fixture → error.
    expect(r2.kind).toBe("err");
    expect(stored).toEqual(tokenSnapshot);
    expect(updateGoogleSyncToken).not.toHaveBeenCalled();
    expect(saveOfflineCache).not.toHaveBeenCalled();
    if (r2.kind === "err") {
      expect(isCalendarAutomationEligible(r2)).toBe(false);
    }

    // Process index must still be the seed (no incomplete upserts applied).
    // Re-seed path: empty incremental complete proves Keep remains.
    phase = "seed"; // not used; force complete empty incremental by re-mock
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList")) {
        return jsonResponse({ items: [{ id: "primary", primary: true }] });
      }
      if (url.includes("/events")) {
        expect(url).toContain("syncToken=");
        return jsonResponse({ items: [], nextSyncToken: "tok-keep" });
      }
      return jsonResponse({}, 404);
    });
    const r3 = await provider.getEvents(new AbortController().signal);
    expect(r3.kind).toBe("ok");
    if (r3.kind === "ok") {
      expect(r3.events.map((e) => e.title)).toEqual(["Keep"]);
      expect(r3.events.some((e) => e.title.startsWith("New"))).toBe(false);
    }
  });

  describe("access token failures", () => {
    it.each(["network", "timeout", "rate-limit", "server", "protocol", "storage"])(
      "treats a refresh that ends in %s as a network problem",
      async (reason) => {
        ensureFreshGoogleAccessToken.mockResolvedValue({ kind: "transient", reason });
        loadOfflineCache.mockResolvedValueOnce(offlineCache());
        const provider = createGoogleCalendarProvider();

        const cached = await provider.getEvents(new AbortController().signal);
        const uncached = await provider.getEvents(new AbortController().signal, "user");

        expect(cached).toMatchObject({ kind: "ok", source: "offline-cache", cachedAt: CACHED_AT });
        expect(titles(cached)).toEqual(["Cached"]);
        expect(isCalendarAutomationEligible(cached)).toBe(false);
        expect(uncached).toMatchObject({ kind: "err", code: "runtime" });
        expect(uncached.kind === "err" ? uncached.error : "").toMatch(/network error/i);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(clearGoogleTokens).not.toHaveBeenCalled();
      },
    );

    it.each([
      { kind: "no-tokens", message: /Connect Google Calendar/ },
      { kind: "invalidated", message: /session expired/i },
      { kind: "unusable", message: /reconnect/i },
      { kind: "missing-scope", message: /tick the calendar permission/i },
    ])("asks the user to act on $kind", async ({ kind, message }) => {
      ensureFreshGoogleAccessToken.mockResolvedValue({ kind });
      loadOfflineCache.mockResolvedValue(offlineCache());

      const result = await createGoogleCalendarProvider().getEvents(new AbortController().signal);

      expect(result).toMatchObject({ kind: "err", code: "permission-denied" });
      const error = result.kind === "err" ? result.error : "";
      expect(error).toMatch(message);
      expect(error).not.toMatch(/network/i);
      // The tray shows the first 80 characters.
      expect(error.length).toBeLessThanOrEqual(80);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(clearGoogleTokens).not.toHaveBeenCalled();
    });

    it("offers to connect again when the stored grant lacks the calendar", async () => {
      loadGoogleTokens.mockResolvedValue({ ...tokens, scope: "openid email" });
      expect(await createGoogleCalendarProvider().getPermissionStatus()).toBe("denied");
    });

    it("leaves armed timers alone when the refresh times out", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(NOON));
      const { poll } = await import("../../src/main/scheduler/poll.js");
      const { schedulerTestContext } = await import("../helpers/scheduler-runtime.js");
      const provider = createGoogleCalendarProvider();
      const { runtime, refresh } = schedulerTestContext();
      refresh.mockImplementation(async () => ({
        publicationGeneration: 1,
        result: await provider.getEvents(new AbortController().signal),
      }));
      ensureFreshGoogleAccessToken.mockResolvedValueOnce(tokens);
      serveCalendars(fetchMock, {
        primary: () =>
          jsonResponse({
            items: [
              {
                ...meeting("e1", "Standup", new Date(2026, 6, 27, 12, 10).toISOString()),
                hangoutLink: "https://meet.google.com/aaa-bbbb-ccc",
              },
            ],
          }),
      });
      await poll(runtime);
      const armed = runtime.state.timers.size;
      expect(armed).toBeGreaterThan(0);

      ensureFreshGoogleAccessToken.mockResolvedValue({ kind: "transient", reason: "timeout" });
      await poll(runtime);

      expect(runtime.state.timers.size).toBe(armed);
      vi.clearAllTimers();
    });
  });

  describe("quota errors sent as 403", () => {
    const reasons = [
      "rateLimitExceeded",
      "userRateLimitExceeded",
      "quotaExceeded",
      "dailyLimitExceeded",
    ];

    beforeEach(() => {
      ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    });

    it.each(reasons)("reads %s on the calendar list as throttling", async (reason) => {
      fetchMock.mockImplementation(async () => googleError(403, reason));
      loadOfflineCache.mockResolvedValueOnce(offlineCache());
      const provider = createGoogleCalendarProvider();

      const cached = await provider.getEvents(new AbortController().signal);
      const uncached = await provider.getEvents(new AbortController().signal, "user");

      expect(cached).toMatchObject({ kind: "ok", source: "offline-cache" });
      expect(uncached).toMatchObject({ kind: "err", code: "runtime" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(refreshGoogleAccessToken).not.toHaveBeenCalled();
    });

    it.each(reasons)("never reports a first fetch hit by %s as an empty calendar", async (reason) => {
      const stored = trackStoredTokens();
      serveCalendars(fetchMock, {
        busy: () => googleError(403, reason),
        team: () =>
          jsonResponse({ items: [meeting("e", "Team", NOON)], nextSyncToken: "team-token" }),
      });

      const result = await createGoogleCalendarProvider().getEvents(new AbortController().signal);

      expect(result).toMatchObject({ kind: "ok", source: "live", completeness: "partial" });
      expect(titles(result)).toEqual(["Team"]);
      expect(eventRequests(fetchMock, "busy")).toHaveLength(1);
      expect(stored).toEqual({ team: "team-token" });
      expect(saveOfflineCache).not.toHaveBeenCalled();
    });

    it.each(reasons)("keeps token and index when a delta is hit by %s", async (reason) => {
      const stored = trackStoredTokens();
      let throttled = false;
      serveCalendars(fetchMock, {
        primary: (params) => {
          if (throttled) return googleError(403, reason);
          return params.has("syncToken")
            ? jsonResponse({ items: [], nextSyncToken: "t2" })
            : jsonResponse({ items: [meeting("e", "Kept", NOON)], nextSyncToken: "t1" });
        },
      });
      const provider = createGoogleCalendarProvider();
      await provider.getEvents(new AbortController().signal);
      saveOfflineCache.mockClear();
      fetchMock.mockClear();
      loadOfflineCache.mockResolvedValue(offlineCache());

      throttled = true;
      const during = await provider.getEvents(new AbortController().signal);

      expect(during).toMatchObject({ kind: "ok", source: "offline-cache" });
      expect(eventRequests(fetchMock)).toHaveLength(1);
      expect(stored).toEqual({ primary: "t1" });
      expect(saveOfflineCache).not.toHaveBeenCalled();

      throttled = false;
      const after = await provider.getEvents(new AbortController().signal, "user");
      expect(eventRequests(fetchMock).at(-1)?.searchParams.get("syncToken")).toBe("t1");
      expect(titles(after)).toEqual(["Kept"]);
    });

    it("still treats a real permission error as one, at every request", async () => {
      const stored = trackStoredTokens();
      const provider = createGoogleCalendarProvider();
      // Calendar list: a failed poll, but no throttling.
      fetchMock.mockImplementation(async () => googleError(403, "insufficientPermissions"));
      expect(await provider.getEvents(new AbortController().signal)).toMatchObject({
        kind: "err",
        code: "runtime",
      });

      // First fetch and delta: that calendar is skipped, the others count.
      let shared = true;
      serveCalendars(fetchMock, {
        lost: () =>
          shared
            ? jsonResponse({ items: [meeting("l", "Lost", NOON)], nextSyncToken: "lost-token" })
            : googleError(403, "forbidden"),
        team: () => jsonResponse({ items: [meeting("t", "Team", NOON)], nextSyncToken: "team" }),
      });
      expect(titles(await provider.getEvents(new AbortController().signal))).toEqual([
        "Lost",
        "Team",
      ]);
      shared = false;
      const result = await provider.getEvents(new AbortController().signal);
      expect(result).toMatchObject({ kind: "ok", source: "live", completeness: "complete" });
      expect(titles(result)).toEqual(["Team"]);
      expect(stored).toEqual({ team: "team" });
    });

    it("keeps calendar names, addresses and response text out of logs and errors", async () => {
      const lines = captureLog();
      const errors: string[] = [];      for (const reply of [
        () => googleError(403, "quotaExceeded"),
        () => googleError(403, "forbidden"),
        () => googleError(500, "backendError"),
        () => jsonResponse({ items: null }),
      ]) {
        serveCalendars(fetchMock, { "boss@example.com": reply });
        const result = await createGoogleCalendarProvider().getEvents(
          new AbortController().signal,
          "user",
        );
        if (result.kind === "err") errors.push(result.error);
      }
      expect(errors).toHaveLength(3);
      expect(JSON.stringify([errors, lines])).not.toMatch(/boss|example\.com|Secret plans|"access/);
      expect(lines.filter((line) => line.startsWith("[warn]"))).toEqual([
        "[warn] (calendar) events-failed reason=rate-limit error=RateLimitError message=[redacted]",
        "[warn] (calendar) calendar-access-failed status=403 count=1 error=NetworkError message=[redacted]",
        "[warn] (calendar) events-failed status=500 error=NetworkError message=[redacted]",
        "[warn] (calendar) events-failed error=IncompletePagesError message=[redacted]",
      ]);
    });
  });

  it("logs a weekend offline in two lines, although the access token runs out", async () => {
    const lines = captureLog();
    const reply: Reply = () => jsonResponse({ items: [meeting("m", "Monday", NOON)] });
    const provider = createGoogleCalendarProvider();
    const poll = () => provider.getEvents(new AbortController().signal);
    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    loadOfflineCache.mockResolvedValue(offlineCache());
    fetchMock.mockRejectedValue(new TypeError("net::ERR_INTERNET_DISCONNECTED"));
    const pollMs = 2 * 60_000;
    const polls = (62 * 60 * 60_000) / pollMs;

    for (let n = 0; n < polls; n++) {
      if (n === 30) {
        ensureFreshGoogleAccessToken.mockResolvedValue({ kind: "transient", reason: "network" });
      }
      expect(await poll()).toMatchObject({ kind: "ok", source: "offline-cache" });
      vi.setSystemTime(Date.now() + pollMs);
    }
    expect(lines).toEqual([
      '[warn] (calendar) events-failed reason=network error=NetworkError message="net::ERR_INTERNET_DISCONNECTED"',
    ]);

    ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    serveCalendars(fetchMock, { primary: reply });
    expect(await poll()).toMatchObject({ kind: "ok", source: "live" });
    await poll();
    expect(lines.slice(1)).toEqual([
      `[info] (calendar) events-failure-ended reason=network failures=${polls} durationMs=${polls * pollMs}`,
    ]);
  });

  describe("poll budget", () => {    /** Five slow pages: each answers within the request limit, together they pass the budget. */
    const slowPages: Reply = async (_params, init) => {
      const page = new Promise<Response>((resolve) => {
        setTimeout(
          () => resolve(jsonResponse({ items: [meeting("s", "Slow", NOON)], nextPageToken: "more" })),
          14_000,
        );
      });
      return Promise.race([page, untilAborted(init)]);
    };
    const quick: Reply = () =>
      jsonResponse({ items: [meeting("q", "Quick", NOON)], nextSyncToken: "quick-token" });

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(NOON));
      ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    });

    it("returns the finished calendars as partial and starts nothing more", async () => {
      const stored = trackStoredTokens();
      serveCalendars(fetchMock, {
        quick,
        slow1: slowPages,
        slow2: slowPages,
        slow3: slowPages,
        slow4: slowPages,
        waiting: quick,
      });
      const pending = createGoogleCalendarProvider().getEvents(new AbortController().signal);
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await pending;
      const requests = fetchMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);

      expect(result).toMatchObject({ kind: "ok", source: "live", completeness: "partial" });
      expect(titles(result)).toEqual(["Quick"]);
      expect(isCalendarAutomationEligible(result)).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(requests);
      expect(eventRequests(fetchMock, "waiting")).toHaveLength(0);
      expect(stored).toEqual({ quick: "quick-token" });
      expect(saveOfflineCache).not.toHaveBeenCalled();
    });

    it.each([
      {
        point: "before the first calendar",
        arrange: () => serveCalendars(fetchMock, { slow: slowPages }),
      },
      {
        point: "during the token refresh",
        arrange: () =>
          ensureFreshGoogleAccessToken.mockImplementation((_mode: string, signal: AbortSignal) =>
            untilAborted({ signal }).catch(() => ({ kind: "transient", reason: "abort" })),
          ),
      },
    ])("falls back to the cache when it expires $point", async ({ arrange }) => {
      arrange();
      const provider = createGoogleCalendarProvider();
      loadOfflineCache.mockResolvedValueOnce(offlineCache());

      const first = provider.getEvents(new AbortController().signal);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await first).toMatchObject({
        kind: "ok",
        source: "offline-cache",
        cachedAt: CACHED_AT,
      });

      const second = provider.getEvents(new AbortController().signal);
      await vi.advanceTimersByTimeAsync(60_000);
      const uncached = await second;
      expect(uncached).toMatchObject({ kind: "err", code: "runtime" });
      const error = uncached.kind === "err" ? uncached.error : "";
      expect(error).toMatch(/network error.*timed out/i);
      expect(error).not.toMatch(/cancel|abort/i);
      expect(updateGoogleSyncToken).not.toHaveBeenCalled();
    });

    it.each([
      {
        point: "before the first calendar",
        arrange: () => serveCalendars(fetchMock, { slow: slowPages }),
      },
      {
        point: "between two calendars",
        arrange: () => serveCalendars(fetchMock, { quick, slow: slowPages }),
      },
      {
        point: "during the token refresh",
        arrange: () =>
          ensureFreshGoogleAccessToken.mockImplementation((_mode: string, signal: AbortSignal) =>
            untilAborted({ signal }).catch(() => ({ kind: "transient", reason: "abort" })),
          ),
      },
    ])("returns no events when really cancelled $point", async ({ arrange }) => {
      arrange();
      loadOfflineCache.mockResolvedValue(offlineCache());
      const upstream = new AbortController();
      const lines = captureLog();

      const pending = createGoogleCalendarProvider().getEvents(upstream.signal);
      await vi.advanceTimersByTimeAsync(20_000);
      upstream.abort();
      const result = await pending;

      expect(result.kind).toBe("err");
      expect(saveOfflineCache).not.toHaveBeenCalled();
      expect(loadOfflineCache).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it("returns nothing from a poll that a newer one replaced without aborting it", async () => {
      const stored = trackStoredTokens();
      const started = deferred<void>();
      const old = deferred<Response>();
      let requests = 0;
      serveCalendars(fetchMock, {
        primary: () => {
          requests++;
          if (requests > 1) return quick(new URLSearchParams());
          started.resolve();
          return old.promise;
        },
      });
      const lines = captureLog();
      const provider = createGoogleCalendarProvider();
      const replaced = provider.getEvents(new AbortController().signal);
      await started.promise;

      const newest = await provider.getEvents(new AbortController().signal);
      saveOfflineCache.mockClear();
      old.resolve(jsonResponse({ items: [meeting("o", "Old", NOON)], nextSyncToken: "old" }));

      expect((await replaced).kind).toBe("err");
      expect(titles(newest)).toEqual(["Quick"]);
      expect(stored).toEqual({ primary: "quick-token" });
      expect(saveOfflineCache).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });
    it("ignores a response that arrives after expiry", async () => {
      const stored = trackStoredTokens();
      const late = deferred<Response>();
      serveCalendars(fetchMock, {
        quick,
        slow: (params, init) => (params.get("pageToken") === "last" ? late.promise : pages(init)),
      });
      let page = 0;
      const pages = async (init?: RequestInit): Promise<Response> => {
        await slowPages(new URLSearchParams(), init);
        page++;
        return jsonResponse({ items: [], nextPageToken: page === 4 ? "last" : "more" });
      };
      const pending = createGoogleCalendarProvider().getEvents(new AbortController().signal);
      await vi.advanceTimersByTimeAsync(60_000);
      late.resolve(jsonResponse({ items: [meeting("l", "Late", NOON)], nextSyncToken: "late" }));

      const result = await pending;

      expect(titles(result)).toEqual(["Quick"]);
      expect(stored).toEqual({ quick: "quick-token" });
    });
  });

  describe("failed deltas", () => {
    /** Seed one calendar, then answer each later request with the next reply. */
    async function seeded(replies: (() => Response)[]): Promise<{
      provider: ReturnType<typeof createGoogleCalendarProvider>;
      stored: Record<string, string>;
    }> {
      ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
      const stored = trackStoredTokens();
      const queue = [
        () => jsonResponse({ items: [meeting("e", "Seeded", NOON)], nextSyncToken: "seed" }),
        ...replies,
      ];
      serveCalendars(fetchMock, {
        primary: () => {
          const reply = queue.shift();
          if (!reply) throw new Error("unexpected request");
          return reply();
        },
      });
      const provider = createGoogleCalendarProvider();
      await provider.getEvents(new AbortController().signal);
      fetchMock.mockClear();
      return { provider, stored };
    }
    const outage = (): Response => new Response("", { status: 503 });
    const lostConnection = (): Response => {
      throw new Error("net::ERR_CONNECTION_RESET");
    };
    const kinds = (): string[] =>
      eventRequests(fetchMock).map(({ searchParams }) =>
        searchParams.has("syncToken")
          ? `delta ${searchParams.get("syncToken")}`
          : `window ${searchParams.get("timeMin")} ${searchParams.get("timeMax")}`,
      );
    const start = new Date(2026, 6, 27);
    const end = new Date(2026, 6, 29);
    const twoDays = `window ${start.toISOString()} ${end.toISOString()}`;

    it.each([
      { name: "a server error", fail: outage },
      { name: "a lost connection", fail: lostConnection },
    ])("resumes from the kept token after $name and a failed fallback", async ({ fail }) => {
      const { provider, stored } = await seeded([
        fail,
        outage,
        () => jsonResponse({ items: [meeting("n", "New", NOON)], nextSyncToken: "next" }),
      ]);

      const failed = await provider.getEvents(new AbortController().signal);
      expect(failed.kind).toBe("err");
      expect(stored).toEqual({ primary: "seed" });

      const recovered = await provider.getEvents(new AbortController().signal);
      expect(kinds()).toEqual(["delta seed", twoDays, "delta seed"]);
      expect(titles(recovered)).toEqual(["Seeded", "New"]);
      expect(stored).toEqual({ primary: "next" });
    });

    it("shows a good fallback without adopting its token", async () => {
      const { provider, stored } = await seeded([
        outage,
        () => jsonResponse({ items: [meeting("f", "Fallback", NOON)], nextSyncToken: "unused" }),
        () => jsonResponse({ items: [], nextSyncToken: "next" }),
      ]);

      const shown = await provider.getEvents(new AbortController().signal);
      expect(shown).toMatchObject({ source: "live", completeness: "complete" });
      expect(titles(shown)).toEqual(["Fallback"]);
      expect(stored).toEqual({ primary: "seed" });

      expect(titles(await provider.getEvents(new AbortController().signal))).toEqual(["Seeded"]);
      expect(kinds()).toEqual(["delta seed", twoDays, "delta seed"]);
    });

    it("drops the pair and seeds again when Google rejects the token", async () => {
      const { provider, stored } = await seeded([
        () => googleError(410, "fullSyncRequired"),
        () => jsonResponse({ items: [meeting("r", "Reseeded", NOON)], nextSyncToken: "fresh" }),
      ]);

      const result = await provider.getEvents(new AbortController().signal);

      expect(kinds()).toEqual(["delta seed", twoDays]);
      expect(titles(result)).toEqual(["Reseeded"]);
      expect(updateGoogleSyncToken).toHaveBeenCalledWith("primary", null, expect.any(Function));
      expect(stored).toEqual({ primary: "fresh" });
    });

    it("keeps the pair when the new token cannot be stored", async () => {
      const { provider, stored } = await seeded([
        () => jsonResponse({ items: [meeting("n", "New", NOON)], nextSyncToken: "lost" }),
        () => jsonResponse({ items: [meeting("n", "New", NOON)], nextSyncToken: "next" }),
      ]);
      updateGoogleSyncToken.mockRejectedValueOnce(new Error("disk full"));

      const unsaved = await provider.getEvents(new AbortController().signal);
      expect(titles(unsaved)).toEqual(["Seeded", "New"]);
      expect(isCalendarAutomationEligible(unsaved)).toBe(true);
      expect(stored).toEqual({ primary: "seed" });

      expect(titles(await provider.getEvents(new AbortController().signal))).toEqual([
        "Seeded",
        "New",
      ]);
      expect(kinds()).toEqual(["delta seed", "delta seed"]);
      expect(stored).toEqual({ primary: "next" });
    });
  });

  describe("requested fields", () => {
    const base = {
      kind: "calendar#event",
      etag: "etag",
      htmlLink: "https://www.google.com/calendar/event?eid=1",
      creator: { email: "creator@example.com" },
      organizer: { email: "organizer@example.com", displayName: "Organizer" },
      reminders: { useDefault: true },
      attachments: [{ fileUrl: "https://drive.google.com/file" }],
      status: "confirmed",
      start: { dateTime: "2026-07-27T15:00:00.000Z", timeZone: "UTC" },
      end: { dateTime: "2026-07-27T15:30:00.000Z", timeZone: "UTC" },
    };
    const invitees = Array.from({ length: 40 }, (_, index) => ({
      email: `person${index}@example.com`,
      displayName: `Person ${index}`,
      responseStatus: "accepted",
    }));
    const items = [
      { ...base, id: "timed", summary: "Timed", hangoutLink: "https://meet.google.com/aaa-bbbb-ccc" },
      {
        ...base,
        id: "all-day",
        summary: "All day",
        start: { date: "2026-07-28" },
        end: { date: "2026-07-29" },
      },
      { ...base, id: "cancelled", summary: "Cancelled", status: "cancelled" },
      {
        ...base,
        id: "declined",
        summary: "Declined",
        attendees: [...invitees, { email: "me@example.com", self: true, responseStatus: "declined" }],
      },
      {
        ...base,
        id: "accepted",
        summary: "Accepted",
        attendees: [...invitees, { email: "me@example.com", self: true, responseStatus: "accepted" }],
        conferenceData: {
          conferenceId: "1",
          conferenceSolution: { name: "Zoom", iconUri: "https://example.com/icon.png" },
          entryPoints: [{ entryPointType: "video", uri: "https://zoom.us/j/12345678901" }],
        },
      },
      { ...base, id: "place", summary: "Place", location: "https://meet.google.com/loc-meet-url" },
      {
        ...base,
        id: "described",
        summary: "Described",
        description: '<a href="https://zoom.us/j/11111111111">Join</a> the call',
      },
      { ...base, id: "untitled" },
    ];

    async function pollWith(trim: boolean): Promise<{ events: unknown; bytes: number }> {
      let bytes = 0;
      fetchMock.mockImplementation(async (url: string) => {
        const { pathname, searchParams } = new URL(url);
        const body = pathname.endsWith("/calendarList")
          ? {
              kind: "calendar#calendarList",
              items: [{ id: "primary", primary: true, summary: "Me", backgroundColor: "#fff" }],
            }
          : { kind: "calendar#events", summary: "Me", items, nextSyncToken: "token" };
        const sent = JSON.stringify(
          trim ? applyFields(body, searchParams.get("fields") ?? "") : body,
        );
        bytes += sent.length;
        return new Response(sent);
      });
      const provider = createGoogleCalendarProvider();
      await provider.disconnect?.();
      const result = await provider.getEvents(new AbortController().signal);
      expect(result).toMatchObject({ kind: "ok", source: "live", completeness: "complete" });
      return { events: result.kind === "ok" ? result.events : null, bytes };
    }

    it("maps the same meetings from the trimmed response as from the full one", async () => {
      ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
      const full = await pollWith(false);
      const trimmed = await pollWith(true);

      expect(trimmed.events).toEqual(full.events);
      expect(trimmed.events).toHaveLength(6);
      expect(trimmed.bytes).toBeLessThan(full.bytes / 2);
      for (const [url] of fetchMock.mock.calls) {
        expect(new URL(String(url)).searchParams.get("fields")).toMatch(/\bnextPageToken\b/);
      }
      expect(eventRequests(fetchMock)[0]?.searchParams.get("fields")).toMatch(/\bnextSyncToken\b/);
    });

    it.each([
      { shape: "an empty list", body: { items: [], nextSyncToken: "empty" } },
      { shape: "no list next to the sync token", body: { nextSyncToken: "empty" } },
    ])("accepts an empty calendar answered with $shape", async ({ body }) => {
      ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
      const stored = trackStoredTokens();
      serveCalendars(fetchMock, { primary: () => jsonResponse(body) });

      const result = await createGoogleCalendarProvider().getEvents(new AbortController().signal);

      expect(result).toMatchObject({ kind: "ok", source: "live", completeness: "complete" });
      expect(titles(result)).toEqual([]);
      expect(stored).toEqual({ primary: "empty" });
    });

    it.each([{}, { items: null, nextSyncToken: "t" }, { items: "none", nextSyncToken: "t" }, []])(
      "still treats %j as malformed",
      async (body) => {
        ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
        const stored = trackStoredTokens();
        serveCalendars(fetchMock, { primary: () => jsonResponse(body) });

        const result = await createGoogleCalendarProvider().getEvents(new AbortController().signal);

        expect(result.kind).toBe("err");
        expect(stored).toEqual({});
      },
    );
  });

  describe("several calendars at once", () => {
    const ids = ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"];
    /** Same start for every other calendar, so only list order can break the ties. */
    const eventsFor = (id: string): Response =>
      jsonResponse({
        items: [meeting(id, id, ids.indexOf(id) % 2 === 0 ? NOON : new Date(2026, 6, 27, 9).toISOString())],
        nextSyncToken: `${id}-token`,
      });

    beforeEach(() => {
      ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
    });

    it("opens four requests at most and merges in calendar-list order", async () => {
      const stored = trackStoredTokens();
      serveCalendars(fetchMock, Object.fromEntries(ids.map((id) => [id, () => eventsFor(id)])));
      const inOrder = await createGoogleCalendarProvider().getEvents(new AbortController().signal);
      await createGoogleCalendarProvider().disconnect?.();
      for (const id of ids) delete stored[id];

      const gates = new Map(ids.map((id) => [id, { started: deferred<void>(), go: deferred<void>() }]));
      let open = 0;
      let mostOpen = 0;
      serveCalendars(
        fetchMock,
        Object.fromEntries(
          ids.map((id) => [
            id,
            async () => {
              open++;
              mostOpen = Math.max(mostOpen, open);
              gates.get(id)?.started.resolve();
              await gates.get(id)?.go.promise;
              open--;
              return eventsFor(id);
            },
          ]),
        ),
      );
      const pending = createGoogleCalendarProvider().getEvents(new AbortController().signal);
      for (const id of ["c4", "c3", "c2", "c1", "c8", "c7", "c6", "c5"]) {
        await gates.get(id)?.started.promise;
        gates.get(id)?.go.resolve();
      }
      const reversed = await pending;

      expect(mostOpen).toBe(4);
      expect(titles(reversed)).toEqual(["c2", "c4", "c6", "c8", "c1", "c3", "c5", "c7"]);
      expect(titles(reversed)).toEqual(titles(inOrder));
      expect(reversed).toMatchObject({ source: "live", completeness: "complete" });
      expect(stored).toEqual(Object.fromEntries(ids.map((id) => [id, `${id}-token`])));
    });

    it("stops the others on a 401, then refreshes and retries once", async () => {
      trackStoredTokens();
      let waiting = 0;
      let openAtRefresh = -1;
      const bothWaiting = deferred<void>();
      refreshGoogleAccessToken.mockImplementation(async () => {
        openAtRefresh = waiting;
        return { kind: "ok", tokens: { ...tokens, accessToken: "new-access" }, didRefresh: true };
      });
      const oldToken = (init?: RequestInit): boolean =>
        new Headers(init?.headers).get("Authorization") === "Bearer access";
      const reply =
        (id: string): Reply =>
        async (_params, init) => {
          if (!oldToken(init) || id === "c1") return eventsFor(id);
          if (id === "c2") {
            await bothWaiting.promise;
            return new Response("", { status: 401 });
          }
          waiting++;
          if (waiting === 2) bothWaiting.resolve();
          return untilAborted(init).finally(() => waiting--);
        };
      serveCalendars(
        fetchMock,
        Object.fromEntries(ids.slice(0, 6).map((id) => [id, reply(id)])),
      );
      // c5 takes the place c1 leaves, so hold it as well.
      const result = await createGoogleCalendarProvider().getEvents(new AbortController().signal);

      expect(openAtRefresh).toBe(0);
      expect(refreshGoogleAccessToken).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ source: "live", completeness: "complete" });
      expect(titles(result)).toHaveLength(6);
      expect(clearGoogleTokens).not.toHaveBeenCalled();
      const firstPass = fetchMock.mock.calls.filter(([, init]) => oldToken(init));
      expect(firstPass.some(([url]) => calendarOf(String(url)) === "c6")).toBe(false);
    });

    it("starts no further calendar once Google throttles one", async () => {
      const stored = trackStoredTokens();
      let throttle = false;
      const others = deferred<void>();
      serveCalendars(
        fetchMock,
        Object.fromEntries(
          ids.map((id) => [
            id,
            async (params: URLSearchParams) => {
              if (!throttle) return eventsFor(id);
              if (id !== "c1") {
                await others.promise;
                return jsonResponse({ items: [], nextSyncToken: `${id}-${params.get("syncToken")}` });
              }
              // Let the open requests answer only after the refusal has been read.
              setTimeout(() => others.resolve(), 0);
              return googleError(403, "userRateLimitExceeded");
            },
          ]),
        ),
      );
      const provider = createGoogleCalendarProvider();
      await provider.getEvents(new AbortController().signal);
      saveOfflineCache.mockClear();
      fetchMock.mockClear();

      throttle = true;
      const result = await provider.getEvents(new AbortController().signal);

      expect(result).toMatchObject({ kind: "ok", source: "live", completeness: "partial" });
      expect(titles(result)).toEqual(["c2", "c4", "c3"]);
      expect(eventRequests(fetchMock).map((url) => calendarOf(url.toString()))).toEqual([
        "c1",
        "c2",
        "c3",
        "c4",
      ]);
      expect(stored["c1"]).toBe("c1-token");
      expect(saveOfflineCache).not.toHaveBeenCalled();

      throttle = false;
      fetchMock.mockClear();
      await provider.getEvents(new AbortController().signal, "user");
      expect(eventRequests(fetchMock, "c1")[0]?.searchParams.get("syncToken")).toBe("c1-token");
    });

    it("commits nothing when cancelled with four requests open", async () => {
      const stored = trackStoredTokens();
      const upstream = new AbortController();
      let open = 0;
      const allOpen = deferred<void>();
      const hold: Reply = (_params, init) => {
        open++;
        if (open === 4) allOpen.resolve();
        return untilAborted(init);
      };
      serveCalendars(fetchMock, Object.fromEntries(ids.map((id) => [id, hold])));
      const lines = captureLog();

      const pending = createGoogleCalendarProvider().getEvents(upstream.signal);
      await allOpen.promise;
      upstream.abort();
      const result = await pending;

      expect(result.kind).toBe("err");
      expect(eventRequests(fetchMock)).toHaveLength(4);
      expect(stored).toEqual({});
      expect(saveOfflineCache).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });
  });

  describe("on the real account files", () => {
    type TokenStore = typeof import("../../src/main/calendar/auth/google-token-store.js");
    type SyncStore = typeof import("../../src/main/calendar/auth/google-sync-tokens.js");
    type CacheStore = typeof import("../../src/main/calendar/offline-cache.js");
    type OAuth = typeof import("../../src/main/calendar/auth/google-oauth.js");
    const { email: _email, ...credential } = tokens;
    const first = { ...credential, email: "first@example.com" };
    const second = {
      ...credential,
      accessToken: "second-access",
      refreshToken: "second-refresh",
      email: "second@example.com",
    };
    let store: TokenStore;

    beforeEach(async () => {
      disk.userData = await mkdtemp(join(tmpdir(), "gogmeet-account-"));
      store = await vi.importActual<TokenStore>(
        "../../src/main/calendar/auth/google-token-store.js",
      );
      const sync = await vi.importActual<SyncStore>(
        "../../src/main/calendar/auth/google-sync-tokens.js",
      );
      const cache = await vi.importActual<CacheStore>("../../src/main/calendar/offline-cache.js");
      const oauth = await vi.importActual<OAuth>("../../src/main/calendar/auth/google-oauth.js");
      loadGoogleTokens.mockImplementation(store.loadGoogleTokens);
      loadGoogleTokensResult.mockImplementation(store.loadGoogleTokensResult);
      saveGoogleTokens.mockImplementation(store.saveGoogleTokens);
      saveGoogleTokensIfCurrent.mockImplementation(store.saveGoogleTokensIfCurrent);
      clearGoogleTokens.mockImplementation(store.clearGoogleTokens);
      clearGoogleTokensIfCurrent.mockImplementation(store.clearGoogleTokensIfCurrent);
      loadGoogleSyncTokens.mockImplementation(sync.loadGoogleSyncTokens);
      updateGoogleSyncToken.mockImplementation(sync.updateGoogleSyncToken);
      clearAllGoogleSyncTokens.mockImplementation(sync.clearAllGoogleSyncTokens);
      loadOfflineCache.mockImplementation(cache.loadOfflineCache);
      saveOfflineCache.mockImplementation(cache.saveOfflineCache);
      clearOfflineCache.mockImplementation(cache.clearOfflineCache);
      ensureFreshGoogleAccessToken.mockImplementation(oauth.ensureFreshGoogleAccessToken);
      refreshGoogleAccessToken.mockImplementation(oauth.refreshGoogleAccessToken);
      abortGoogleTokenRefreshLifecycle.mockImplementation(oauth.abortGoogleTokenRefreshLifecycle);
      await createGoogleCalendarProvider().disconnect?.();
    });

    afterEach(async () => {
      disk.hook.at = undefined;
      disk.held.clear();
      vi.restoreAllMocks();
      await rm(disk.userData, { recursive: true, force: true });
    });

    /** Names of the stored files, without their folders. */
    async function files(): Promise<string[]> {
      const entries = await readdir(disk.userData, { recursive: true, withFileTypes: true });
      return entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
    }

    describe("sync tokens", () => {
      const calendars = ["primary", "work", "team"];
      const queries: string[] = [];

      /** Seeds three calendars, then answers every delta with the next token from `next`. */
      async function seeded(next: (id: string, token: string) => string) {
        await store.saveGoogleTokens(first);
        queries.length = 0;
        fetchMock.mockImplementation(async (url: string) => {
          if (url.includes("calendarList")) {
            return jsonResponse({ items: calendars.map((id) => ({ id, selected: true })) });
          }
          const { pathname, searchParams } = new URL(url);
          const id = pathname.split("/").at(-2) ?? "";
          const token = searchParams.get("syncToken");
          queries.push(`${id} ${token ?? "window"}`);
          return token === null
            ? jsonResponse({ items: [meeting(id, id, NOON)], nextSyncToken: `${id}-1` })
            : jsonResponse({ items: [], nextSyncToken: next(id, token) });
        });
        const provider = createGoogleCalendarProvider();
        const poll = () => provider.getEvents(new AbortController().signal);
        expect(titles(await poll())).toEqual(calendars);
        queries.length = 0;
        return poll;
      }

      it("reads the file once and writes nothing when no token changed", async () => {
        const poll = await seeded((_id, token) => token);
        const steps: string[] = [];
        disk.hook.at = (step, path) => void steps.push(`${step} ${basename(path)}`);

        expect(titles(await poll())).toEqual(calendars);

        expect(queries).toEqual(calendars.map((id) => `${id} ${id}-1`));
        expect(steps.filter((step) => step.includes("google-sync"))).toEqual([
          "read google-sync.enc",
        ]);
      });

      it("shows complete meetings when tokens cannot be stored, then repeats the delta", async () => {
        const poll = await seeded((id) => `${id}-2`);
        const lines = captureLog();
        disk.hook.at = (step, path) => {
          if (step === "write" && path.includes("google-sync")) throw fsError("ENOSPC");
        };

        const unsaved = await poll();

        expect(titles(unsaved)).toEqual(calendars);
        expect(isCalendarAutomationEligible(unsaved)).toBe(true);
        const failure = "file-write-failed part=sync-tokens error=Error code=ENOSPC message=[redacted]";
        expect(lines).toEqual([`[warn] (calendar) ${failure}`]);
        disk.hook.at = undefined;
        await poll();
        expect(lines[1]).toContain("(calendar) file-write-failure-ended part=sync-tokens");
        await poll();
        const sent = (n: number) => calendars.map((id) => `${id} ${id}-${n}`);
        expect(queries).toEqual([...sent(1), ...sent(1), ...sent(2)]);
      });

      it("keeps the other calendars' tokens when the file cannot be read for one poll", async () => {
        const poll = await seeded((_id, token) => token);
        disk.hook.at = (step, path) => {
          if (step === "read" && path.endsWith("google-sync.enc")) throw fsError("EIO");
        };

        expect(isCalendarAutomationEligible(await poll())).toBe(true);
        disk.hook.at = undefined;
        await poll();

        expect(queries).toEqual([
          ...calendars.map((id) => `${id} window`),
          ...calendars.map((id) => `${id} ${id}-1`),
        ]);
      });
    });

    describe("disconnect", () => {
      const everyFile = ["calendar-cache.enc", "google-sync.enc", "google.enc"];
      let provider: ReturnType<typeof createGoogleCalendarProvider>;
      const poll = () => provider.getEvents(new AbortController().signal);

      /** One finished poll of the first account, so all three files exist. */
      beforeEach(async () => {
        provider = createGoogleCalendarProvider();
        await store.saveGoogleTokens(first);
        fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
          const own = new Headers(init?.headers).get("Authorization") === "Bearer access";
          return url.includes("calendarList")
            ? jsonResponse({ items: [{ id: "primary", primary: true }] })
            : jsonResponse({
                items: [meeting("m", own ? "First" : "Second", NOON)],
                nextSyncToken: "secret-sync-token",
              });
        });
        expect(titles(await poll())).toEqual(["First"]);
        expect(await files()).toEqual(everyFile);
        fetchMock.mockClear();
      });

      const signInLeft = "Disconnected only until restart: the saved sign-in could not be deleted.";
      const dataLeft = "Disconnected, but some saved calendar data could not be deleted.";

      it.each([
        [["google.enc"], signInLeft],
        [["google-sync.enc"], dataLeft],
        [["calendar-cache.enc"], dataLeft],
        [everyFile, signInLeft],
      ])("deletes what it can while %s is held, reports it and lets a retry finish", async (held, text) => {
        for (const name of held) disk.held.add(name);
        const lines = captureLog();

        const failure = await provider.disconnect?.().catch((error: unknown) => error);

        expect(failure).toEqual(new Error(text));
        expect(text.length).toBeLessThanOrEqual(80);
        expect(await files()).toEqual(held);
        const parts = { "google.enc": "sign-in", "google-sync.enc": "sync-tokens", "calendar-cache.enc": "offline-cache" };
        expect(lines.toSorted()).toEqual(
          held
            .map((name) => parts[name as keyof typeof parts])
            .map((part) => `[warn] (calendar) file-removal-failed part=${part} error=Error code=EBUSY message=[redacted]`)
            .toSorted(),
        );

        // The failure is over: polls run again, and none of them uses what was left behind.
        for (const _poll of [1, 2]) {
          expect(await poll()).toMatchObject({
            kind: "err",
            code: "permission-denied",
            error: expect.stringContaining("Connect Google Calendar"),
          });
        }
        expect(fetchMock).not.toHaveBeenCalled();
        expect(await provider.getPermissionStatus()).toBe("not-determined");
        expect(await provider.getAccountLabel?.()).toBeNull();

        disk.held.clear();
        await provider.disconnect?.();
        expect(await files()).toEqual([]);
      });

      it("lets a new sign-in replace what was left behind", async () => {
        for (const name of everyFile) disk.held.add(name);
        await expect(provider.disconnect?.()).rejects.toThrow(signInLeft);
        runGooglePkceLogin.mockImplementation(async () => {
          await store.saveGoogleTokens(second);
          return "granted";
        });

        expect(await provider.requestPermission()).toBe("granted");
        // Google is away before the first poll: the old account's meetings must not come back.
        fetchMock.mockRejectedValueOnce(new TypeError("net::ERR_INTERNET_DISCONNECTED"));
        expect(await poll()).toMatchObject({ kind: "err", code: "runtime" });

        const result = await poll();
        expect(titles(result)).toEqual(["Second"]);
        expect(isCalendarAutomationEligible(result)).toBe(true);
        expect(await provider.getAccountLabel?.()).toBe(second.email);
      });

      it("does not let a refresh that was under way bring a left-behind sign-in back", async () => {
        disk.held.add("google.enc");
        const stale = await store.loadGoogleTokens();
        if (!stale) throw new Error("Expected the first sign-in");
        await expect(provider.disconnect?.()).rejects.toThrow(signInLeft);

        const renewed = { ...stale, accessToken: "renewed" };
        expect(await store.saveGoogleTokensIfCurrent(stale, renewed)).toBe(false);
        expect(await store.loadGoogleTokens()).toBeNull();
      });
    });

    describe("a second 401", () => {
      /** Google rejects the first account's tokens and answers the second account. */
      function rejectFirstAccount(retry: () => Response | Promise<Response>): { refreshes: number } {
        const seen = { refreshes: 0 };
        fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
          if (url.startsWith("https://oauth2.googleapis.com/token")) {
            seen.refreshes++;
            return jsonResponse({ access_token: "renewed", expires_in: 3600 });
          }
          const bearer = new Headers(init?.headers).get("Authorization");
          if (bearer === "Bearer access") return new Response("", { status: 401 });
          if (bearer === "Bearer renewed") return retry();
          return url.includes("calendarList")
            ? jsonResponse({ items: [{ id: "primary", primary: true }] })
            : jsonResponse({ items: [meeting("s", "Second", NOON)], nextSyncToken: "s1" });
        });
        return seen;
      }
      const rejected = (): Response => new Response("", { status: 401 });

      it("keeps a sign-in that was saved while the old poll was waiting", async () => {
        await store.saveGoogleTokens(first);
        const waiting = deferred<void>();
        const reply = deferred<Response>();
        const seen = rejectFirstAccount(() => {
          waiting.resolve();
          return reply.promise;
        });
        const provider = createGoogleCalendarProvider();
        const old = provider.getEvents(new AbortController().signal);
        await waiting.promise;

        await store.saveGoogleTokens(second);
        reply.resolve(rejected());

        expect(await old).toMatchObject({ kind: "err", code: "permission-denied" });
        expect(await store.loadGoogleTokens()).toEqual(second);
        expect(seen.refreshes).toBe(1);

        const next = await provider.getEvents(new AbortController().signal);
        expect(titles(next)).toEqual(["Second"]);
        expect(isCalendarAutomationEligible(next)).toBe(true);
        expect(seen.refreshes).toBe(1);
      });

      it("deletes the sign-in that was rejected twice", async () => {
        await store.saveGoogleTokens(first);
        rejectFirstAccount(rejected);

        const result = await createGoogleCalendarProvider().getEvents(new AbortController().signal);

        expect(result).toMatchObject({ kind: "err", code: "permission-denied" });
        expect(await files()).toEqual([]);
      });

      it("deletes nothing for a poll that a newer one has replaced", async () => {
        await store.saveGoogleTokens(first);
        const waiting = deferred<void>();
        const reply = deferred<Response>();
        let retries = 0;
        rejectFirstAccount(() => {
          retries++;
          if (retries > 1) return jsonResponse({ items: [] });
          waiting.resolve();
          return reply.promise;
        });
        const provider = createGoogleCalendarProvider();
        const old = provider.getEvents(new AbortController().signal);
        await waiting.promise;
        await provider.getEvents(new AbortController().signal);

        reply.resolve(rejected());
        await old;

        expect(await store.loadGoogleTokens()).toMatchObject({ accessToken: "renewed" });
      });

      it("still asks to reconnect when the file cannot be deleted", async () => {
        await store.saveGoogleTokens(first);
        rejectFirstAccount(rejected);
        disk.held.add("google.enc");
        const lines = captureLog();

        const result = await createGoogleCalendarProvider().getEvents(new AbortController().signal);

        expect(result).toMatchObject({ kind: "err", code: "permission-denied" });
        expect(JSON.stringify(result)).not.toContain(disk.userData);
        expect(lines).toContain(
          "[warn] (calendar) file-removal-failed part=sign-in error=Error code=EBUSY message=[redacted]",
        );
        expect(lines.at(-1)).toBe("[warn] (calendar) events-failed reason=invalidated");
      });
    });
  });

  describe("back-off after throttling", () => {
    const MINUTE = 60_000;
    const throttled = (): Response => new Response("{}", { status: 429 });
    const poll = (
      provider: ReturnType<typeof createGoogleCalendarProvider>,
      reason?: "user" | "background",
    ): Promise<CalendarResult> => provider.getEvents(new AbortController().signal, reason);
    const wait = (ms: number): void => {
      vi.setSystemTime(Date.now() + ms);
    };

    beforeEach(() => {
      ensureFreshGoogleAccessToken.mockResolvedValue(tokens);
      loadOfflineCache.mockResolvedValue(offlineCache());
      fetchMock.mockImplementation(async () => throttled());
    });

    /** Poll just before and just after `ms`; only the second one may reach Google. */
    async function expectSilenceFor(
      provider: ReturnType<typeof createGoogleCalendarProvider>,
      ms: number,
    ): Promise<void> {
      fetchMock.mockClear();
      ensureFreshGoogleAccessToken.mockClear();
      wait(ms - 1);
      const waiting = await poll(provider);
      expect(waiting).toMatchObject({ source: "offline-cache", cachedAt: CACHED_AT });
      expect(isCalendarAutomationEligible(waiting)).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(ensureFreshGoogleAccessToken).not.toHaveBeenCalled();
      wait(1);
      await poll(provider);
      expect(fetchMock).toHaveBeenCalled();
    }

    it("waits longer after every throttled poll, up to the cap", async () => {
      const provider = createGoogleCalendarProvider(() => 0.5);
      await poll(provider);
      for (const minutes of [3, 6, 12, 24, 24]) await expectSilenceFor(provider, minutes * MINUTE);
      const topOfRange = createGoogleCalendarProvider(() => 0.999_999);
      wait(24 * MINUTE);
      await poll(topOfRange);
      wait(GOOGLE_MAX_BACKOFF_MS);
      fetchMock.mockClear();
      await poll(topOfRange);
      expect(fetchMock).toHaveBeenCalled();
    });

    it("reports a network error during the wait when there is no cache", async () => {
      loadOfflineCache.mockResolvedValue(null);
      const provider = createGoogleCalendarProvider(() => 0);
      await poll(provider);
      fetchMock.mockClear();
      const waiting = await poll(provider);
      expect(waiting).toMatchObject({ kind: "err", code: "runtime" });
      expect(waiting.kind === "err" ? waiting.error : "").toMatch(/network error/i);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("honours a longer Retry-After", async () => {
      fetchMock.mockImplementation(async () =>
        googleError(403, "rateLimitExceeded", { "Retry-After": "1200" }),
      );
      const provider = createGoogleCalendarProvider(() => 0);
      await poll(provider);
      await expectSilenceFor(provider, 20 * MINUTE);
    });

    it("backs off when the token endpoint throttles", async () => {
      ensureFreshGoogleAccessToken.mockResolvedValue({ kind: "transient", reason: "rate-limit" });
      const provider = createGoogleCalendarProvider(() => 0);
      await poll(provider);
      ensureFreshGoogleAccessToken.mockClear();
      await poll(provider);
      expect(ensureFreshGoogleAccessToken).not.toHaveBeenCalled();
    });

    it("lets a user refresh through once and counts its result", async () => {
      const provider = createGoogleCalendarProvider(() => 0.5);
      await poll(provider);
      fetchMock.mockClear();

      wait(MINUTE);
      await poll(provider, "user");
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await expectSilenceFor(provider, 6 * MINUTE);
    });

    it.each([
      {
        name: "a successful poll",
        reset: async (provider: ReturnType<typeof createGoogleCalendarProvider>) => {
          serveCalendars(fetchMock, { primary: () => jsonResponse({ items: [] }) });
          await poll(provider, "user");
        },
      },
      {
        name: "a disconnect",
        reset: async (provider: ReturnType<typeof createGoogleCalendarProvider>) =>
          provider.disconnect?.(),
      },
      {
        name: "a new sign-in",
        reset: async (provider: ReturnType<typeof createGoogleCalendarProvider>) => {
          runGooglePkceLogin.mockResolvedValue("granted");
          await provider.requestPermission();
        },
      },
    ])("starts over after $name", async ({ reset }) => {
      const provider = createGoogleCalendarProvider(() => 0.5);
      await poll(provider);
      wait(MINUTE);
      await poll(provider, "user");

      await reset(provider);

      fetchMock.mockReset().mockImplementation(async () => throttled());
      await poll(provider);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await expectSilenceFor(provider, 3 * MINUTE);
    });
  });
});