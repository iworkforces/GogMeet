import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { parseEvents } from "../../src/main/swift/event-parser.js";
import { cleanDescription } from "../../src/domain/services/clean-description.js";
import {
  createCalendarFacade,
  type CalendarFacade,
} from "../../src/main/facades/calendar.js";
import { resetCalendarProvider } from "../../src/main/calendar/factory.js";
import { createDarwinEventKitProvider } from "../../src/main/calendar/providers/darwin-eventkit.js";
import type { CalendarProvider } from "../../src/main/calendar/provider.js";
import { CALENDAR_DENIED_MACOS_COPY } from "../../src/domain/entities/calendar-ui-state.js";
import { SwiftHelperError } from "../../src/main/swift/event-validator.js";
import { captureLog } from "../helpers/main-log.js";

const {
  childProcess,
  clearBuildCooldownMock,
  ensureBinaryMock,
  isSwiftHelperReadyMock,
  reviveDeniedMock,
  reviveMock,
  runSwiftHelperMock,
} = vi.hoisted(() => ({
  childProcess: { execFile: vi.fn(), spawn: vi.fn() },
  clearBuildCooldownMock: vi.fn(),
  ensureBinaryMock: vi.fn().mockResolvedValue(undefined),
  isSwiftHelperReadyMock: vi.fn().mockResolvedValue(true),
  reviveDeniedMock: vi.fn(),
  reviveMock: vi.fn(),
  runSwiftHelperMock: vi.fn(),
}));
vi.mock("node:child_process", () => childProcess);
vi.mock("../../src/main/swift/binary-manager.js", () => ({
  clearBuildCooldown: clearBuildCooldownMock,
  ensureBinary: ensureBinaryMock,
  isSwiftHelperReady: isSwiftHelperReadyMock,
  runSwiftHelper: runSwiftHelperMock,
}));
vi.mock("../../src/main/swift/calendar-watch-sidecar.js", () => ({
  reviveDeniedWatchSidecar: reviveDeniedMock,
  reviveWatchSidecar: reviveMock,
  startWatchSidecar: vi.fn(),
  stopWatchSidecar: vi.fn(),
}));
// Domain calendar uses the factory; force Darwin EventKit path in these tests.
vi.mock("../../src/main/platform/os.js", () => ({
  isDarwin: () => true,
  isWin32: () => false,
}));

function makeSwiftLine(
  id: string,
  title: string,
  start: string,
  end: string,
  url: string,
  calendar: string,
  allDay: string,
  email?: string,
  notes?: string,
): string {
  return JSON.stringify([id, title, start, end, url, calendar, allDay, email ?? "", notes ?? ""]);
}

// Helper to get ISO strings for relative times
function isoFromNow(minutesFromNow: number): string {
  return new Date(Date.now() + minutesFromNow * 60 * 1000).toISOString();
}

