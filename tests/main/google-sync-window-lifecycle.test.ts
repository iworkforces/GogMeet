import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CalendarResult } from "../../src/domain/entities/calendar-result.js";
import { meeting, response } from "./google-sync-fixtures.js";

const mocks = vi.hoisted(() => ({
  ensureFreshGoogleAccessToken: vi.fn(),
  refreshGoogleAccessToken: vi.fn(),
  abortGoogleTokenRefreshLifecycle: vi.fn(),
  loadGoogleSyncTokens: vi.fn(),
  saveGoogleSyncTokens: vi.fn(),
  updateGoogleSyncToken: vi.fn(),
  clearGoogleSyncToken: vi.fn(),
  clearAllGoogleSyncTokens: vi.fn(),
  clearGoogleTokens: vi.fn(),
  loadOfflineCache: vi.fn(),
  saveOfflineCache: vi.fn(),
  clearOfflineCache: vi.fn(),
}));

vi.mock("../../src/main/calendar/auth/google-oauth.js", () => ({
  ensureFreshGoogleAccessToken: mocks.ensureFreshGoogleAccessToken,
  refreshGoogleAccessToken: mocks.refreshGoogleAccessToken,
  abortGoogleTokenRefreshLifecycle: mocks.abortGoogleTokenRefreshLifecycle,
}));
vi.mock("../../src/main/calendar/auth/google-token-store.js", () => ({
  clearGoogleTokens: mocks.clearGoogleTokens,
}));
vi.mock("../../src/main/calendar/auth/google-sync-tokens.js", () => ({
  loadGoogleSyncTokens: mocks.loadGoogleSyncTokens,
  saveGoogleSyncTokens: mocks.saveGoogleSyncTokens,
  updateGoogleSyncToken: mocks.updateGoogleSyncToken,
  clearGoogleSyncToken: mocks.clearGoogleSyncToken,
  clearAllGoogleSyncTokens: mocks.clearAllGoogleSyncTokens,
}));
vi.mock("../../src/main/calendar/offline-cache.js", () => ({
  loadOfflineCache: mocks.loadOfflineCache,
  saveOfflineCache: mocks.saveOfflineCache,
  clearOfflineCache: mocks.clearOfflineCache,
}));

import { createGoogleCalendarProvider } from "../../src/main/calendar/providers/google-calendar.js";

const provider = createGoogleCalendarProvider();
const signal = new AbortController().signal;
let stored: Record<string, string>;
let fetchMock: ReturnType<typeof vi.fn>;
let originalTimezone: string | undefined;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-03-08T04:59:00.000Z"));
  originalTimezone = process.env.TZ;
  process.env.TZ = "America/New_York";
  vi.resetAllMocks();
  mocks.clearGoogleTokens.mockResolvedValue(undefined);
  mocks.clearAllGoogleSyncTokens.mockImplementation(async () => {
    stored = {};
  });
  mocks.clearOfflineCache.mockResolvedValue(undefined);
  await provider.disconnect?.();
  stored = {};
  mocks.loadGoogleSyncTokens.mockImplementation(async () => ({ ...stored }));
  mocks.saveGoogleSyncTokens.mockImplementation(async (next: Record<string, string>) => {
    stored = { ...next };
  });
  mocks.updateGoogleSyncToken.mockImplementation(
    async (id: string, token: string | null, isCurrent?: () => boolean) => {
      if (isCurrent?.() === false) return false;
      if (token === null) delete stored[id];
      else stored[id] = token;
      return true;
    },
  );
  mocks.clearGoogleSyncToken.mockImplementation(async (id: string) => {
    delete stored[id];
  });
  mocks.ensureFreshGoogleAccessToken.mockResolvedValue({
    accessToken: "access",
    email: "user@example.com",
  });
  mocks.loadOfflineCache.mockResolvedValue(null);
  mocks.saveOfflineCache.mockResolvedValue(undefined);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  if (originalTimezone === undefined) delete process.env.TZ;
  else process.env.TZ = originalTimezone;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function requests(calendarId?: string): URL[] {
  return fetchMock.mock.calls
    .map((call: unknown[]) => new URL(String(call[0])))
    .filter((url: URL) => url.pathname.endsWith("/events"))
    .filter((url: URL) => calendarId === undefined || url.pathname.includes(`/${calendarId}/`));
}

