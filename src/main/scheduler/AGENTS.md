# Scheduler — Auto-Open Browser Before Meetings

Polls the calendar, arms per-event timers, and opens join URLs. Outside this folder, import `facade.ts` or use `graph.scheduler`. Inside, do not import `facade.ts` (cycles).

## Files

| File | Role |
|------|------|
| `facade.ts` | `createSchedulerFacade`. `resetRuntimeState` lives here |
| `runtime.ts` | `SchedulerRuntime`, `createSchedulerRuntime` |
| `index.ts` | `scheduleEvents(runtime, events)` → `planSchedule` → `interpretSchedulePlan`. Internal re-exports, not a package barrel |
| `core/plan-schedule.ts` | Pure decisions. No Electron or timers. Drops all-day events |
| `core/schedule-types.ts` | `ScheduleAction` / `SchedulePlan` / `ScheduleSnapshot` |
| `adapters/interpret-schedule.ts` | Applies the plan. Must not import `facade.ts` |
| `poll.ts` | `refreshCalendarPublication`; arms horizon; schedules live complete; else `suspendAutomation` |
| `suspend-automation.ts` | Cancels auto timers; keeps `lastKnownEvents` |
| `purge-calendar-data.ts` | Suspends, then drops known events, tray list, horizon, and any poll in flight |
| `wake-retry.ts` | Retries after a `wake` poll without a complete result: 10, 20 and 40 s, once per wake |
| `cancel-pending-browser-open.ts` | `cancelPendingBrowserOpenForState` |
| `browser-timer.ts` | Open + optional Notification. Does not write `scheduledEventData` |
| `alert-timer.ts` | Alert `alertLeadSeconds` before open. Reads the title from the snapshot when it fires |
| `title-countdown.ts` | Upcoming tray title inside `TITLE_BEFORE_MS`. Silent while a meeting is in progress |
| `countdown.ts` | In-meeting title. End timers hop in steps of `MAX_TIMEOUT_MS` |
| `late-join.ts` | `isLateJoinEligible`, `browserOpenDeadlineMs`, `TIMER_TOLERANCE_MS` |
| `state/` | See `state/AGENTS.md` |

`ScheduleAction` includes `set-snapshot`, `update-snapshot`, `start-in-meeting`, `update-title-only`, arm/cancel for browser, alert, and title, plus fired/in-meeting bookkeeping. The interpreter writes `scheduledEventData` from `set-snapshot`, `start-in-meeting`, and `update-snapshot`. Only `cancel-alert`, `set-snapshot`, and `delete-snapshot` revoke an alert owner, so a rename keeps the alert.

## Public API

| Method | Contract |
|--------|----------|
| `start()` | Bumps `pollEpoch`, polls, arms the interval |
| `stop(options?)` | Cancels refresh, `resetRuntimeState`, clears tray title |
| `restart()` | `stop({ preserveFiredState: true })` then start. Timing keys use this |
| `forcePoll({ reason })` | `user` skips the 10s coalesce. `auto` / `watch` / `power` / `wake` coalesce. `wake` also arms the retries |
| `cancelWakeRetry()` | Drops the retries of the last wake. `stop()` and `purgeCalendarData()` do it too |
| `whenFirstPollSettled()` | Resolves with `ok` or `error` after the `first-poll` row. Cancelled polls do not count. Only the startup probe waits for it |
| `republishUiForDisplayTick()` | Re-pushes the last publication. No fetch |
| `cancelPendingBrowserOpen(id)` | Cancels the browser timer and marks the event fired |
| `getLastKnownEvents()` | Last `CalendarResult` for join |
| `purgeCalendarData()` | Explicit disconnect only. Keeps the poll loop and fired entries |

Poll interval: 2 min AC / 4 min battery. `openBeforeMinutes` is 0–10. Quiet hours mute alert show and Notification only. Late-join grace defaults to 0. Schedule-ahead cap is 24h. `TIMER_TOLERANCE_MS` is 5s: an open may run that long after its due time (so "At start" works with zero grace), an alert that long after the start. `FIRED_EVENT_TTL_MS` is 15 min. Consecutive-error warn threshold is 3; the counter caps at 4. The first settled poll emits startup `first-poll` when tracing, as `error` after an error result or an exception; partial and offline results are `ok`.

## Automation

| Result | Poll |
|--------|------|
| Live complete | `scheduleEvents` |
| Live partial or offline-cache | `suspendAutomation`; keep events for display and `graph.join.byId` |
| Error `permission-denied` | `suspendAutomation`, then `handlePollFailure`; keep events for joins |
| Any other error | `handlePollFailure` in `poll.ts`; armed timers stay |
| Three errors in a row | Tray countdowns cleared. The next complete result brings them back and leaves open and alert timers alone |

Display horizon is `system/display-horizon.ts`. It never opens URLs. Auto-open suppression uses `firedEvents` / `cancelPendingBrowserOpen`, never title-countdown `cancelledEvents`. The opener is the one injected into `createSchedulerFacade`. URL construction uses `buildMeetUrl()`.