describe("parseEvents", () => {
  it("parses a valid JSON array record correctly", () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const input = makeSwiftLine(
      "evt-1",
      "Team Standup",
      start,
      end,
      "https://meet.google.com/abc-def-ghi",
      "Work",
      "false",
      "user@example.com",
    );

    const { events, diagnostics } = parseEvents(input);
    expect(events).toHaveLength(1);
    expect(diagnostics).toEqual([]);
    expect(events[0]).toEqual({
      id: "evt-1",
      title: "Team Standup",
      startDate: start,
      endDate: end,
      meetUrl: "https://meet.google.com/abc-def-ghi",
      calendarName: "Work",
      isAllDay: false,
      userEmail: "user@example.com",
    });
  });

  it("omits an empty email field", () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const input = makeSwiftLine(
      "evt-2",
      "Quick Sync",
      start,
      end,
      "https://meet.google.com/xyz",
      "Personal",
      "false",
    );

    const { events } = parseEvents(input);
    expect(events).toHaveLength(1);
    expect(events[0]?.userEmail).toBeUndefined();
  });

  it("records a malformed_field_count diagnostic for lines with wrong field count", () => {
    const input = JSON.stringify(["evt-1", "Title", "2024-01-01"]);
    const { events, diagnostics } = parseEvents(input);
    expect(events).toHaveLength(0);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.reason).toBe("malformed_field_count");
    expect(diagnostics[0]?.line).toBe(1);
  });

  it("filters out events before today midnight", () => {
    const pastDate = new Date();
    pastDate.setDate(pastDate.getDate() - 1); // Yesterday
    pastDate.setHours(10, 0, 0, 0);

    const input = makeSwiftLine(
      "evt-past",
      "Past Meeting",
      pastDate.toISOString(),
      new Date(pastDate.getTime() + 30 * 60 * 1000).toISOString(),
      "https://meet.google.com/past",
      "Work",
      "false",
    );

    const { events, diagnostics } = parseEvents(input);
    expect(events).toHaveLength(0);
    // Out-of-range filter is silent, not a diagnostic
    expect(diagnostics).toEqual([]);
  });

  it("filters out events beyond 2 days from today midnight", () => {
    const futureDate = new Date();
    futureDate.setDate(futureDate.getDate() + 3); // 3 days from now
    futureDate.setHours(10, 0, 0, 0);

    const input = makeSwiftLine(
      "evt-future",
      "Future Meeting",
      futureDate.toISOString(),
      new Date(futureDate.getTime() + 30 * 60 * 1000).toISOString(),
      "https://meet.google.com/future",
      "Work",
      "false",
    );

    const { events, diagnostics } = parseEvents(input);
    expect(events).toHaveLength(0);
    expect(diagnostics).toEqual([]);
  });

  it("deduplicates events by id", () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const line = makeSwiftLine(
      "evt-dup",
      "Same Event",
      start,
      end,
      "https://meet.google.com/dup",
      "Work",
      "false",
    );
    const input = `${line}\n${line}`;

    const { events } = parseEvents(input);
    expect(events).toHaveLength(1);
  });

  it("sorts events by startDate ascending", () => {
    const start1 = isoFromNow(120);
    const end1 = isoFromNow(150);
    const start2 = isoFromNow(30);
    const end2 = isoFromNow(60);

    const input = [
      makeSwiftLine(
        "evt-late",
        "Later",
        start1,
        end1,
        "https://meet.google.com/late",
        "Work",
        "false",
      ),
      makeSwiftLine(
        "evt-early",
        "Earlier",
        start2,
        end2,
        "https://meet.google.com/early",
        "Work",
        "false",
      ),
    ].join("\n");

    const { events } = parseEvents(input);
    expect(events).toHaveLength(2);
    expect(events[0]?.id).toBe("evt-early");
    expect(events[1]?.id).toBe("evt-late");
  });

  it("handles all-day events", () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const input = makeSwiftLine(
      "evt-allday",
      "All Day Event",
      start,
      end,
      "",
      "Personal",
      "true",
    );

    const { events } = parseEvents(input);
    expect(events).toHaveLength(1);
    expect(events[0]?.isAllDay).toBe(true);
  });

  it("handles optional meetUrl (empty string becomes undefined)", () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const input = makeSwiftLine(
      "evt-nourl",
      "No URL Event",
      start,
      end,
      "",
      "Work",
      "false",
    );

    const { events } = parseEvents(input);
    expect(events).toHaveLength(1);
    expect(events[0]?.meetUrl).toBeUndefined();
  });

  it("handles optional userEmail (empty/whitespace excluded)", () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const input = makeSwiftLine(
      "evt-noemail",
      "No Email",
      start,
      end,
      "https://meet.google.com/x",
      "Work",
      "false",
      "   ",
    );

    const { events } = parseEvents(input);
    expect(events).toHaveLength(1);
    expect(events[0]?.userEmail).toBeUndefined();
  });

  it("returns empty result for empty input", () => {
    expect(parseEvents("")).toEqual({ events: [], diagnostics: [] });
  });

  it("records a diagnostic for whitespace-only single-line input", () => {
    const { events, diagnostics } = parseEvents("   ");
    expect(events).toEqual([]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.reason).toBe("malformed_record");
  });

  it("records an invalid_iso diagnostic for malformed dates", () => {
    const input = makeSwiftLine(
      "evt-bad",
      "Bad Date",
      "not-a-date",
      "also-bad",
      "https://meet.google.com/bad",
      "Work",
      "false",
    );

    const { events, diagnostics } = parseEvents(input);
    expect(events).toHaveLength(0);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.reason).toBe("invalid_iso");
    expect(diagnostics[0]?.line).toBe(1);
  });

  it("collects diagnostics for mixed valid/invalid input with correct line numbers", () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const validLine = makeSwiftLine(
      "evt-ok",
      "OK",
      start,
      end,
      "https://meet.google.com/ok",
      "Work",
      "false",
    );
    const malformed = JSON.stringify(["too", "few", "fields"]);
    const badIso = makeSwiftLine(
      "evt-badiso",
      "Bad ISO",
      "not-a-date",
      "also-bad",
      "https://meet.google.com/badiso",
      "Work",
      "false",
    );
    const input = [validLine, malformed, badIso].join("\n");

    const { events, diagnostics } = parseEvents(input);
    expect(events).toHaveLength(1);
    expect(events[0]?.id).toBe("evt-ok");
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0]).toMatchObject({
      line: 2,
      reason: "malformed_field_count",
    });
    expect(diagnostics[1]).toMatchObject({
      line: 3,
      reason: "invalid_iso",
    });
  });

  it("trims whitespace from fields", () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const input = makeSwiftLine(
      "  evt-trim  ",
      "  Trimmed Title  ",
      start,
      end,
      "  https://meet.google.com/trim  ",
      "  Work  ",
      "  false  ",
      "  user@example.com  ",
    );

    const { events } = parseEvents(input);
    expect(events).toHaveLength(1);
    expect(events[0]?.id).toBe("evt-trim");
    expect(events[0]?.title).toBe("Trimmed Title");
    expect(events[0]?.meetUrl).toBe("https://meet.google.com/trim");
    expect(events[0]?.calendarName).toBe("Work");
    expect(events[0]?.userEmail).toBe("user@example.com");
  });

  it("handles multiple valid events", () => {
    const start1 = isoFromNow(30);
    const end1 = isoFromNow(60);
    const start2 = isoFromNow(120);
    const end2 = isoFromNow(150);
    const start3 = isoFromNow(240);
    const end3 = isoFromNow(270);

    const input = [
      makeSwiftLine(
        "evt-1",
        "Meeting 1",
        start1,
        end1,
        "https://meet.google.com/1",
        "Work",
        "false",
      ),
      makeSwiftLine(
        "evt-2",
        "Meeting 2",
        start2,
        end2,
        "https://meet.google.com/2",
        "Personal",
        "false",
      ),
      makeSwiftLine(
        "evt-3",
        "Meeting 3",
        start3,
        end3,
        "https://meet.google.com/3",
        "Work",
        "false",
      ),
    ].join("\n");

    const { events } = parseEvents(input);
    expect(events).toHaveLength(3);
    expect(events[0]?.title).toBe("Meeting 1");
    expect(events[1]?.title).toBe("Meeting 2");
    expect(events[2]?.title).toBe("Meeting 3");
  });

  it("handles Windows-style line endings (CRLF)", () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const input = makeSwiftLine(
      "evt-crlf",
      "CRLF Event",
      start,
      end,
      "https://meet.google.com/crlf",
      "Work",
      "false",
    );
    const inputWithCrLf = `${input}\r\n`;

    const { events } = parseEvents(inputWithCrLf);
    expect(events).toHaveLength(1);
  });

  it("skips empty lines in input", () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const input = [
      "",
      makeSwiftLine(
        "evt-1",
        "Meeting 1",
        start,
        end,
        "https://meet.google.com/1",
        "Work",
        "false",
      ),
      "   ",
      makeSwiftLine(
        "evt-2",
        "Meeting 2",
        start,
        end,
        "https://meet.google.com/2",
        "Work",
        "false",
      ),
      "",
    ].join("\n");

    const { events, diagnostics } = parseEvents(input);
    expect(events).toHaveLength(2);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.reason).toBe("malformed_record");
  });

  it("parses 9-field input with description", () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const input = makeSwiftLine(
      "evt-desc",
      "Meeting with Notes",
      start,
      end,
      "https://meet.google.com/desc",
      "Work",
      "false",
      "user@example.com",
      "This is a meeting note",
    );

    const { events } = parseEvents(input);
    expect(events).toHaveLength(1);
    expect(events[0]?.description).toBe("This is a meeting note");
  });

  it("excludes empty or whitespace-only description", () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const input = makeSwiftLine(
      "evt-nodesc",
      "Meeting No Desc",
      start,
      end,
      "https://meet.google.com/nodesc",
      "Work",
      "false",
      "user@example.com",
      "   ",
    );

    const { events } = parseEvents(input);
    expect(events).toHaveLength(1);
    expect(events[0]?.description).toBeUndefined();
  });
});

