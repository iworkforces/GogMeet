import { readFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import { describe, it, expect, onTestFinished, vi } from "vitest";
import {
  CALENDAR_LIST_FIELDS,
  compareShadowSnapshots,
  EVENT_FIELDS,
  MAX_PAGES,
  shadowListSelectedCalendarsAndEvents,
} from "../../scripts/performance/helpers/google-shadow.mjs";

describe("google shadow comparison", () => {
  const ok = { calendarCount: 2, pageCount: 4, rawEventCount: 10, errorClass: null };
  const failed = { calendarCount: 0, pageCount: 0, rawEventCount: 0, errorClass: "rate-limit" };

  it("matches two successes on their counts only", () => {
    expect(compareShadowSnapshots(ok, { ...ok })).toBeNull();
    expect(compareShadowSnapshots(ok, { ...ok, pageCount: 5 })).toBe("page-count-mismatch");
  });

  it("never calls a pair with a failure a match", () => {
    expect(compareShadowSnapshots(ok, { ...ok, errorClass: "auth" })).toBe("error-mismatch");
    expect(compareShadowSnapshots(failed, ok)).toBe("error-mismatch");
    expect(compareShadowSnapshots(failed, { ...failed })).toBe("both-failed");
  });
});

describe("google shadow client", () => {
  async function fakeGoogle(listener: RequestListener): Promise<string> {
    const server = createServer(listener);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    return `http://127.0.0.1:${address.port}`;
  }

  const CALENDARS = { items: [{ id: "one@example.test", summary: "Private", selected: true }] };
  const isCalendarList = (url: string | undefined): boolean =>
    url?.startsWith("/users/me/calendarList") === true;

  /** A calendar list and an event list of the given numbers of pages. */
  function paged(pages: { calendars: number; events: number }): RequestListener {
    return (req, res) => {
      const token = new URL(req.url ?? "", "http://x").searchParams.get("pageToken");
      const page = token === null ? 1 : Number(token);
      const list = isCalendarList(req.url);
      const last = list ? pages.calendars : pages.events;
      res.end(
        JSON.stringify({
          items: list ? (page === 1 ? CALENDARS.items : []) : [{ id: `event-${page}` }],
          ...(page < last ? { nextPageToken: String(page + 1) } : {}),
        }),
      );
    };
  }

  it("reads as many pages as the app does", () => {
    const provider = readFileSync(
      new URL("../../src/main/calendar/providers/google-calendar.ts", import.meta.url),
      "utf8",
    );
    expect(provider).toContain(`const MAX_PAGES = ${MAX_PAGES};`);
  });

  /** Value of a string constant of the app, read as text because its module needs Electron. */
  function declaredString(file: string, name: string): string {
    const source = readFileSync(
      new URL(`../../src/main/calendar/${file}`, import.meta.url),
      "utf8",
    );
    const expression = source.match(new RegExp(`const ${name} =([^;]*);`))?.[1] ?? "";
    if (!/^\s*"[^"]*"(\s*\+\s*"[^"]*")*\s*$/.test(expression)) {
      throw new Error(`${name} in ${file} is no longer a plain string`);
    }
    return (expression.match(/"[^"]*"/g) ?? []).map((literal) => JSON.parse(literal)).join("");
  }

  it("asks for the same fields as the app", () => {
    const provider = "providers/google-calendar.ts";
    expect(CALENDAR_LIST_FIELDS).toBe(declaredString(provider, "CALENDAR_LIST_FIELDS"));
    expect(EVENT_FIELDS).toBe(declaredString(provider, "EVENT_FIELDS"));
  });

  it.each([
    ["whole resources", undefined],
    ["the given fields", { calendarList: "items(id,selected)", events: "nextPageToken,items/id" }],
  ])("repeats the app's bounded seed on every page and asks for %s", async (_what, fields) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 2, 28, 15, 30) });
    onTestFinished(() => void vi.useRealTimers());
    const queries: Record<string, string>[] = [];
    const userAgents = new Set<string | undefined>();
    const answer = paged({ calendars: 1, events: 2 });
    const apiBase = await fakeGoogle((req, res) => {
      queries.push(Object.fromEntries(new URL(req.url ?? "", "http://x").searchParams));
      userAgents.add(req.headers["user-agent"]);
      answer(req, res);
    });
    await shadowListSelectedCalendarsAndEvents("t", { apiBase, ...(fields && { fields }) });

    const seed = {
      singleEvents: "true",
      timeMin: new Date(2026, 2, 28).toISOString(),
      timeMax: new Date(2026, 2, 30).toISOString(),
      maxResults: "250",
      ...(fields && { fields: fields.events }),
    };
    expect(queries).toEqual([
      { maxResults: "250", ...(fields && { fields: fields.calendarList }) },
      seed,
      { ...seed, pageToken: "2" },
    ]);
    expect([...userAgents]).toEqual([declaredString("google-http.ts", "USER_AGENT")]);
  });

  it("counts the bytes of a compressed answer after unpacking them", async () => {
    let unpacked = 0;
    const apiBase = await fakeGoogle((req, res) => {
      const body = JSON.stringify({
        items: isCalendarList(req.url) ? CALENDARS.items : [{ id: "e", summary: "x".repeat(5000) }],
      });
      unpacked += body.length;
      res.setHeader("Content-Encoding", "gzip");
      res.end(gzipSync(body));
    });
    const snapshot = await shadowListSelectedCalendarsAndEvents("t", { apiBase });
    expect(snapshot).toMatchObject({ errorClass: null, rawEventCount: 1, decodedBytes: unpacked });
  });

  it.each([
    ["empty, because the list ends with a sync token", { nextSyncToken: "sync" }, null],
    ["malformed without any token", {}, "protocol"],
  ])("takes a page without items as %s, like the app", async (_as, page, errorClass) => {
    const apiBase = await fakeGoogle((req, res) => {
      res.end(JSON.stringify(isCalendarList(req.url) ? CALENDARS : page));
    });
    const snapshot = await shadowListSelectedCalendarsAndEvents("t", { apiBase });
    expect(snapshot).toMatchObject({ errorClass, rawEventCount: 0 });
  });

  it("is complete up to the last allowed page", async () => {
    const apiBase = await fakeGoogle(paged({ calendars: 1, events: MAX_PAGES }));
    expect(await shadowListSelectedCalendarsAndEvents("t", { apiBase })).toMatchObject({
      errorClass: null,
      calendarCount: 1,
      pageCount: 1 + MAX_PAGES,
      rawEventCount: MAX_PAGES,
    });
  });

  it.each([
    ["events", { calendars: 1, events: MAX_PAGES + 1 }],
    ["calendars", { calendars: MAX_PAGES + 1, events: 1 }],
  ])("reports one more page of %s as truncated", async (_kind, pages) => {
    const apiBase = await fakeGoogle(paged(pages));
    const snapshot = await shadowListSelectedCalendarsAndEvents("t", { apiBase });
    expect(snapshot.errorClass).toBe("truncated");
  });

  it.each([
    ["rate-limit", 403, "rateLimitExceeded"],
    ["rate-limit", 403, "userRateLimitExceeded"],
    ["rate-limit", 403, "quotaExceeded"],
    ["rate-limit", 403, "dailyLimitExceeded"],
    ["rate-limit", 429, "rateLimitExceeded"],
    ["auth", 403, "insufficientPermissions"],
    ["auth", 401, "authError"],
    ["server", 503, "backendError"],
    ["protocol", 404, "notFound"],
  ])("classifies as %s: status %i with reason %s", async (errorClass, code, reason) => {
    const apiBase = await fakeGoogle((_req, res) => {
      res.statusCode = code;
      res.end(JSON.stringify({ error: { code, errors: [{ domain: "x", reason }] } }));
    });
    const snapshot = await shadowListSelectedCalendarsAndEvents("t", { apiBase });
    expect(snapshot.errorClass).toBe(errorClass);
  });

  it("calls a 403 without a readable reason an authentication error", async () => {
    const apiBase = await fakeGoogle((_req, res) => {
      res.statusCode = 403;
      res.end("<html>forbidden</html>");
    });
    const snapshot = await shadowListSelectedCalendarsAndEvents("t", { apiBase });
    expect(snapshot.errorClass).toBe("auth");
  });

  it.each([
    ["the headers", (): void => undefined],
    ["the body", (res: { write: (chunk: string) => unknown }): void => void res.write('{"items":')],
  ])("ends a request that stalls before %s are complete as timeout", async (_part, answer) => {
    const apiBase = await fakeGoogle((_req, res) => answer(res));
    const snapshot = await shadowListSelectedCalendarsAndEvents("t", {
      apiBase,
      requestTimeoutMs: 100,
    });
    expect(snapshot.errorClass).toBe("timeout");
  });

  it("allows every request 15 seconds, like the app", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    onTestFinished(() => timeout.mockRestore());
    const apiBase = await fakeGoogle(paged({ calendars: 1, events: 1 }));
    await shadowListSelectedCalendarsAndEvents("t", { apiBase });
    expect(timeout.mock.calls).toEqual([[15_000], [15_000]]);
  });

  it("stops reading a body at 8 MiB instead of waiting for its end", async () => {
    const apiBase = await fakeGoogle((_req, res) => {
      res.on("error", () => undefined);
      for (let i = 0; i < 9; i++) res.write("x".repeat(1024 * 1024));
    });
    const snapshot = await shadowListSelectedCalendarsAndEvents("t", { apiBase });
    expect(snapshot.errorClass).toBe("payload-too-large");
  });

  it("calls an answer that is no object a protocol error", async () => {
    const apiBase = await fakeGoogle((_req, res) => res.end("null"));
    const snapshot = await shadowListSelectedCalendarsAndEvents("t", { apiBase });
    expect(snapshot.errorClass).toBe("protocol");
  });
});
