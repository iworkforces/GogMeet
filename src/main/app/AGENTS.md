# App Bootstrap

**Parent:** `src/main/AGENTS.md`

## Overview

`app/` owns main-process startup, shutdown, IPC registration, and private packaged measurement probe dispatch. `src/main/index.ts` selects normal lifecycle or a validated probe mode.

## Files

| File                            | Exports                                                                     | Role                                                                                                                            |
| ------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `lifecycle.ts`                  | `initializeApp`, `shutdownApp`, `getActiveAppGraph`, `InitializeAppOptions` | Creates and stores `AppGraph`, owns init order and teardown. `probeSafe` suppresses external mutators during the startup probe. |
| `ipc.ts`                        | `registerIpcHandlers(win, graph)`                                           | Registers graph-backed handlers from `ipc-handlers/`.                                                                           |
| `performance-probe-contract.ts` | `PERF_PROBE_MODES`, preflight and user-data validation                      | Finite private packaged-probe contract.                                                                                         |
| `performance-probe.ts`          | `preflightOrBlock`, `runStartupProbe`, `runNamedProbeSurface`               | Runs preflight, dispatches named surfaces, and flushes the fixed trace.                                                         |
| `performance-probes/*`          | tray, alert, safe-storage drivers                                           | Surface drivers that use synthetic meeting, calendar, and token values.                                                         |

## Lifecycle ownership

- `initializeApp()` calls `createAppGraph()` and stores `activeGraph` before IPC or dependent subsystem work.
- The graph supplies calendar, settings, scheduler, watcher, join, and opener surfaces to lifecycle, tray, shortcuts, and IPC. Lifecycle still owns process-wide wiring such as display horizon, power, notifications, auto-launch, and updater initialization.
- Settings load before the tray, and the tray exists before the calendar permission check starts. Nothing in an ordinary launch may wait for that check: on macOS it ends when the user answers. Only Darwin may request a not-determined permission during lifecycle. Windows OAuth remains user initiated from tray or Settings.
- Display-horizon wiring comes before scheduler start and calls `graph.scheduler.republishUiForDisplayTick()` plus an unforced `requestTrayRebuild()`. This repushes display state and never arms automation.
- `resume` and `unlock` drop the permission cache, revive the watcher, and poll with reason `wake`; `suspend` calls `graph.scheduler.cancelWakeRetry()`. Battery and AC changes poll with reason `power`.
- Shutdown removes power and display-horizon wiring, destroys alert, settings, about, and update windows, stops the active graph's scheduler and watcher, unregisters shortcuts, then clears `activeGraph`. Before initialization, graph teardown is a no-op.
- `probeSafe` suppresses power, shortcuts, notification permission, auto-launch, and updater work. It is startup-probe lifecycle behavior, not a general reduced product mode.

## Packaged measurement probes

- `GOGMEET_PERF_PROBE` accepts only `startup`, `tray`, `alert`, or `safe-storage`. Any set probe environment prevents normal boot, even when its value fails validation.
- `preflightOrBlock()` validates packaged status, `GOGMEET_PERF_TRACE=1`, and the Electron user-data directory before any probe surface starts. The directory must be a real directory below `os.tmpdir()` and both its requested and resolved leaf names must start with `gogmeet-perf-probe-`.
- Invalid preflight blocks the dispatcher. Calendar factory preflight also throws before EventKit, Google, token, or cache adapters can run. `index.ts` owns probe mode selection and the exit path.
- Startup runs the production lifecycle with `probeSafe`, then `runStartupProbe()` waits for `graph.scheduler.whenFirstPollSettled()`, records suppressed external phases as `not-exercised`, and flushes once. A failed phase or first poll is an `error` row and exit code 1. A first poll without an end leaves no trace after `FIRST_POLL_LIMIT_MS`.
- Tray loads the settings, then runs production `setupTray`, main-bus updates, and forced rebuilds with synthetic events. It marks each request with a `tray-request` row; only `tray.ts` writes `tray-rebuild` rows.
- Alert shows one synthetic meeting at a time through production `showAlert`, waits for the window's `show`, dismisses it through `captureAlertPresentation` and `handleAlertDismissal`, and waits for `hide`. Its destroy-between sequence is a measurement baseline, not normal product behavior.
- Safe-storage runs real encrypted Google-token and offline-cache adapters with synthetic values, including corruption preservation checks.
- Named surfaces have a 75-second budget and flush their fixed JSONL trace at completion or failure.

## Rules

- Keep lifecycle and probe dispatch in `app/`; do not move provider, scheduler, window, or infrastructure behavior here.
- Both `lifecycle.ts` and `ipc.ts` are called from `index.ts` and tests.
- Fatal initialization shows an error box and quits. Lifecycle aggregates non-fatal failures. With `probeSafe` it does neither and only returns `null`, so that `index.ts` sets the exit code.
- Run a step with a startup phase through `tracePhase` or `tracePhaseAsync`, so that a throw is recorded as `error`.
- The packaged updater initializes last among normal non-critical init work and is inactive for unpackaged and portable builds.
