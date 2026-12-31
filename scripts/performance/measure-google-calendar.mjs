#!/usr/bin/env node
/**
 * Measure Google polling field set / pagination (measurement only).
 * Does not write production cache or tokens.
 * Live paired shadows require GOGMEET_GOOGLE_BENCH_TOKEN (never logged).
 *
 * Usage: bun run perf:google -- --output-dir <dir>
 * Docs: docs/performance/measurement-lab.md
 */
import { isMainScript } from "../entrypoint.mjs";
import {
  CALENDAR_LIST_FIELDS,
  compareShadowSnapshots,
  EVENT_FIELDS,
  shadowListSelectedCalendarsAndEvents,
} from "./helpers/google-shadow.mjs";
import {
  percentile,
  coefficientOfVariation,
  resolveOutputDir,
  summarizeDurations,
  writeReceiptJson,
} from "./helpers/stats.mjs";

/** Fields consumed by production mapGoogleEvent + listSelectedCalendarIds. */
export const MAPPING_FIELDS = Object.freeze([
  "id",
  "status",
  "summary",
  "start.dateTime",
  "start.date",
  "end.dateTime",
  "end.date",
  "hangoutLink",
  "location",
  "description",
  "conferenceData.entryPoints.uri",
  "attendees.self",
  "attendees.responseStatus",
  "nextPageToken",
  "nextSyncToken",
  "items",
  "selected",
  "primary",
]);

/** Whole-string / secret-like value patterns (not substrings of structural keys). */
const FORBIDDEN_VALUE =
  /\b(authorization|password|secret|pkce|verifier)\b|meet\.google|@[\w.-]+\.[a-z]{2,}/i;
const FORBIDDEN_KEYS = new Set([
  "token",
  "accessToken",
  "refreshToken",
  "authorization",
  "password",
  "secret",
  "email",
  "title",
  "description",
  "pkce",
  "verifier",
]);

export function synthesizePagedResponse(pageCount, eventCountPerPage) {
  const pages = [];
  for (let p = 0; p < pageCount; p++) {
    const items = Array.from({ length: eventCountPerPage }, (_, i) => ({
      id: `evt-${p}-${i}`,
      status: "confirmed",
      summary: `Synthetic ${p}-${i}`,
      start: { dateTime: "2026-07-30T10:00:00.000Z" },
      end: { dateTime: "2026-07-30T11:00:00.000Z" },
      hangoutLink: "https://meet.example.test/abc",
      location: null,
      description: null,
      conferenceData: { entryPoints: [{ uri: "https://meet.example.test/abc" }] },
      attendees: [{ self: true, responseStatus: "accepted" }],
    }));
    pages.push({
      items,
      nextPageToken: p < pageCount - 1 ? `page-${p + 1}` : undefined,
      byteLength: JSON.stringify({ items }).length,
    });
  }
  return pages;
}

export function flattenPages(pages) {
  const events = [];
  let pageTokensSeen = 0;
  for (const page of pages) {
    if (typeof page.nextPageToken === "string") pageTokensSeen += 1;
    for (const item of page.items ?? []) events.push(item.id);
  }
  return { eventIds: events, pageTokensSeen, pageCount: pages.length };
}

export function compareShadow(a, b) {
  if (
    a.calendarCount !== undefined &&
    b.calendarCount !== undefined &&
    a.calendarCount !== b.calendarCount
  ) {
    return "calendar-mismatch";
  }
  if (a.calendarIds && b.calendarIds && a.calendarIds.join("|") !== b.calendarIds.join("|")) {
    return "calendar-mismatch";
  }
  if (a.pageCount !== b.pageCount) return "page-count-mismatch";
  if (a.rawEventCount !== undefined && b.rawEventCount !== undefined) {
    if (a.rawEventCount !== b.rawEventCount) return "event-mismatch";
  } else if (a.eventIds.join("|") !== b.eventIds.join("|")) {
    return "event-mismatch";
  }
  if (a.errorClass !== b.errorClass) return "error-mismatch";
  return null;
}

/**
 * Reject secret-like free-form strings and exact forbidden keys.
 * Structural field-path inventories (mappingFields) are allowlisted.
 */
