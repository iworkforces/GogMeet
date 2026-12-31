import { describe, it, expect } from "vitest";
import { planSchedule } from "../../src/main/scheduler/core/plan-schedule.js";
import type {
  SchedulePlan,
  ScheduleSnapshot,
  ScheduledEventSnapshot,
} from "../../src/main/scheduler/core/schedule-types.js";
import { TIMER_TOLERANCE_MS } from "../../src/main/scheduler/late-join.js";
import type { FiredEntry } from "../../src/main/scheduler/state/state-timers.js";
import {
  createMockEvent,
  asTestEventId,
  asTestIsoUtc,
  asTestMeetUrl,
} from "../helpers/test-utils.js";
import { DEFAULT_SETTINGS } from "../../src/domain/entities/settings.js";
import type { EventId } from "../../src/domain/entities/brand.js";
import type { MeetingEvent } from "../../src/domain/entities/meeting-event.js";

function emptySnapshot(overrides: Partial<ScheduleSnapshot> = {}): ScheduleSnapshot {
  return {
    firedEvents: new Map(),
    alertFiredEvents: new Map(),
    pendingBrowserIds: new Set(),
    scheduledEventData: new Map(),
    inMeetingIds: new Set(),
    activeTitleEventId: null,
    armedTitleIds: new Set(),
    previousActiveIds: new Set(),
    ...overrides,
  };
}