describe("getCalendarEventsResult diagnostics", () => {
  let calendarFacade: CalendarFacade;

  /** A provider that knows about its access, so that its next helper run reads the events. */
  async function providerWithAccess(): Promise<CalendarProvider> {
    const provider = createDarwinEventKitProvider();
    runSwiftHelperMock.mockResolvedValueOnce("full-access");
    await provider.getPermissionStatus();
    runSwiftHelperMock.mockClear();
    return provider;
  }

  beforeEach(() => {
    calendarFacade = createCalendarFacade();
    ensureBinaryMock.mockClear();
    runSwiftHelperMock.mockReset();
    resetCalendarProvider();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetCalendarProvider();
  });

  it("returns a live partial with one count-only aggregate warning for mixed EventKit output", async () => {
    const sentinels = {
      title: "SENTINEL_TITLE",
      email: "SENTINEL_EMAIL",
      url: "SENTINEL_URL",
      notes: "SENTINEL_NOTE",
    };
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const validLine = makeSwiftLine(
      "evt-valid",
      "Valid Event",
      start,
      end,
      "https://meet.google.com/valid-event",
      "Work",
      "false",
    );
    const malformedOutput = [
      validLine,
      `not-json ${sentinels.title} ${sentinels.email} ${sentinels.url} ${sentinels.notes}`,
      JSON.stringify([sentinels.title, sentinels.email, sentinels.url]),
      makeSwiftLine(
        "evt-invalid-iso",
        sentinels.title,
        "not-a-date",
        "also-not-a-date",
        sentinels.url,
        "Work",
        "false",
        sentinels.email,
        sentinels.notes,
      ),
      makeSwiftLine(
        "   ",
        sentinels.title,
        start,
        end,
        sentinels.url,
        "Work",
        "false",
        sentinels.email,
        sentinels.notes,
      ),
      makeSwiftLine(
        "evt-valid",
        sentinels.title,
        start,
        end,
        sentinels.url,
        "Work",
        "false",
        sentinels.email,
        sentinels.notes,
      ),
    ].join("\n");
    const provider = await providerWithAccess();
    runSwiftHelperMock.mockResolvedValueOnce(malformedOutput);
    const lines = captureLog();

    const result = await provider.getEvents(new AbortController().signal);

    const aggregate = {
      total: 5,
      malformedRecord: 1,
      malformedFieldCount: 1,
      invalidIso: 1,
      invalidId: 1,
      duplicateUid: 1,
    };
    expect(result).toMatchObject({
      kind: "ok",
      source: "live",
      completeness: "partial",
      events: [
        {
          id: "evt-valid",
          title: "Valid Event",
          startDate: start,
          endDate: end,
        },
      ],
      darwinPartialRefreshDiagnostics: aggregate,
    });
    expect(lines.toSorted()).toEqual([
      "[warn] (calendar) records-failed part=duplicate-uid count=1",
      "[warn] (calendar) records-failed part=invalid-id count=1",
      "[warn] (calendar) records-failed part=invalid-iso count=1",
      "[warn] (calendar) records-failed part=malformed-field-count count=1",
      "[warn] (calendar) records-failed part=malformed-record count=1",
    ]);
    expect(runSwiftHelperMock).toHaveBeenCalledTimes(1);
    expect(ensureBinaryMock).not.toHaveBeenCalled();
  });

  it("returns a complete EventKit result without an aggregate warning for clean output", async () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const provider = await providerWithAccess();
    runSwiftHelperMock.mockResolvedValueOnce(
      makeSwiftLine(
        "evt-clean",
        "Clean Event",
        start,
        end,
        "https://meet.google.com/clean-event",
        "Work",
        "false",
      ),
    );
    const lines = captureLog();

    const result = await provider.getEvents(new AbortController().signal);

    expect(result).toMatchObject({
      kind: "ok",
      source: "live",
      completeness: "complete",
      events: [{ id: "evt-clean", title: "Clean Event", startDate: start, endDate: end }],
    });
    expect("darwinPartialRefreshDiagnostics" in result).toBe(false);
    expect(lines).toEqual([]);
    expect(runSwiftHelperMock).toHaveBeenCalledTimes(1);
    expect(ensureBinaryMock).not.toHaveBeenCalled();
  });

  it("clears a Darwin partial summary when a poll-level error retains its events", async () => {
    const start = isoFromNow(60);
    const end = isoFromNow(90);
    const validLine = makeSwiftLine(
      "evt-poll-error",
      "Valid Event",
      start,
      end,
      "https://meet.google.com/poll-error",
      "Work",
      "false",
    );
    runSwiftHelperMock
      .mockResolvedValueOnce("full-access")
      .mockResolvedValueOnce(`${validLine}\nnot-json`);

    const result = await calendarFacade.getCalendarEventsResult();
    if (result.kind !== "ok") throw new Error("expected partial calendar result");
    expect(calendarFacade.getCalendarUiState().darwinPartialRefreshDiagnostics).toMatchObject({
      total: 1,
    });

    calendarFacade.reportCalendarPollError("network unavailable", result.events);

    expect(calendarFacade.getCalendarUiState()).toMatchObject({
      phase: "offline-cached",
      darwinPartialRefreshDiagnostics: null,
    });
  });
});

