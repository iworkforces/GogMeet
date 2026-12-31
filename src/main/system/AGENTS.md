# System — OS Integration Adapters

Leaf modules wrapping Electron/OS platform APIs. Mostly one OS surface per file. Lifecycle/orchestration stays in `app/lifecycle.ts`.

## FILES

| File                 | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `power.ts`           | Battery-aware `getPollInterval()` (2min AC / 4min battery), ref-counted sleep prevention, `initPowerManagement(onChange: PowerChangeReason)`, `initPowerEvents` / `isOnBattery`. Reasons: `battery` \| `ac` \| `suspend` \| `resume` \| `unlock`. `resume` and `unlock` within 30 s are one wake. Lifecycle maps battery/AC to `forcePoll({ reason: "power" })`, a wake to `forcePoll({ reason: "wake" })` and `suspend` to `cancelWakeRetry()` (no full scheduler restart).                                                                                                                                                                        |
| `display-horizon.ts` | Single wall-clock timer: `setDisplayHorizonEvents` / `clearDisplayHorizon` / `onDisplayHorizonTick`; also ticks at local midnight; lifecycle wires ticks to `graph.scheduler.republishUiForDisplayTick()` plus an unforced tray rebuild, with no automation                                                                                                                                                                                                                                                                           |
| `auto-launch.ts`     | Login items: `getAutoLaunchStatus` / `setAutoLaunch` / `syncAutoLaunch` via `app.setLoginItemSettings()`; passes `PORTABLE_EXECUTABLE_FILE` as `path` in the Windows portable build                                                                                                                                                                                                                                                                                                                                                                                          |
| `auto-updater.ts`    | `initAutoUpdater()` (quiet background check ~5s after launch, then daily; hourly after a failure or skip; wall clock compared every 15 min, so one check after sleep) + `checkForUpdatesManual()` (native update window + tray labels) + `getUpdaterMenuPresentation()`; install policy `full` \| `feed-only` \| portable/unpackaged; mac full only with **Developer ID**; single-flight check with a deadline, stalled downloads canceled; portable via `PORTABLE_EXECUTABLE_*` / `GOGMEET_PORTABLE=1`; **`beginUpdateDialogSession` each manual entry**; dialogs via `windows/update-window.ts` (`presentUpdateDialog` default; injectable `showMessageBox` for tests) |
| `notification.ts`    | `checkNotificationPermission` asks once per profile, after the calendar question, through `presentUpdateDialog` + `getNotificationSettingsDeepLink` (`x-apple…` / `ms-settings:…`)                                                                                                                                                                                                                                                                                                                                                                                            |
| `shortcuts.ts`       | `registerShortcuts(graph)` — CmdOrCtrl+Shift+M joins next meeting via `pickJoinTarget` + `graph.join.byId`; presses are ignored while its own join is running                                                                                                                                                                                                                                                                                                                                     |

## CONVENTIONS

- Prefer leaf modules with narrow dependencies.
- Each `init*` / `register*` is called from lifecycle (or settings IPC for auto-launch sync).
- OS branching via `platform/os.ts`.
- Shortcuts take `AppGraph` (not free-function calendar/scheduler imports).

## ANTI-PATTERNS

- Never import scheduler internals (`index`, `state`, `poll`) — facade or graph only.
- Never call `allowSleep()` without a matching prior `preventSleep()`.
- Never request notification permission here; `notification.ts` is probe-only.
- Never **download/install** outside `getUpdateInstallPolicy().kind === "full"` (feed-only/portable/unpackaged may still show explain dialogs). A background `error` must leave `ready-to-install` in place when `readyVersion` is set.
- Manual check surfaces the native **update window** (aurora; `phase` is `checking` or `result`, and download stays on `checking`; session dismiss tracking; sticky-dismiss cleared per tray entry). Background checks stay log-only (no Restart spam) and join single-flight with manual.
- Every request goes through `runCheckForUpdates`. After a deadline `abandonRequest` closes the updater session's connections and ignores whatever still arrives; no new check starts until electron-updater lets the old request go.
- `before-quit-for-update` is listened to once, on Electron's own `autoUpdater`, and only sets `setUpdateInstalling(true)`; any updater error clears it. Never run `shutdownApp` from it: the install may still fail.
- macOS **full** only when `codesign` reports Developer ID Application (not ad-hoc). Otherwise **feed-only**: no autoDownload / autoInstallOnAppQuit; Open Releases. A `codesign` timeout or launch error is no answer: feed-only for that check, never cached, asked again by the next one.
- Windows: `publisherName` absent skips Authenticode (sha512 still enforced); `GOGMEET_UNSIGNED=1` forces skip only when packaged (dogfood).
- Releases open: allowlisted `shell.openExternal` to pinned `github.com/iWorkforces/GogMeet/releases` only.
- Never call raw `shell.openExternal` for meetings from shortcuts — use `graph.join.byId`.
- Do not hard-code macOS-only settings URIs in `notification.ts`; use `getNotificationSettingsDeepLink()`.
