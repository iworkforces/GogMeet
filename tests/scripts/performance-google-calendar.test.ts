import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it, expect, vi } from "vitest";
import { perfTestFolder, runHarness } from "../helpers/perf-script.js";
import {
  CALENDAR_LIST_FIELDS,
  EVENT_FIELDS,
} from "../../scripts/performance/helpers/google-shadow.mjs";
import {
  concludeLive,
  MIN_VALID_PAIRS,
  runPairedShadows,
  MAPPING_FIELDS,
  synthesizePagedResponse,
  flattenPages,
  compareShadow,
  redactTrace,
} from "../../scripts/performance/measure-google-calendar.mjs";

describe("perf:google synthetic harness", () => {
  it("includes nextPageToken and every mapping field", () => {
    expect(MAPPING_FIELDS).toContain("nextPageToken");
    expect(MAPPING_FIELDS).toContain("id");
    expect(MAPPING_FIELDS).toContain("summary");
    expect(MAPPING_FIELDS).toContain("hangoutLink");
    expect(MAPPING_FIELDS).toContain("conferenceData.entryPoints.uri");
    expect(MAPPING_FIELDS).toContain("attendees.responseStatus");
  });

  it("synthesizes multi-page responses with nextPageToken", () => {
    const pages = synthesizePagedResponse(3, 4);
    expect(pages).toHaveLength(3);
    expect(pages[0]?.nextPageToken).toBe("page-1");
    expect(pages[2]?.nextPageToken).toBeUndefined();
    const flat = flattenPages(pages);
    expect(flat.eventIds).toHaveLength(12);
    expect(flat.pageTokensSeen).toBe(2);
  });

  it("equality comparison rejects page/event mismatches", () => {
    const a = {
      calendarIds: ["primary"],
      pageCount: 2,
      eventIds: ["a", "b"],
      errorClass: null,
    };
    expect(compareShadow(a, { ...a, pageCount: 3 })).toBe("page-count-mismatch");
    expect(compareShadow(a, { ...a, eventIds: ["a"] })).toBe("event-mismatch");
    expect(compareShadow(a, a)).toBeNull();
  });

  it("redacts forbidden keys/values", () => {
    expect(() => redactTrace({ token: "x" })).toThrow(/forbidden key/);
    expect(() => redactTrace({ note: "password=1" })).toThrow(/forbidden value/);
    expect(() =>
      redactTrace({ version: 1, operation: "google-http", note: "ok", pageTokensSeen: 2 }),
    ).not.toThrow();
    expect(() =>
      redactTrace({ mappingFields: ["description", "nextPageToken"] }, { allowFieldPaths: true }),
    ).not.toThrow();
  });

  it("perf:google exits 0 with blocked/rejected terminal receipt", () => {
    const result = runHarness("measure-google-calendar.mjs");
    expect(result.status).toBe(0);
    const receipt = JSON.parse(result.stdout);
    expect(receipt.version).toBe(1);
    expect(receipt.experiment).toBe("google-polling");
    expect(["blocked", "rejected", "retained", "skipped"]).toContain(receipt.status);
    expect(receipt.mappingFields).toEqual(expect.arrayContaining(["nextPageToken"]));
    expect(receipt.productChange).toBe("none");
  });
});