/** The query a delta must share with its seed: all but the bounds, the cursor and the page. */
function sharedQuery(url: URL): Record<string, string> {
  const { timeMin, timeMax, syncToken, pageToken, ...shared } = Object.fromEntries(
    url.searchParams,
  );
  return shared;
}

function expectSeed(url: URL | undefined, timeMin: string, timeMax: string): void {
  expect(url?.searchParams.get("singleEvents")).toBe("true");
  expect(url?.searchParams.get("timeMin")).toBe(timeMin);
  expect(url?.searchParams.get("timeMax")).toBe(timeMax);
  expect(url?.searchParams.has("orderBy")).toBe(false);
  expect(url?.searchParams.has("syncToken")).toBe(false);
}

function titles(result: CalendarResult): string[] {
  return result.kind === "ok" ? result.events.map((event) => event.title) : [];
}
describe("Google sync window", () => {
  it("seeds the new local-day window instead of advancing an old paired token", async () => {
    // Given a snapshot of the old window whose last page issues a valid token.
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("calendarList")
        ? response({ items: [{ id: "primary", primary: true }] })
        : response({
            items: [meeting("old", "Old", "2026-03-07T16:00:00.000Z")],
            nextSyncToken: "old-day",
          }),
    );
    const seed = await provider.getEvents(signal);
    expect(seed.kind === "ok" ? seed.events.map((event) => event.title) : []).toEqual(["Old"]);
    fetchMock.mockClear();
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("calendarList")
        ? response({ items: [{ id: "primary", primary: true }] })
        : response({
            items: [
              meeting("old", "Old", "2026-03-07T16:00:00.000Z"),
              meeting("new", "New", "2026-03-09T16:00:00.000Z"),
            ],
            nextSyncToken: "new-day",
          }),
    );

    // When local midnight moves the two-day window across the DST boundary.
    vi.setSystemTime(new Date("2026-03-08T05:01:00.000Z"));
    const result = await provider.getEvents(signal);

    // Then a new seed asks for exactly the entered two days, one of them 23 hours long.
    expectSeed(requests()[0], "2026-03-08T05:00:00.000Z", "2026-03-10T04:00:00.000Z");
    expect(result.kind === "ok" ? result.events.map((event) => event.title) : []).toEqual(["New"]);
    expect(stored["primary"]).toBe("new-day");
  });

  it("seeds again when timezone changes the bounds without changing the instant", async () => {
    // Given a full snapshot with a terminal cursor and an event in the eastern window.
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("calendarList")
        ? response({ items: [{ id: "primary", primary: true }] })
        : response({
            items: [meeting("east", "East", "2026-03-07T06:00:00.000Z")],
            nextSyncToken: "east-token",
          }),
    );
    const seed = await provider.getEvents(signal);
    expect(seed.kind === "ok" ? seed.events.map((event) => event.title) : []).toEqual(["East"]);
    fetchMock.mockClear();
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("calendarList")
        ? response({ items: [{ id: "primary", primary: true }] })
        : response({
            items: [
              meeting("east", "East", "2026-03-07T06:00:00.000Z"),
              meeting("west", "West", "2026-03-09T06:00:00.000Z"),
            ],
            nextSyncToken: "west-token",
          }),
    );

    // When the local timezone changes at the same instant.
    process.env.TZ = "America/Los_Angeles";
    const result = await provider.getEvents(signal);

    // Then a new seed asks for the western two days.
    expectSeed(requests()[0], "2026-03-07T08:00:00.000Z", "2026-03-09T07:00:00.000Z");
    expect(result.kind === "ok" ? result.events.map((event) => event.title) : []).toEqual(["West"]);
  });

  it("advances a valid empty seed within unchanged bounds", async () => {
    // Given an empty snapshot with a genuine terminal cursor.
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("calendarList")
        ? response({ items: [{ id: "primary", primary: true }] })
        : response({ items: [], nextSyncToken: "empty-token" }),
    );
    const seed = await provider.getEvents(signal);
    expect(seed.kind).toBe("ok");
    expect(stored["primary"]).toBe("empty-token");
    const seedRequest = requests()[0];
    fetchMock.mockClear();

    // When another poll occurs before the window changes.
    await provider.getEvents(signal);

    // Then emptiness does not invalidate an otherwise paired cursor.
    expect(requests()[0]?.searchParams.get("syncToken")).toBe("empty-token");
    expect(requests()[0]?.searchParams.has("timeMin")).toBe(false);
    expect(requests()[0]?.searchParams.has("timeMax")).toBe(false);
    expect(requests()[0]?.searchParams.has("orderBy")).toBe(false);
    expect(sharedQuery(requests()[0]!)).toEqual(sharedQuery(seedRequest!));
  });

  it("repeats the bounds and every other parameter on each seed page", async () => {
    // Given a seed that takes two pages, the first with a token that must not be used.
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList"))
        return response({ items: [{ id: "primary", primary: true }] });
      return new URL(url).searchParams.has("pageToken")
        ? response({ items: [meeting("b", "B", "2026-03-08T01:00:00.000Z")], nextSyncToken: "end" })
        : response({
            items: [meeting("a", "A", "2026-03-08T00:00:00.000Z")],
            nextPageToken: "page-2",
            nextSyncToken: "premature",
          });
    });

    // When the calendar is seeded.
    const result = await provider.getEvents(signal);

    // Then both pages ask the same question and only the last token is stored.
    expect(requests()).toHaveLength(2);
    for (const url of requests()) {
      expectSeed(url, "2026-03-07T05:00:00.000Z", "2026-03-09T04:00:00.000Z");
      expect(sharedQuery(url)).toEqual(sharedQuery(requests()[0]!));
    }
    expect(requests().map((url) => url.searchParams.get("pageToken"))).toEqual([null, "page-2"]);
    expect(titles(result)).toEqual(["A", "B"]);
    expect(stored).toEqual({ primary: "end" });
  });

  it("stores no token from a seed that stays unfinished", async () => {
    // Given a page chain that never ends.
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("calendarList")
        ? response({ items: [{ id: "primary", primary: true }] })
        : response({
            items: [meeting("a", "A", "2026-03-08T00:00:00.000Z")],
            nextPageToken: "more",
            nextSyncToken: "premature",
          }),
    );

    // When it reaches the page limit.
    const result = await provider.getEvents(signal);

    // Then nothing is published or stored, and no second download starts.
    expect(result.kind).toBe("err");
    expect(requests()).toHaveLength(50);
    expect(stored).toEqual({});
  });

  it("seeds a calendar with decades of history in one request and earns a token", async () => {
    // Given forty years of daily meetings, served the way events.list applies its bounds.
    const DAY = 24 * 60 * 60_000;
    const first = new Date("1986-03-20T16:00:00.000Z").getTime();
    const history = Array.from({ length: 40 * 365 }, (_, day) =>
      meeting(`d${day}`, `Day ${day}`, new Date(first + day * DAY).toISOString()),
    );
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList"))
        return response({ items: [{ id: "primary", primary: true }] });
      const { searchParams } = new URL(url);
      const min = new Date(searchParams.get("timeMin") ?? 0).getTime();
      const max = new Date(searchParams.get("timeMax") ?? "9999-01-01").getTime();
      const matches = history.filter((_, day) => {
        const start = first + day * DAY;
        return start + 30 * 60_000 > min && start < max;
      });
      const offset = Number(searchParams.get("pageToken") ?? 0);
      const end = offset + Number(searchParams.get("maxResults"));
      return response({
        items: matches.slice(offset, end),
        ...(end < matches.length ? { nextPageToken: String(end) } : { nextSyncToken: "earned" }),
      });
    });

    // When it is polled for the first time.
    const result = await provider.getEvents(signal);

    // Then the two shown days take one request and leave a token behind.
    expect(requests()).toHaveLength(1);
    expect(titles(result)).toHaveLength(2);
    expect(stored).toEqual({ primary: "earned" });
  });
});
describe("Google delta traversal", () => {
  let seedQuery: Record<string, string>;

  beforeEach(async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("calendarList")
        ? response({ items: [{ id: "primary", primary: true }] })
        : response({ items: [meeting("seed", "Seed")], nextSyncToken: "seed-token" }),
    );
    await provider.getEvents(signal);
    expect(stored["primary"]).toBe("seed-token");
    seedQuery = sharedQuery(requests()[0]!);
    fetchMock.mockClear();
  });

  it("carries the original sync token and invariant parameters on every page, committing only the terminal token", async () => {
    // Given a two-page delta, with a nonterminal token that must not be committed.
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("calendarList"))
        return response({ items: [{ id: "primary", primary: true }] });
      return new URL(url).searchParams.has("pageToken")
        ? response({ items: [meeting("last", "Last")], nextSyncToken: "terminal" })
        : response({
            items: [meeting("first", "First")],
            nextPageToken: "page-2",
            nextSyncToken: "premature",
          });
    });

    // When the delta is traversed.
    const result = await provider.getEvents(signal);

    // Then both pages use the same sync configuration, and only the final token persists.
    expect(requests()).toHaveLength(2);
    for (const [index, url] of requests().entries()) {
      expect(url.searchParams.get("syncToken")).toBe("seed-token");
      expect(url.searchParams.get("pageToken")).toBe(index === 0 ? null : "page-2");
      expect(url.searchParams.get("singleEvents")).toBe("true");
      expect(url.searchParams.has("conferenceDataVersion")).toBe(false);
      expect(url.searchParams.get("fields")).toMatch(/nextSyncToken/);
      expect(sharedQuery(url)).toEqual(seedQuery);
      expect(url.searchParams.get("maxResults")).toBe("250");
      expect(url.searchParams.has("timeMin")).toBe(false);
      expect(url.searchParams.has("timeMax")).toBe(false);
      expect(url.searchParams.has("orderBy")).toBe(false);
    }
    expect(result.kind === "ok" ? result.events.map((event) => event.title).sort() : []).toEqual([
      "First",
      "Last",
      "Seed",
    ]);
    expect(stored["primary"]).toBe("terminal");
    expect(
      mocks.updateGoogleSyncToken.mock.calls.filter((call: unknown[]) => call[1] === "premature"),
    ).toHaveLength(0);
  });

  it.each([{}, { items: null }, { items: "not an array" }])(
    "discards a delta with malformed items %j rather than publishing a partial batch",
    async (malformed) => {
      // Given a first page with a deletion and a malformed second page.
      fetchMock.mockImplementation(async (url: string) => {
        if (url.includes("calendarList"))
          return response({ items: [{ id: "primary", primary: true }] });
        return new URL(url).searchParams.has("pageToken")
          ? response(malformed)
          : response({ items: [{ id: "seed", status: "cancelled" }], nextPageToken: "page-2" });
      });
      mocks.saveOfflineCache.mockClear();

      // When the delta is read.
      const result = await provider.getEvents(signal);

      // Then the incomplete chain neither authorizes live complete nor changes durable state.
      expect(
        result.kind === "ok" && result.source === "live" && result.completeness === "complete",
      ).toBe(false);
      expect(stored["primary"]).toBe("seed-token");
      expect(mocks.saveOfflineCache).not.toHaveBeenCalled();
    },
  );

  it("accepts an explicit empty delta and preserves the seeded meeting", async () => {
    // Given a well-formed empty delta.
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("calendarList")
        ? response({ items: [{ id: "primary", primary: true }] })
        : response({ items: [], nextSyncToken: "after-empty" }),
    );

    // When the provider advances it.
    const result = await provider.getEvents(signal);

    // Then it remains a complete snapshot with its prior event and terminal token.
    expect(result.kind === "ok" ? result.events.map((event) => event.title) : []).toEqual(["Seed"]);
    expect(stored["primary"]).toBe("after-empty");
  });
});