describe("planSchedule", () => {
  const now = Date.parse("2026-06-18T12:00:00.000Z");
  const settings = {
    ...DEFAULT_SETTINGS,
    openBeforeMinutes: 1,
    autoOpenEnabled: true,
    windowAlert: true,
    alertLeadSeconds: 60,
    nativeNotifications: true,
    quietHoursEnabled: false,
    lateJoinGraceMinutes: 0,
  };

  it("arms browser, alert, and title for a future meeting with URL", () => {
    const start = now + 10 * 60_000;
    const event = createMockEvent({
      id: asTestEventId("e1"),
      startDate: new Date(start).toISOString(),
      endDate: new Date(start + 30 * 60_000).toISOString(),
      meetUrl: asTestMeetUrl("https://meet.google.com/abc-def-ghi"),
    });

    const plan = planSchedule([event], settings, now, emptySnapshot(), {
      lateJoinGraceMs: 0,
    });

    const types = plan.actions.map((a) => a.type);
    expect(types).toContain("set-snapshot");
    expect(types).toContain("arm-browser");
    expect(types).toContain("arm-alert");
    expect(types).toContain("arm-title");
    expect(plan.activeIds.has(event.id)).toBe(true);
    // Snapshot must precede alert/title/browser so non-browser paths have state.
    const snapshotIdx = types.indexOf("set-snapshot");
    expect(snapshotIdx).toBeLessThan(types.indexOf("arm-alert"));
    expect(snapshotIdx).toBeLessThan(types.indexOf("arm-browser"));
    expect(snapshotIdx).toBeLessThan(types.indexOf("arm-title"));
  });

  it("with autoOpenEnabled=false: sets snapshot and arms alert/title, never browser", () => {
    const start = now + 10 * 60_000;
    const event = createMockEvent({
      id: asTestEventId("e1"),
      startDate: new Date(start).toISOString(),
      endDate: new Date(start + 30 * 60_000).toISOString(),
      meetUrl: asTestMeetUrl("https://meet.google.com/abc-def-ghi"),
    });
    const disabled = { ...settings, autoOpenEnabled: false };

    const plan = planSchedule([event], disabled, now, emptySnapshot(), {
      lateJoinGraceMs: 0,
    });

    const types = plan.actions.map((a) => a.type);
    expect(types).toContain("set-snapshot");
    expect(types).toContain("arm-alert");
    expect(types).toContain("arm-title");
    expect(types).not.toContain("arm-browser");

    const setSnap = plan.actions.find((a) => a.type === "set-snapshot");
    expect(setSnap).toMatchObject({
      type: "set-snapshot",
      eventId: event.id,
      snapshot: {
        title: event.title,
        meetUrl: event.meetUrl,
        startMs: start,
        endMs: start + 30 * 60_000,
        openAtMs: start - 60_000,
      },
    });
  });

  it("with autoOpenEnabled=false: identical second plan skips re-arm when snapshot present", () => {
    const start = now + 10 * 60_000;
    const openAtMs = start - 60_000;
    const event = createMockEvent({
      id: asTestEventId("e1"),
      startDate: new Date(start).toISOString(),
      endDate: new Date(start + 30 * 60_000).toISOString(),
      meetUrl: asTestMeetUrl("https://meet.google.com/abc-def-ghi"),
    });
    const disabled = { ...settings, autoOpenEnabled: false };

    const first = planSchedule([event], disabled, now, emptySnapshot(), {
      lateJoinGraceMs: 0,
    });
    expect(first.actions.some((a) => a.type === "set-snapshot")).toBe(true);

    const afterFirst = emptySnapshot({
      scheduledEventData: new Map([
        [
          event.id,
          {
            title: event.title,
            meetUrl: event.meetUrl,
            openAtMs,
            startMs: start,
            endMs: start + 30 * 60_000,
          },
        ],
      ]),
      armedTitleIds: new Set([event.id]),
      previousActiveIds: new Set([event.id]),
    });
    const second = planSchedule([event], disabled, now, afterFirst, {
      lateJoinGraceMs: 0,
    });
    const secondTypes = second.actions.map((a) => a.type);
    expect(secondTypes).not.toContain("set-snapshot");
    expect(secondTypes).not.toContain("arm-alert");
    expect(secondTypes).not.toContain("arm-title");
    expect(secondTypes).not.toContain("arm-browser");
  });

  it("skips all-day events", () => {
    const event = createMockEvent({
      id: asTestEventId("e1"),
      isAllDay: true,
      meetUrl: asTestMeetUrl("https://meet.google.com/abc-def-ghi"),
    });
    const plan = planSchedule([event], settings, now, emptySnapshot(), {
      lateJoinGraceMs: 0,
    });
    expect(plan.actions.some((a) => a.type === "arm-browser")).toBe(false);
    expect(plan.activeIds.size).toBe(0);
  });

  it("emits clear-fired on start-time change after already fired", () => {
    const id = asTestEventId("e1");
    const start = now + 10 * 60_000;
    const event = createMockEvent({
      id,
      startDate: new Date(start).toISOString(),
      endDate: new Date(start + 30 * 60_000).toISOString(),
      meetUrl: asTestMeetUrl("https://meet.google.com/abc-def-ghi"),
    });
    const prevStart = start - 5 * 60_000;
    const snapshot = emptySnapshot({
      firedEvents: new Map([[id, { startMs: prevStart, expiresAt: now }]]),
      scheduledEventData: new Map([
        [
          id,
          {
            title: event.title,
            meetUrl: event.meetUrl,
            openAtMs: prevStart - 60_000,
            startMs: prevStart,
            endMs: prevStart + 30 * 60_000,
          },
        ],
      ]),
    });

    const plan = planSchedule([event], settings, now, snapshot, { lateJoinGraceMs: 0 });
    expect(plan.actions.some((a) => a.type === "clear-fired" && a.eventId === id)).toBe(true);
    expect(plan.actions.some((a) => a.type === "arm-browser")).toBe(true);
  });

  it("emits update-title-only for title change when event owns tray title", () => {
    const id = asTestEventId("e1");
    const start = now + 10 * 60_000;
    const openAtMs = start - 60_000;
    const event = createMockEvent({
      id,
      title: "New title",
      startDate: new Date(start).toISOString(),
      endDate: new Date(start + 30 * 60_000).toISOString(),
      meetUrl: asTestMeetUrl("https://meet.google.com/abc-def-ghi"),
    });
    const snapshot = emptySnapshot({
      activeTitleEventId: id,
      scheduledEventData: new Map([
        [
          id,
          {
            title: "Old title",
            meetUrl: event.meetUrl,
            openAtMs,
            startMs: start,
            endMs: start + 30 * 60_000,
          },
        ],
      ]),
    });

    const plan = planSchedule([event], settings, now, snapshot, { lateJoinGraceMs: 0 });
    expect(plan.actions.some((a) => a.type === "update-title-only")).toBe(true);
    expect(plan.actions.some((a) => a.type === "arm-browser")).toBe(false);
  });

  it("resyncs in-meeting countdown when endMs changes while already in progress", () => {
    const start = now - 10 * 60_000;
    const oldEnd = now + 20 * 60_000;
    const newEnd = now + 5 * 60_000;
    const event = createMockEvent({
      id: asTestEventId("e1"),
      startDate: new Date(start).toISOString(),
      endDate: new Date(newEnd).toISOString(),
      meetUrl: asTestMeetUrl("https://meet.google.com/abc-def-ghi"),
    });
    const snapshot = emptySnapshot({
      inMeetingIds: new Set<EventId>([event.id]),
      scheduledEventData: new Map([
        [
          event.id,
          {
            title: event.title,
            meetUrl: event.meetUrl,
            openAtMs: start - 60_000,
            startMs: start,
            endMs: oldEnd,
          },
        ],
      ]),
      previousActiveIds: new Set<EventId>([event.id]),
    });

    const plan = planSchedule([event], settings, now, snapshot, { lateJoinGraceMs: 0 });
    const types = plan.actions.map((a) => a.type);
    expect(types).toContain("clear-in-meeting");
    expect(types).toContain("start-in-meeting");
    const startAction = plan.actions.find((a) => a.type === "start-in-meeting");
    expect(startAction).toMatchObject({ type: "start-in-meeting", endMs: newEnd });
  });

  it("arms enabled alert and notification during quiet hours", () => {
    const start = now + 10 * 60_000;
    const event = createMockEvent({
      id: asTestEventId("e1"),
      startDate: new Date(start).toISOString(),
      endDate: new Date(start + 30 * 60_000).toISOString(),
      meetUrl: asTestMeetUrl("https://meet.google.com/abc-def-ghi"),
    });
    const quietSettings = {
      ...settings,
      quietHoursEnabled: true,
      quietHoursStart: "00:00",
      quietHoursEnd: "23:59",
    };
    const plan = planSchedule([event], quietSettings, now, emptySnapshot(), {
      lateJoinGraceMs: 0,
    });
    expect(plan.actions.find((action) => action.type === "arm-alert")).toMatchObject({ event });
    expect(plan.actions.find((action) => action.type === "arm-browser")).toMatchObject({
      event,
      notify: true,
    });
  });

  it("does not arm disabled or previously fired alerts and keeps notifications disabled", () => {
    const start = now + 10 * 60_000;
    const event = createMockEvent({
      id: asTestEventId("e1"),
      startDate: new Date(start).toISOString(),
      endDate: new Date(start + 30 * 60_000).toISOString(),
      meetUrl: asTestMeetUrl("https://meet.google.com/abc-def-ghi"),
    });
    const disabled = { ...settings, windowAlert: false, nativeNotifications: false };
    const plan = planSchedule([event], disabled, now, emptySnapshot(), { lateJoinGraceMs: 0 });
    const fired = planSchedule(
      [event],
      settings,
      now,
      emptySnapshot({
        alertFiredEvents: new Map([[event.id, { startMs: start, expiresAt: now }]]),
      }),
      { lateJoinGraceMs: 0 },
    );

    expect(plan.actions.some((action) => action.type === "arm-alert")).toBe(false);
    expect(plan.actions.find((action) => action.type === "arm-browser")).toMatchObject({
      notify: false,
    });
    expect(fired.actions.some((action) => action.type === "arm-alert")).toBe(false);
  });

  it("uses only the notification flag for late join during quiet hours", () => {
    const start = now - 60_000;
    const event = createMockEvent({
      id: asTestEventId("late"),
      startDate: new Date(start).toISOString(),
      endDate: new Date(start + 30 * 60_000).toISOString(),
      meetUrl: asTestMeetUrl("https://meet.google.com/abc-def-ghi"),
    });
    const quietSettings = {
      ...settings,
      quietHoursEnabled: true,
      quietHoursStart: "00:00",
      quietHoursEnd: "23:59",
    };
    const enabled = planSchedule([event], quietSettings, now, emptySnapshot(), {
      lateJoinGraceMs: 120_000,
    });
    const disabled = planSchedule(
      [event],
      { ...quietSettings, nativeNotifications: false },
      now,
      emptySnapshot(),
      { lateJoinGraceMs: 120_000 },
    );

    expect(enabled.actions.find((action) => action.type === "arm-browser")).toMatchObject({
      event,
      delayMs: 0,
      notify: true,
    });
    expect(disabled.actions.find((action) => action.type === "arm-browser")).toMatchObject({
      notify: false,
    });
  });
});