describe("cleanDescription", () => {
  it("strips Outlook text-border artifacts (-::~:~::~:...)"
    , () => {
    const input =
      "-::~:~::~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~::~:~::-";
    expect(cleanDescription(input)).toBe("");
  });

  it("strips long underscore separator lines", () => {
    const input = "Hello\n________________________________\nWorld";
    expect(cleanDescription(input)).toBe("Hello\nWorld");
  });

  it("strips long dash separator lines", () => {
    const input = "Agenda\n--------------------------------\n1. Item";
    expect(cleanDescription(input)).toBe("Agenda\n1. Item");
  });

  it("strips Outlook bordered separators (* ___ *)", () => {
    const input = "Notes\n* _______________________________ *\nMore notes";
    expect(cleanDescription(input)).toBe("Notes\nMore notes");
  });

  it("returns empty string when description is only artifacts", () => {
    const input =
      "-::~:~::~:~:~:~:~::~:~::-\n________________________________\n-::~:~::~:~::-";
    expect(cleanDescription(input)).toBe("");
  });

  it("preserves real content mixed with artifacts", () => {
    const input =
      "-::~:~::~:~::~:~::-\nPlease join the meeting\n-::~:~::~:~::~:~::-\nAgenda:\n1. Review Q4 results\n________________________________";
    expect(cleanDescription(input)).toBe(
      "Please join the meeting\nAgenda:\n1. Review Q4 results", 
);
  });

  it("preserves normal descriptions unchanged", () => {
    const input = "Quarterly review meeting.\nPlease prepare your updates.";
    expect(cleanDescription(input)).toBe(input);
  });

  it("does not strip short dashes or meaningful content", () => {
    const input = "Key points:\n- Item 1\n- Item 2";
    expect(cleanDescription(input)).toBe(input);
  });

  it("strips HTML anchor tags from CalDAV-synced descriptions", () => {
    const input = "Join meeting: <a href=\"https://meet.google.com/xxx\">https://meet.google.com/xxx</a>";
    expect(cleanDescription(input)).toBe("Join meeting: https://meet.google.com/xxx");
  });

  it("strips nested HTML tags, keeps inner text", () => {
    const input = "<div><b>Agenda:</b> <a href=\"https://example.com\">Details</a></div>";
    expect(cleanDescription(input)).toBe("Agenda: Details");
  });

  it("strips <br> and self-closing tags", () => {
    const input = "Line one<br>Line two<br/>Line three";
    expect(cleanDescription(input)).toBe("Line oneLine twoLine three");
  });

  it("strips HTML tags mixed with Outlook artifacts", () => {
    const input = "-::~:~::~:~::~:~::-\n<a href=\"https://meet.google.com/abc\">Join</a>\n________________________________";
    expect(cleanDescription(input)).toBe("Join");
  });
});