describe("Google sync index", () => {
  const list = (...ids: string[]): Response =>
    response({ items: ids.map((id) => ({ id, selected: true })) });

  it("holds only the polled days, whatever the server sends", async () => {
    // Given a seed that also returns years of old meetings.
    const old = Array.from({ length: 300 }, (_, index) =>
      meeting(`old-${index}`, `Old ${index}`, `20${10 + (index % 15)}-05-01T16:00:00.000Z`),
    );
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("calendarList")
        ? list("primary")
        : response({ items: [...old, meeting("now", "Now")], nextSyncToken: "seed" }),
    );
    expect(titles(await provider.getEvents(signal))).toEqual(["Now"]);
    fetchMock.mockClear();

    // When deltas move one meeting in, move one out and cancel one that was never kept.
    const deltas = [
      {
        items: [
          meeting("old-7", "Moved in", "2026-03-08T18:00:00.000Z"),
          { id: "old-8", status: "cancelled" },
          { id: "never-seen", status: "cancelled" },
        ],
        nextSyncToken: "delta-1 ",
      },
      {
        items: [meeting("now", "Now", "2026-04-20T16:00:00.000Z")],
        nextSyncToken: "delta-2",
      },
      { items: [], nextSyncToken: "delta-3" },
    ];
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("calendarList") ? list("primary") : response(deltas.shift()),
    );
    const movedIn = await provider.getEvents(signal);
    expect(stored).toEqual({ primary: "delta-1 " });
    const movedOut = await provider.getEvents(signal);
    const unchanged = await provider.getEvents(signal);

    // Then each poll shows the right meetings from a single delta request.
    expect(titles(movedIn)).toEqual(["Now", "Moved in"]);
    expect(titles(movedOut)).toEqual(["Moved in"]);
    expect(titles(unchanged)).toEqual(["Moved in"]);
    for (const result of [movedIn, movedOut, unchanged]) {
      expect(result).toMatchObject({ source: "live", completeness: "complete" });
    }
    expect(requests().map((url) => url.searchParams.get("syncToken"))).toEqual([
      "seed",
      "delta-1 ",
      "delta-2",
    ]);
  });

  describe("when a calendar leaves the list", () => {
    let calendarList: (url: string) => Response;

    beforeEach(async () => {
      calendarList = () => list("mine", "team");
      fetchMock.mockImplementation(async (url: string) => {
        if (url.includes("calendarList")) return calendarList(url);
        const id = new URL(url).pathname.split("/").at(-2) ?? "";
        return response({ items: [meeting(id, id)], nextSyncToken: `${id}-token` });
      });
      await provider.getEvents(signal);
      expect(stored).toEqual({ mine: "mine-token", team: "team-token" });
      fetchMock.mockClear();
    });

    it("drops its token and index once the list is complete", async () => {
      calendarList = () => list("mine");
      expect(titles(await provider.getEvents(signal))).toEqual(["mine"]);
      expect(stored).toEqual({ mine: "mine-token" });

      calendarList = () => list("mine", "team");
      await provider.getEvents(signal);
      expectSeed(requests("team")[0], "2026-03-07T05:00:00.000Z", "2026-03-09T04:00:00.000Z");
      expect(requests("mine").every((url) => url.searchParams.has("syncToken"))).toBe(true);
    });

    it("drops nothing while the list is cut off by the page limit", async () => {
      calendarList = () =>
        response({ items: [{ id: "mine", selected: true }], nextPageToken: "more" });
      const partial = await provider.getEvents(signal);
      expect(partial).toMatchObject({ source: "live", completeness: "partial" });
      expect(stored).toEqual({ mine: "mine-token", team: "team-token" });

      calendarList = () => list("mine", "team");
      await provider.getEvents(signal);
      expect(requests("team")[0]?.searchParams.get("syncToken")).toBe("team-token");
    });

    it("still shows the others when the dropped token cannot be removed", async () => {
      calendarList = () => list("mine");
      mocks.updateGoogleSyncToken.mockRejectedValueOnce(new Error("disk full"));
      expect(await provider.getEvents(signal)).toMatchObject({
        source: "live",
        completeness: "complete",
      });
      expect(stored).toEqual({ mine: "mine-token", team: "team-token" });
      await provider.getEvents(signal);
      expect(stored).toEqual({ mine: "mine-token" });
    });
  });
});