describe("perf:google paired shadows", () => {
  const ok = {
    calendarIds: ["cal"],
    calendarCount: 1,
    pageCount: 2,
    eventIds: ["evt-0"],
    rawEventCount: 1,
    errorClass: null,
    decodedBytes: 100,
    durationMs: 20,
  };
  const failure = (errorClass: string) => ({
    ...ok,
    calendarIds: [],
    calendarCount: 0,
    eventIds: [],
    rawEventCount: 0,
    errorClass,
  });

  /** Answers the attempts in order, then with success. Three warm-ups come first. */
  function script(...answers: object[]) {
    return vi.fn(async (_token: string) => ({ ...ok, ...answers.shift() }));
  }
  const WARMUPS = [ok, ok, ok];

  it("counts ten valid pairs when everything succeeds", async () => {
    const live = await runPairedShadows("t", script());
    expect(live).toMatchObject({ pairs: 10, validPairs: 10, failedAttempts: {}, mismatch: null });
    expect(concludeLive(live)).toEqual({
      status: "rejected",
      reason: "bytes-improvement",
      exitCode: 0,
    });
  });

  /** Answers by side: whole resources, or only the fields the app asks for. */
  function bySide(whole: object, trimmed: object) {
    return vi.fn(async (_token: string, request?: { fields?: object }) => ({
      ...ok,
      ...(request?.fields === undefined ? whole : trimmed),
    }));
  }

  it("fetches each pair with and without the app's fields, taking turns at going first", async () => {
    const list = bySide({}, {});
    await runPairedShadows("t", list);
    const fields = list.mock.calls.slice(WARMUPS.length).map(([, request]) => request?.fields);
    const selected = { calendarList: CALENDAR_LIST_FIELDS, events: EVENT_FIELDS };
    expect(fields).toEqual(
      Array.from({ length: 5 }, () => [undefined, selected, selected, undefined]).flat(),
    );
  });

  it("reports the median bytes of a poll on both sides and what the fields save", async () => {
    const list = bySide(
      { decodedBytes: 1000, durationMs: 40 },
      { decodedBytes: 400, durationMs: 30 },
    );
    // One poll of the first pair is far off, which a median has to survive.
    for (const answer of [ok, ok, ok, { ...ok, decodedBytes: 90_000, durationMs: 40 }]) {
      list.mockResolvedValueOnce(answer);
    }
    const live = await runPairedShadows("t", list);
    expect(live).toMatchObject({
      validPairs: 10,
      withoutFields: { medianDecodedBytes: 1000, p50LatencyMs: 40, p95LatencyMs: 40 },
      withFields: { medianDecodedBytes: 400, p50LatencyMs: 30, p95LatencyMs: 30 },
      medianBytesImprovePct: 60,
    });
    expect(concludeLive(live)).toEqual({
      status: "retained",
      reason: "thresholds-met",
      exitCode: 0,
    });
  });

  it("rejects the fields when they change the number of events", async () => {
    const live = await runPairedShadows("t", bySide({}, { decodedBytes: 10, rawEventCount: 0 }));
    expect(live.medianBytesImprovePct).toBe(90);
    expect(concludeLive(live)).toEqual({
      status: "rejected",
      reason: "paired-shadow-mismatch:event-mismatch",
      exitCode: 1,
    });
  });

  it.each([
    ["thresholds-met", { improve: 15, p95: 105 }],
    ["bytes-improvement", { improve: 14.9, p95: 100 }],
    ["p95-latency-regression", { improve: 60, p95: 106 }],
    ["thresholds-met", { improve: 60, base: 1000, p95: 1025 }],
    ["p95-latency-regression", { improve: 60, base: 1000, p95: 1026 }],
    ["variance-invalid", { improve: 60, cv: 0.1 }],
    ["variance-invalid", { improve: 60, baseCv: 0.1 }],
  ])("concludes %s from %o", (reason, { improve, base = 100, p95 = 100, baseCv = 0, cv = 0 }) => {
    const conclusion = concludeLive({
      validPairs: 10,
      minValidPairs: MIN_VALID_PAIRS,
      failedAttempts: {},
      mismatch: null,
      withoutFields: { p95LatencyMs: base, coefficientOfVariation: baseCv },
      withFields: { p95LatencyMs: p95, coefficientOfVariation: cv },
      medianBytesImprovePct: improve,
    });
    expect(conclusion).toEqual({
      status: reason === "thresholds-met" ? "retained" : "rejected",
      reason,
      exitCode: 0,
    });
  });

  it("does not count two equal failures as a match", async () => {
    const list = vi.fn(async () => failure("rate-limit"));
    const live = await runPairedShadows("t", list);
    expect(live.validPairs).toBe(0);
    expect(live.failedAttempts).toEqual({ "rate-limit": 23 });
    expect(concludeLive(live)).toEqual({
      status: "blocked",
      reason: "too-few-valid-pairs",
      exitCode: 0,
    });
    for (const figure of ["withoutFields", "withFields", "medianBytesImprovePct", "last"]) {
      expect(live).not.toHaveProperty(figure);
    }
  });

  it("leaves out a pair with one failure and keeps its latency out of the figures", async () => {
    const live = await runPairedShadows(
      "t",
      script(...WARMUPS, ok, { ...failure("timeout"), durationMs: 15_000 }),
    );
    expect(live).toMatchObject({
      validPairs: 9,
      failedAttempts: { timeout: 1 },
      mismatch: null,
      withoutFields: { p95LatencyMs: 20 },
      withFields: { p95LatencyMs: 20 },
    });
  });

  it("is blocked one pair below the minimum and not at it", async () => {
    const pairsLost = (count: number) =>
      script(...WARMUPS, ...Array.from({ length: count }, () => [failure("server"), ok]).flat());
    const enough = await runPairedShadows("t", pairsLost(10 - MIN_VALID_PAIRS));
    expect(enough.validPairs).toBe(MIN_VALID_PAIRS);
    expect(concludeLive(enough).status).toBe("rejected");
    const tooFew = await runPairedShadows("t", pairsLost(11 - MIN_VALID_PAIRS));
    expect(concludeLive(tooFew).status).toBe("blocked");
  });

  it.each([
    ["a warm-up", 0],
    ["the first pair", 3],
    ["a later pair", 8],
  ])("stops at once when %s fails to authenticate", async (_where, successes) => {
    const list = script(...Array.from({ length: successes }, () => ok), failure("auth"));
    const live = await runPairedShadows("t", list);
    expect(list).toHaveBeenCalledTimes(successes + 1);
    expect(live.failedAttempts).toEqual({ auth: 1 });
    expect(concludeLive(live)).toEqual({
      status: "blocked",
      reason: "bench-credential-auth-failed",
      exitCode: 0,
    });
  });

  it("still fails on a real difference between two successes", async () => {
    const live = await runPairedShadows("t", script(...WARMUPS, ok, { rawEventCount: 2 }));
    expect(concludeLive(live)).toEqual({
      status: "rejected",
      reason: "paired-shadow-mismatch:event-mismatch",
      exitCode: 1,
    });
  });

  /** Replaces the transport of a real child, so that no test can reach Google. */
  function runWithFakeGoogle(answer: string) {
    const preload = join(perfTestFolder(), "fake-google.mjs");
    writeFileSync(preload, `globalThis.fetch = async (url) => {\n${answer}\n};\n`);
    return runHarness("measure-google-calendar.mjs", {
      nodeArgs: ["--import", pathToFileURL(preload).href],
      env: { GOGMEET_GOOGLE_BENCH_TOKEN: "ya29.private-value" },
    });
  }

  it("admits that it measured nothing when Google throttles it", () => {
    const run = runWithFakeGoogle(
      `return Response.json(
        { error: { message: "Quota for owner@example.test", errors: [{ reason: "userRateLimitExceeded" }] } },
        { status: 403 },
      );`,
    );
    expect(run.status).toBe(0);
    const receipt = JSON.parse(run.receiptText);
    expect(receipt).toMatchObject({
      status: "blocked",
      reason: "too-few-valid-pairs",
      productChange: "none",
      live: { validPairs: 0, failedAttempts: { "rate-limit": 23 } },
    });
    expect(run.stdout + run.stderr).not.toMatch(/ya29|owner@example/);
  });

  it("prints counts only, never the token, an address, a calendar or a title", () => {
    const run = runWithFakeGoogle(
      `const attendees = url.searchParams.has("fields") ? [] : Array(50).fill({ self: false });
      return Response.json({
        items: url.pathname.endsWith("/calendarList")
          ? [{ id: "owner@example.test", summary: "Board room", selected: true }]
          : [{ id: "evt", summary: "Layoffs", status: "confirmed", attendees }],
        nextSyncToken: "private-sync-value",
      });`,
    );
    const receipt = JSON.parse(run.receiptText);
    expect(receipt.live).toMatchObject({
      validPairs: 10,
      failedAttempts: {},
      last: { calendarCount: 1, pageCount: 2, eventCount: 1 },
    });
    const { withoutFields, withFields } = receipt.live;
    expect(withFields.medianDecodedBytes).toBeLessThan(withoutFields.medianDecodedBytes);
    expect(run.stdout + run.stderr).not.toMatch(/ya29|owner@|Board room|Layoffs|private-sync/);
  });
});
