# Show the tray before the calendar permission check

**Status:** Implemented on `develop`; one release check is open (see below)
**Supersedes:** the phase-evidence gate for the permission part of "Startup reorder" in `docs/performance/packaging-startup-notes.md`. Deferring the updater still needs that evidence.

## Why now

The tray icon is the only visible part of GogMeet, and startup created it after the calendar permission check. On a first run that check opens the macOS dialog, and the request has no deadline: it ends when somebody answers. Until then nothing was on screen. That is a defect and not a speed-up, so no measurement receipt decides it.

## The order

1. `createAppGraph`, provider warm-up, IPC handlers.
2. Settings load. The tray menu and the login item need the settings, so a load that throws still ends the launch.
3. Tray.
4. The permission check starts and nothing waits for it. Scheduler, watcher, power, shortcuts, login item and updater follow in the same turn of the event loop, in the order they had before.
5. When the permission check has ended, a first launch asks about notifications.

## Must stay true

- `shouldAutoRequestPermission()` alone decides whether startup asks for access. It is false on Windows, so no Google sign-in opens during startup.
- One undecided permission leads to one macOS prompt. The first poll and the check share the request in `src/main/calendar/providers/darwin-eventkit.ts`.
- When the user grants access, one poll with reason `user` follows, unless the app has quit in the meantime.
- No step opens `dialog.showMessageBox` without a window. On macOS it stops the main process until somebody answers, so the menu would not open and no meeting would appear. The question about notifications and the message about damaged settings use `presentUpdateDialog`.
- The permission check always reads the status first, because that has a deadline and the request has none. A calendar service that hangs then costs one failed poll and not every later one.
- Until something is known, the menu says "Checking your calendar…" and still offers Refresh, Settings and Quit. The next status event replaces that line.
- A check that fails is logged like any other startup problem. It cannot be part of the startup error dialog, because the launch is over by then.

## Reading the trace

`settings-permission` has two rows per launch: the settings load before the tray, and the permission check after it. `perf:startup` adds them up, so the phase stays comparable with older receipts and does not contain the tray. In an ordinary first run the second row lasts as long as the macOS dialog is open. The startup probe never opens that dialog, and only the probe waits for the check, because it ends the app right after startup.

## Open release check

Install a signed build on a Mac that never had GogMeet, start it and leave the calendar dialog open. The icon must be there, its menu must offer Settings and Quit, and the meetings must appear after access is granted, without a click. Close this plan when that has passed.