export function redactTrace(row, options = {}) {
  const allowFieldPaths = options.allowFieldPaths === true;
  function walk(value, keyPath) {
    if (typeof value === "string") {
      if (allowFieldPaths && keyPath.includes("mappingFields")) return;
      if (FORBIDDEN_VALUE.test(value)) {
        throw new Error(`forbidden value at ${keyPath}`);
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${keyPath}[${i}]`));
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        if (FORBIDDEN_KEYS.has(k)) {
          throw new Error(`forbidden key: ${k}`);
        }
        walk(v, keyPath ? `${keyPath}.${k}` : k);
      }
    }
  }
  walk(row, "");
  return row;
}

const WARMUPS = 3;
const PAIRS = 10;
/** With fewer comparisons than this the run has measured too little to say anything. */
export const MIN_VALID_PAIRS = 8;

const RETAINED_CRITERIA = Object.freeze({
  medianBytesImproveAtLeastPct: 15,
  p95LatencyRegressAtMostPct: 5,
  p95LatencyRegressAtMostMs: 25,
  maxCoefficientOfVariation: 0.1,
});

/** The two sides of a pair: whole resources, and only what the app asks for. */
const WITHOUT_FIELDS = {};
const WITH_FIELDS = { fields: { calendarList: CALENDAR_LIST_FIELDS, events: EVENT_FIELDS } };

/** Median size and latency of one complete poll: the calendar list and all event pages. */
function summarizeSide(snapshots) {
  const latency = summarizeDurations(snapshots.map((snapshot) => snapshot.durationMs));
  const bytes = summarizeDurations(snapshots.map((snapshot) => snapshot.decodedBytes));
  return {
    medianDecodedBytes: bytes.p50,
    p50LatencyMs: latency.p50,
    p95LatencyMs: latency.p95,
    coefficientOfVariation: latency.coefficientOfVariation,
  };
}

/**
 * Fetch the calendar twice per pair, once without and once with the app's `fields` selector.
 * A pair counts only if both attempts read every page.
 * An authentication failure ends the run, because no later attempt can succeed.
 */
export async function runPairedShadows(accessToken, list = shadowListSelectedCalendarsAndEvents) {
  const failedAttempts = {};
  const validPairs = [];
  let mismatch = null;

  const attempt = async (side) => {
    const snapshot = await list(accessToken, side);
    const { errorClass } = snapshot;
    if (errorClass !== null) failedAttempts[errorClass] = (failedAttempts[errorClass] ?? 0) + 1;
    return snapshot;
  };

  for (let i = 0; i < WARMUPS && !failedAttempts.auth; i++) await attempt(WITH_FIELDS);
  for (let i = 0; i < PAIRS && !failedAttempts.auth; i++) {
    // The second request may find Google's caches warm, so the sides take turns at going first.
    const swapped = i % 2 === 1;
    const first = await attempt(swapped ? WITH_FIELDS : WITHOUT_FIELDS);
    if (failedAttempts.auth) break;
    const second = await attempt(swapped ? WITHOUT_FIELDS : WITH_FIELDS);
    if (first.errorClass !== null || second.errorClass !== null) continue;
    const [a, b] = swapped ? [second, first] : [first, second];
    validPairs.push([a, b]);
    mismatch = compareShadowSnapshots(a, b) ?? compareShadow(a, b) ?? mismatch;
  }

  const counts = {
    pairs: PAIRS,
    warmups: WARMUPS,
    validPairs: validPairs.length,
    minValidPairs: MIN_VALID_PAIRS,
    failedAttempts,
    mismatch,
  };
  if (failedAttempts.auth || validPairs.length < MIN_VALID_PAIRS) return counts;

  const withoutFields = summarizeSide(validPairs.map(([a]) => a));
  const withFields = summarizeSide(validPairs.map(([, b]) => b));
  const [, last] = validPairs[validPairs.length - 1];
  return {
    ...counts,
    withoutFields,
    withFields,
    medianBytesImprovePct: improvementPct(
      withoutFields.medianDecodedBytes,
      withFields.medianDecodedBytes,
    ),
    last: {
      calendarCount: last.calendarCount,
      pageCount: last.pageCount,
      eventCount: last.rawEventCount,
    },
  };
}

function improvementPct(before, after) {
  return ((before - after) / before) * 100;
}

/** What the paired run allows us to say, and how the script exits. */
export function concludeLive(live) {
  if (live.failedAttempts.auth) {
    return { status: "blocked", reason: "bench-credential-auth-failed", exitCode: 0 };
  }
  if (live.validPairs < live.minValidPairs) {
    return { status: "blocked", reason: "too-few-valid-pairs", exitCode: 0 };
  }
  if (live.mismatch) {
    return {
      status: "rejected",
      reason: `paired-shadow-mismatch:${live.mismatch}`,
      exitCode: 1,
    };
  }
  const reason = missedCriterion(live);
  return reason === null
    ? { status: "retained", reason: "thresholds-met", exitCode: 0 }
    : { status: "rejected", reason, exitCode: 0 };
}

/** The first of the `RETAINED_CRITERIA` that the selector misses, or null. */
function missedCriterion({ withoutFields, withFields, medianBytesImprovePct }) {
  const tooVaried = [withoutFields, withFields].some(
    ({ coefficientOfVariation: cv }) =>
      cv !== null && cv >= RETAINED_CRITERIA.maxCoefficientOfVariation,
  );
  if (tooVaried) return "variance-invalid";
  if (medianBytesImprovePct < RETAINED_CRITERIA.medianBytesImproveAtLeastPct) {
    return "bytes-improvement";
  }
  const [before, after] = [withoutFields.p95LatencyMs, withFields.p95LatencyMs];
  const slower =
    after - before > RETAINED_CRITERIA.p95LatencyRegressAtMostMs ||
    -improvementPct(before, after) > RETAINED_CRITERIA.p95LatencyRegressAtMostPct;
  return slower ? "p95-latency-regression" : null;
}

async function main() {
  const token = process.env["GOGMEET_GOOGLE_BENCH_TOKEN"];
  const evidenceDir = resolveOutputDir(
    process.argv.slice(2),
    "gogmeet-performance/task-10-google-measurement",
  );

  const pages = synthesizePagedResponse(3, 5);
  const flat = flattenPages(pages);
  const syntheticBytes = pages.map((p) => p.byteLength);
  const syntheticLatencies = pages.map((_, i) => 12 + i * 3);

  let conclusion = { status: "blocked", reason: "missing-bench-credential-env", exitCode: 0 };
  let live = null;

  if (token && token.length > 0) {
    live = await runPairedShadows(token);
    conclusion = concludeLive(live);
    if (conclusion.exitCode !== 0) process.stderr.write(`[perf:google] ${conclusion.reason}\n`);
  }

  const receipt = buildReceipt({
    status: conclusion.status,
    reason: conclusion.reason,
    flat,
    syntheticBytes,
    syntheticLatencies,
    live,
  });
  writeReceiptJson(evidenceDir, receipt);
  process.exit(conclusion.exitCode);
}

function buildReceipt({ status, reason, flat, syntheticBytes, syntheticLatencies, live }) {
  const sortedLat = [...syntheticLatencies].sort((a, b) => a - b);
  return redactTrace(
    {
      version: 1,
      experiment: "google-polling",
      status,
      reason,
      platform: process.platform,
      arch: process.arch,
      mappingFields: MAPPING_FIELDS,
      synthetic: {
        pageCount: flat.pageCount,
        eventCount: flat.eventIds.length,
        pageTokensSeen: flat.pageTokensSeen,
        transferredBytes: syntheticBytes.reduce((a, b) => a + b, 0),
        p50LatencyMs: percentile(sortedLat, 50),
        p95LatencyMs: percentile(sortedLat, 95),
        coefficientOfVariation: coefficientOfVariation(syntheticLatencies),
      },
      live,
      retainedCriteria: RETAINED_CRITERIA,
      productChange: "none",
    },
    { allowFieldPaths: true },
  );
}

if (isMainScript(import.meta.url)) {
  main().catch(() => {
    process.stderr.write("[perf:google] fatal (redacted)\n");
    process.exit(1);
  });
}
