# Main Utils — Process Utilities

**Parent:** `src/main/AGENTS.md`

## FILES

| File                        | Role                                                                                   | Key Exports                                                                                                                                     |
| --------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser-window.ts`         | BrowserWindow config factory, CSP enforcement (incl. base-uri/object/frame/form)       | `SECURE_WEB_PREFERENCES`, `getPreloadPath()`, `loadWindowContent()`, `setupCspHeaders()`, `onPageLost()` (renderer gone or main-frame load failed)                                                        |
| `window-chrome.ts`          | Platform chrome + dialog canvas `#0d1117` + alert always-on-top                        | `DIALOG_BACKGROUND_COLOR`, `platformWindowChrome()`, `windowsSolidBackgroundColor()`, `bindWindowsThemeBackground()`, `applyAlertAlwaysOnTop()`, `removeDefaultMenu()` (not on macOS) |
| `secure-fs.ts`              | Replaces userData state files in one step; owner-only modes; per-path queue            | `writeSecureFile()`, `writeSecureFileSync()`, `removeSecureFile()`, `serializeByPath()`, `renameWithRetry()`, `isMissingFileError()`            |
| `packageInfo.ts`            | Lazy-load + cache `package.json`                                                       | `getPackageInfo()`, `PackageInfo`, `clearPackageInfoCache`, `isPackageInfoLoaded`                                                               |
| `log.ts`                    | Scoped loggers for `main.log` with fixed event names and allowlisted fields            | `configureMainLogging()`, `mainLog` and one logger per area, `loggablePlatform()`, `loggableVersion()`                                          |
| `system-settings.ts`        | Open OS settings (non-meeting egress)                                                  | `openSystemSettings()`                                                                                                                          |
| `performance-trace.ts`      | Opt-in redacted bounded buffer (rows/bytes caps, startup-phase enum, terminal reserve) | `perfTrace`, `MAX_PERF_TRACE_ROWS` (1024), `MAX_PERF_TRACE_SERIALIZED_BYTES` (1 MiB), `PERF_TRACE_STARTUP_PHASES`                               |
| `performance-trace-file.ts` | Fixed atomic JSONL sink under Electron `userData`                                      | `flushPerfTraceToUserData`, `PERF_TRACE_FILENAME`, `registerPerfTraceBeforeQuitFlush`                                                           |

## Window chrome notes

- **Popover:** Darwin vibrancy; Windows opaque `#1c1c1e`.
- **Settings / About / Update:** solid **`DIALOG_BACKGROUND_COLOR` (`#0d1117`)** on Darwin and Windows (no vibrancy — hex must read true). Matches renderer settings CSS and About/Update inline styles. Chrome kind union includes `"update"`.
- **Alert:** Darwin `titleBarStyle: hiddenInset` only; always-on-top via `applyAlertAlwaysOnTop`, with `skipTransformProcessType` so an alert never takes the Dock icon from an open dialog.
- `bindWindowsThemeBackground` keeps Windows solid fills updated; for settings/about/update the fill is fixed `#0d1117`.

## State files under userData

- Settings, Google tokens, sync tokens, offline cache and the perf trace are replaced only through `secure-fs.ts`: flushed `<file>.tmp` beside the target, then rename. A failed write leaves the previous file as it was. No direct `writeFile` on a final path.
- Every async writer of a path runs inside `serializeByPath(path, …)`; writers share that path's temp file.
- `isCurrent` is asked before each rename attempt. `false` drops the write, removes the temp file and resolves `false`.
- `removeSecureFile` also deletes a leftover temp file. `ownerOnly: false` (settings only) keeps the mode the file has.
- Only Windows retries a rename, `RENAME_RETRY_LIMIT` times on `EPERM` / `EACCES` / `EBUSY`.

## Logging

- `log.ts` is the only way for a warning or an error to reach `main.log`: production builds drop every `console` call. `console.log` / `console.debug` are for development output nobody needs later.
- A line is a fixed event name plus the fields of `LogFields`. Only text spelled out in the code compiles; anything else is written as `[redacted]`. Pass the caught value as `error`: its name, its code and system error text are written, never its message or stack. A development run also shows the whole error on the terminal.
- Work that repeats calls `failing(task, …)` after each failure and `working(task)` after each success. That writes one line when a failure starts or changes and one with `failures=` and `durationMs=` when it ends.
- The file is `<logs folder>/main.log`, or `<userData>/logs/main.log` with `--user-data-dir`. Size limit and rotation are electron-log's own. Nothing is written before `configureMainLogging()`.
- Tests read lines through `captureLog()` in `tests/helpers/main-log.ts`.

## Performance trace

- Enabled **only** when `GOGMEET_PERF_TRACE=1`.
- Finite allowlist: operation enum, outcome, errorClass, numeric fields, coarse platform/arch/powerMode.
- `startup-phase` requires a `PERF_TRACE_STARTUP_PHASES` value, `safe-storage` a `PERF_TRACE_STORAGE_PHASES` value and `tray-request` a `PERF_TRACE_TRAY_PHASES` value; `probe-terminal` is flush-synthesized (not caller-inserted into the data buffer).
- Caps: **1024** data rows and **1 MiB** serialized bytes (terminal capacity reserved); drop-new with numeric drop counters.
- File sink: fixed `gogmeet-perf-trace-v1.jsonl` under `app.getPath("userData")` only — via `writeSecureFileSync` (owner-only); before-quit fallback; disabled creates no file; never throws into product paths.
- No caller/env path, no arbitrary string bags, no secrets (tokens, titles, URLs, bodies).
- Aggregate offline with `bun run perf:report`.

## CANONICAL HOMES (not in this package)

| Concern                                   | Canonical home                                                               |
| ----------------------------------------- | ---------------------------------------------------------------------------- |
| URL allowlist + validate                  | `domain/services/url-validation.ts`, `domain/policies/meet-url-allowlist.ts` |
| buildMeetUrl / detectPlatform             | `domain/services/build-meet-url.ts`, `platform.ts`                           |
| URL extract / clean description           | `domain/services/url-extract.ts`, `clean-description.ts`                     |
| Shell opener factory                      | `infrastructure/electron/shell-meeting-opener.ts`                            |
| Explicit join use case                    | `application/use-cases/join-meeting.ts`, exposed as `graph.join.byId`        |
| Unchecked casts                           | `shared/utils/as.ts`                                                         |
| Brand-icon aurora (About/Settings/Update) | `shared/utils/app-icon-aurora.ts`                                            |

## RULES

- Before meeting URL egress, use `graph.opener` or `graph.join.byId`.
- Join paths must use `graph.join.byId` rather than raw unenriched `openExternal`.
- Do not re-export domain or infrastructure modules from this package.
- `createAppGraph(overrides?: AppGraphOverrides)` owns one graph-local opener. It exposes it as `graph.opener` and injects the same object into scheduler auto-open and the join use case.
- Do not leave default-on tracing or secret-bearing metadata in product paths.