describe("planSchedule occasions", () => {
  const MINUTE = 60_000;
  const now = Date.parse("2026-06-18T12:00:00.000Z");
  const id = asTestEventId("occasion");
  const settings = {
    ...DEFAULT_SETTINGS,
    openBeforeMinutes: 1,
    autoOpenEnabled: true,
    windowAlert: true,
    alertLeadSeconds: 60,
    lateJoinGraceMinutes: 0,
  };
  const atStart = { ...settings, openBeforeMinutes: 0 };

  function meetingAt(startMs: number, title = "Standup"): MeetingEvent {
    return createMockEvent({
      id,
      title,
      startDate: asTestIsoUtc(new Date(startMs).toISOString()),
      endDate: asTestIsoUtc(new Date(startMs + 30 * MINUTE).toISOString()),
    });
  }

  function planned(event: MeetingEvent, openBeforeMs = MINUTE): ScheduledEventSnapshot {
    const startMs = Date.parse(event.startDate);
    return {
      title: event.title,
      meetUrl: event.meetUrl,
      openAtMs: startMs - openBeforeMs,
      startMs,
      endMs: Date.parse(event.endDate),
    };
  }

  function firedFor(startMs: number | undefined): FiredEntry {
    return { startMs, expiresAt: now + 60 * MINUTE };
  }

  function typesOf(plan: SchedulePlan): string[] {
    return plan.actions.map((action) => action.type);
  }

  it("arms every timer for a moved meeting in the plan that clears its fired entries", () => {
    const oldEvent = meetingAt(now + MINUTE);
    const moved = meetingAt(now + 20 * MINUTE);
    const plan = planSchedule(
      [moved],
      settings,
      now,
      emptySnapshot({
        firedEvents: new Map([[id, firedFor(Date.parse(oldEvent.startDate))]]),
        alertFiredEvents: new Map([[id, firedFor(Date.parse(oldEvent.startDate))]]),
        scheduledEventData: new Map([[id, planned(oldEvent)]]),
      }),
      { lateJoinGraceMs: 0 },
    );

    const types = typesOf(plan);
    expect(types).toContain("clear-fired");
    expect(types).toContain("clear-alert-fired");
    expect(types.filter((type) => type === "arm-alert")).toHaveLength(1);
    expect(types.filter((type) => type === "arm-browser")).toHaveLength(1);
    expect(types.filter((type) => type === "arm-title")).toHaveLength(1);
    expect(types.indexOf("set-snapshot")).toBeLessThan(types.indexOf("arm-alert"));
  });

  it("arms a moved fired meeting again when no snapshot survived", () => {
    const plan = planSchedule(
      [meetingAt(now + 20 * MINUTE)],
      settings,
      now,
      emptySnapshot({
        firedEvents: new Map([[id, firedFor(now + MINUTE)]]),
        alertFiredEvents: new Map([[id, firedFor(now + MINUTE)]]),
      }),
      { lateJoinGraceMs: 0 },
    );

    expect(typesOf(plan)).toEqual(
      expect.arrayContaining(["clear-fired", "clear-alert-fired", "arm-alert", "arm-browser"]),
    );
  });

  it.each([
    ["the same start", now + 20 * MINUTE],
    ["an unknown start", undefined],
  ])("restores the snapshot and title but no open or alert for %s", (_label, firedStart) => {
    const plan = planSchedule(
      [meetingAt(now + 20 * MINUTE)],
      settings,
      now,
      emptySnapshot({ firedEvents: new Map([[id, firedFor(firedStart)]]) }),
      { lateJoinGraceMs: 0 },
    );

    const types = typesOf(plan);
    expect(types).toContain("set-snapshot");
    expect(types).toContain("arm-title");
    expect(types).not.toContain("arm-browser");
    expect(types).not.toContain("arm-alert");
    expect(types).not.toContain("clear-fired");
  });

  it("keeps an unknown fired start suppressing after the meeting moves", () => {
    const plan = planSchedule(
      [meetingAt(now + 20 * MINUTE)],
      settings,
      now,
      emptySnapshot({
        firedEvents: new Map([[id, firedFor(undefined)]]),
        scheduledEventData: new Map([[id, planned(meetingAt(now + 5 * MINUTE))]]),
      }),
      { lateJoinGraceMs: 0 },
    );

    expect(typesOf(plan)).not.toContain("arm-browser");
    expect(typesOf(plan)).not.toContain("clear-fired");
  });

  it.each([
    ["at the start instant", 0, true],
    ["just inside the tolerance", TIMER_TOLERANCE_MS - 1, true],
    ["past the tolerance", TIMER_TOLERANCE_MS, false],
  ])("with zero grace, a poll %s keeps a pending open: %s ms, %s", (_label, lateMs, kept) => {
    const event = meetingAt(now - lateMs);
    const plan = planSchedule(
      [event],
      atStart,
      now,
      emptySnapshot({
        pendingBrowserIds: new Set([id]),
        scheduledEventData: new Map([[id, planned(event, 0)]]),
      }),
      { lateJoinGraceMs: 0 },
    );

    expect(typesOf(plan).includes("cancel-browser")).toBe(!kept);
    expect(typesOf(plan)).not.toContain("arm-browser");
  });

  it.each([
    [0, true],
    [TIMER_TOLERANCE_MS, false],
  ])("keeps an on-time notification without a link: %i ms late, %s", (lateMs, kept) => {
    const event = { ...meetingAt(now - lateMs), meetUrl: undefined };
    const plan = planSchedule(
      [event],
      atStart,
      now,
      emptySnapshot({
        pendingBrowserIds: new Set([id]),
        scheduledEventData: new Map([[id, planned(event, 0)]]),
      }),
      { lateJoinGraceMs: 5 * MINUTE },
    );
    expect(typesOf(plan).includes("cancel-browser")).toBe(!kept);
  });

  it("never arms an open for a meeting first seen at its start with zero grace", () => {
    const plan = planSchedule([meetingAt(now)], atStart, now, emptySnapshot(), {
      lateJoinGraceMs: 0,
    });
    expect(typesOf(plan)).not.toContain("arm-browser");
  });

  it("replaces an open that is pending for another start when the meeting moves into its grace window", () => {
    const plan = planSchedule(
      [meetingAt(now - MINUTE)],
      settings,
      now,
      emptySnapshot({
        pendingBrowserIds: new Set([id]),
        scheduledEventData: new Map([[id, planned(meetingAt(now + 30 * MINUTE))]]),
      }),
      { lateJoinGraceMs: 5 * MINUTE },
    );

    const types = typesOf(plan);
    expect(types.indexOf("cancel-browser")).toBeGreaterThanOrEqual(0);
    expect(types.indexOf("cancel-browser")).toBeLessThan(types.indexOf("arm-browser"));
  });

  it("keeps an alert due at the start through a poll at that instant, unless the URL changed", () => {
    const event = meetingAt(now);
    const snapshot = emptySnapshot({ scheduledEventData: new Map([[id, planned(event, 0)]]) });
    const same = planSchedule([event], atStart, now, snapshot, { lateJoinGraceMs: 0 });
    const newUrl = planSchedule([{ ...event, meetUrl: undefined }], atStart, now, snapshot, {
      lateJoinGraceMs: 0,
    });
    const late = planSchedule([event], atStart, now + TIMER_TOLERANCE_MS, snapshot, {
      lateJoinGraceMs: 0,
    });

    expect(typesOf(same)).not.toContain("cancel-alert");
    expect(typesOf(newUrl)).toContain("cancel-alert");
    expect(typesOf(late)).toContain("cancel-alert");
  });

  it("arms only the title when an unchanged meeting in the title window lost its countdown", () => {
    const event = meetingAt(now + 20 * MINUTE);
    const known = { scheduledEventData: new Map([[id, planned(event)]]) };
    const lost = planSchedule([event], settings, now, emptySnapshot(known), { lateJoinGraceMs: 0 });
    const running = planSchedule(
      [event],
      settings,
      now,
      emptySnapshot({ ...known, armedTitleIds: new Set([id]) }),
      { lateJoinGraceMs: 0 },
    );

    expect(typesOf(lost).filter((type) => type.startsWith("arm-"))).toEqual(["arm-title"]);
    expect(typesOf(lost)).not.toContain("set-snapshot");
    expect(typesOf(running).filter((type) => type.startsWith("arm-"))).toEqual([]);
  });

  it.each([
    ["outside the title window", now + 31 * MINUTE, new Set<EventId>()],
    ["already in progress", now - MINUTE, new Set<EventId>([id])],
  ])("arms no title for an unchanged meeting %s", (_label, startMs, inMeetingIds) => {
    const event = meetingAt(startMs);
    const plan = planSchedule(
      [event],
      settings,
      now,
      emptySnapshot({ scheduledEventData: new Map([[id, planned(event)]]), inMeetingIds }),
      { lateJoinGraceMs: 0 },
    );
    expect(typesOf(plan)).not.toContain("arm-title");
  });

  it("updates only the snapshot and owned title when a meeting is renamed", () => {
    const event = meetingAt(now + 20 * MINUTE, "Old");
    const renamed = meetingAt(now + 20 * MINUTE, "New");
    const plan = planSchedule(
      [renamed],
      settings,
      now,
      emptySnapshot({
        scheduledEventData: new Map([[id, planned(event)]]),
        armedTitleIds: new Set([id]),
        activeTitleEventId: id,
        previousActiveIds: new Set([id]),
      }),
      { lateJoinGraceMs: 0 },
    );
    expect(typesOf(plan)).toEqual([
      "update-snapshot",
      "update-title-only",
      "prune-absent",
      "resolve-active-in-meeting",
    ]);
  });
});