describe("calendar access on macOS", () => {
  const LINE = makeSwiftLine(
    "evt-access",
    "Listed",
    isoFromNow(60),
    isoFromNow(90),
    "https://meet.google.com/access",
    "Work",
    "false",
  );
  const denied = new SwiftHelperError("permission-denied", "calendar access denied", 2, "");
  /** What the helper answers in each mode. The default is a Mac with access and one event. */
  let answers: Record<"events" | "status" | "request-access", () => Promise<string>>;
  let calendarFacade: CalendarFacade;
  let lines: string[];

  /** The modes in which the helper has run, in order. */
  function runs(): unknown[] {
    return runSwiftHelperMock.mock.calls.map(([, mode]) => mode ?? "events");
  }

  beforeEach(() => {
    for (const mock of [clearBuildCooldownMock, reviveMock, reviveDeniedMock, runSwiftHelperMock]) {
      mock.mockReset();
    }
    isSwiftHelperReadyMock.mockReset().mockResolvedValue(true);
    answers = {
      events: async () => LINE,
      status: async () => "full-access",
      "request-access": async () => "full-access",
    };
    runSwiftHelperMock.mockImplementation((_signal, mode: keyof typeof answers = "events") =>
      answers[mode](),
    );
    lines = captureLog();
    resetCalendarProvider();
    calendarFacade = createCalendarFacade();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetCalendarProvider();
    // Neither AppleScript nor any other program answers for EventKit.
    expect(childProcess.execFile).not.toHaveBeenCalled();
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  describe("status", () => {
    it.each([
      ["full-access", "granted"],
      ["not-determined", "not-determined"],
      ["denied", "denied"],
      ["restricted", "denied"],
      ["write-only", "denied"],
    ])("reads %s as %s without asking", async (word, permission) => {
      answers.status = async () => word;

      expect(await calendarFacade.getCalendarPermissionStatus()).toBe(permission);
      expect(runs()).toEqual(["status"]);
    });

    it("keeps the last known value while the helper is not built", async () => {
      const provider = createDarwinEventKitProvider();
      isSwiftHelperReadyMock.mockResolvedValue(false);
      expect(await provider.getPermissionStatus()).toBe("not-determined");
      expect(runs()).toEqual([]);

      await provider.getEvents(new AbortController().signal);
      runSwiftHelperMock.mockClear();
      expect(await provider.getPermissionStatus()).toBe("granted");
      expect(runs()).toEqual([]);
    });

    it.each([
      ["the helper fails", () => Promise.reject(new Error("killed by signal SIGKILL"))],
      ["EventKit has a state that this version does not know", async () => "unknown"],
    ])("keeps the last known value when %s", async (_case, answer) => {
      const provider = createDarwinEventKitProvider();
      expect(await provider.getPermissionStatus()).toBe("granted");

      answers.status = answer;

      expect(await provider.getPermissionStatus()).toBe("granted");
      expect(lines).toEqual(["[warn] (calendar) status-failed error=Error message=[redacted]"]);
    });
  });

  describe("request", () => {
    const asked = ["status", "request-access"];

    beforeEach(() => {
      answers.status = async () => "not-determined";
    });

    it.each([
      ["full-access", "granted"],
      ["denied", "denied"],
    ])("reads the answer %s as %s", async (word, permission) => {
      answers["request-access"] = async () => word;

      expect(await calendarFacade.requestCalendarPermission()).toBe(permission);
      expect(runs()).toEqual(asked);
    });

    it("lets macOS offer full access to somebody who gave write-only access", async () => {
      answers.status = async () => "write-only";

      expect(await calendarFacade.requestCalendarPermission()).toBe("granted");
      expect(runs()).toEqual(asked);
    });

    it.each([
      ["full-access", "granted"],
      ["denied", "denied"],
      ["restricted", "denied"],
    ])("starts no dialog, which has no deadline, when macOS says %s", async (word, permission) => {
      answers.status = async () => word;
      answers["request-access"] = () => new Promise(() => undefined);

      expect(await calendarFacade.requestCalendarPermission()).toBe(permission);
      expect(runs()).toEqual(["status"]);
    });

    it("reads the events again once a calendar service that hung is back", async () => {
      const provider = createDarwinEventKitProvider();
      const { signal } = new AbortController();
      const hung = "Swift helper timed out";
      answers.status = () => Promise.reject(new Error(hung));
      answers["request-access"] = () => new Promise(() => undefined);

      expect(await provider.getPermissionStatus()).toBe("not-determined");
      await expect(provider.requestPermission()).rejects.toThrow(hung);
      expect(await provider.getEvents(signal)).toMatchObject({ kind: "err", error: hung });

      answers.status = async () => "full-access";

      expect(await provider.getEvents(signal)).toMatchObject({ kind: "ok" });
      expect(runs()).toEqual(["status", "status", "status", "status", "events"]);
    });

    it("shows macOS wording after a refusal", async () => {
      answers["request-access"] = async () => "denied";

      await calendarFacade.requestCalendarPermission();

      const { phase, lastError } = calendarFacade.getCalendarUiState();
      expect({ phase, lastError }).toEqual({
        phase: "error",
        lastError: CALENDAR_DENIED_MACOS_COPY,
      });
    });

    it("reports a failed helper build as an error, not as a refusal", async () => {
      const failure = "Install the Xcode Command Line Tools";
      answers.status = () => Promise.reject(new Error(failure));
      answers.events = answers.status;
      isSwiftHelperReadyMock.mockResolvedValue(false);

      expect(await calendarFacade.requestCalendarPermission()).toBe("not-determined");
      expect(calendarFacade.getCalendarUiState()).toMatchObject({
        permission: "not-determined",
        phase: "error",
        lastError: failure,
      });

      const result = await calendarFacade.getCalendarEventsResult();
      expect(result).toEqual({ kind: "err", error: failure, code: "unknown" });
      expect(calendarFacade.getCalendarUiState()).toMatchObject({
        permission: "not-determined",
        lastError: failure,
      });
      expect(lines).toEqual([
        "[error] (calendar) access-request-failed error=Error message=[redacted]",
        "[warn] (calendar) events-failed error=Error message=[redacted]",
      ]);
    });

    it("asks once for a click and a poll, and reads the events after the answer", async () => {
      const answer = Promise.withResolvers<string>();
      answers["request-access"] = () => answer.promise;
      const provider = createDarwinEventKitProvider();

      const click = provider.requestPermission();
      const poll = provider.getEvents(new AbortController().signal);
      const secondClick = provider.requestPermission();
      await vi.waitFor(() => expect(runs()).toEqual(asked));
      answer.resolve("full-access");

      expect(await Promise.all([click, secondClick])).toEqual(["granted", "granted"]);
      expect(await poll).toMatchObject({ kind: "ok", events: [{ id: "evt-access" }] });
      expect(runs()).toEqual([...asked, "events"]);
    });

    it("leaves the dialog open when a poll that waits for it is cancelled", async () => {
      const answer = Promise.withResolvers<string>();
      answers["request-access"] = () => answer.promise;
      const provider = createDarwinEventKitProvider();
      const controller = new AbortController();

      const poll = provider.getEvents(controller.signal);
      await vi.waitFor(() => expect(runs()).toEqual(asked));
      controller.abort(new Error("poll cancelled"));

      expect(await poll).toMatchObject({ kind: "err", error: "poll cancelled" });
      expect(lines).toEqual([]);
      // The request has no signal, so nothing ended it.
      expect(runSwiftHelperMock.mock.calls[1]?.[0]).toBeUndefined();
      answer.resolve("full-access");
      expect(await provider.requestPermission()).toBe("granted");
      expect(runs()).toEqual(asked);
    });

    it("asks before the first read only, not before later ones", async () => {
      const provider = createDarwinEventKitProvider();
      const { signal } = new AbortController();

      await provider.getEvents(signal);
      await provider.getEvents(signal);

      expect(runs()).toEqual([...asked, "events", "events"]);
    });
  });

  describe("a refused read", () => {
    it("sets the permission to denied without another probe", async () => {
      await calendarFacade.getCalendarPermissionStatus();
      runSwiftHelperMock.mockClear();
      answers.events = () => Promise.reject(denied);

      expect(await calendarFacade.getCalendarEventsResult()).toMatchObject({
        kind: "err",
        code: "permission-denied",
      });
      expect(calendarFacade.getCalendarUiState().permission).toBe("denied");
      expect(await calendarFacade.getCalendarPermissionStatus()).toBe("denied");
      expect(runs()).toEqual(["events"]);
    });

    it("lists events at the next poll after a grant in System Settings", async () => {
      const provider = createDarwinEventKitProvider();
      const { signal } = new AbortController();
      answers.status = async () => "denied";
      answers.events = () => Promise.reject(denied);
      expect(await provider.getEvents(signal)).toMatchObject({ code: "permission-denied" });
      expect(reviveDeniedMock).not.toHaveBeenCalled();
      const refusal = "events-failed reason=permission-denied exitCode=2 error=SwiftHelperError";
      expect(lines).toEqual([`[warn] (calendar) ${refusal} message=[redacted]`]);

      answers.events = async () => LINE;

      expect(await provider.getEvents(signal)).toMatchObject({ kind: "ok" });
      expect(reviveDeniedMock).toHaveBeenCalledOnce();
      expect(lines[1]).toContain("events-failure-ended reason=permission-denied exitCode=2");
    });
  });

  it("starts a denied watcher again on every sign of access", async () => {
    const provider = createDarwinEventKitProvider();
    await provider.getPermissionStatus();
    expect(reviveDeniedMock).toHaveBeenCalledTimes(1);
    await provider.requestPermission();
    expect(reviveDeniedMock).toHaveBeenCalledTimes(2);
    await provider.getEvents(new AbortController().signal);
    expect(reviveDeniedMock).toHaveBeenCalledTimes(3);
  });

  it("lets the user and a resume end the build cooldown, but not a background poll", async () => {
    const provider = createDarwinEventKitProvider();
    const { signal } = new AbortController();
    await provider.getEvents(signal);
    await provider.getEvents(signal, "background");
    await provider.getPermissionStatus();
    expect(clearBuildCooldownMock).not.toHaveBeenCalled();

    await provider.getEvents(signal, "user");
    expect(clearBuildCooldownMock).toHaveBeenCalledTimes(1);
    await provider.requestPermission();
    expect(clearBuildCooldownMock).toHaveBeenCalledTimes(2);
    provider.reviveWatch?.();
    expect(clearBuildCooldownMock).toHaveBeenCalledTimes(3);
    expect(reviveMock).toHaveBeenCalledOnce();
  });
});
