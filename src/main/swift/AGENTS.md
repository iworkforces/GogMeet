# Swift Integration

macOS EventKit helper. The only production TypeScript importer outside `swift/**` is `calendar/providers/darwin-eventkit.ts`.

**Sources (both in electron-builder `files` and `asarUnpack`):**

- `src/main/googlemeet-events.swift` — everything that needs EventKit, in four modes
- `src/main/swift/event-occurrence-identity.swift` — everything that does not: `eventRecordIdentifier`, `MeetingLinkFinder`, `limitedNotes`

## Files

| File | Role |
|------|------|
| `event-occurrence-identity.swift` | `id:bitPattern` from `occurrenceDate ?? startDate`; the join link by the rules of `domain/services/url-extract.ts`; notes cut at `maxNotesLength` |
| `../googlemeet-events.swift` | Nine-string JSON Lines; `uid` uses that identifier |
| `swift-helper-process.ts` | `spawn` runner: 8MiB stdout, 256KiB stderr, 15s; SIGTERM, 5s, SIGKILL. stdin is a pipe that stays open while the app lives; `interactive` drops the deadline |
| `binary-manager.ts` | `runSwiftHelper(signal, mode)` / `ensureBinary(signal)` / `isSwiftHelperReady` / `clearBuildCooldown` |
| `binary-cache.ts` | `readSwiftSource`; cache dir `{tmpdir}/googlemeet/` mode `0o700`; `publishStagedBinary` installs a finished helper, `installBundledHelper` the one that ships in the app |
| `binary-compiler.ts` | `swiftc` / `strip` may use `execFile`. The event dump must not. Target macOS 13, the oldest that Electron starts on |
| `calendar-watch-sidecar.ts` | `--watch`. Stream ceilings match the one-shot runner |
| `event-parser.ts` | Nine fields to `MeetingEvent[]`, plus diagnostics. Notes go through domain `cleanDescription` |
| `event-field-parser.ts` | ISO pair, `EventId`, and `MeetUrl`. No notes |
| `event-validator.ts` | Exits 2/3/4 map to `calendar-*` errors. There is no exit 1 |
| `guards.ts` | Exec and tuple guards |

## Hash and compile

`readSwiftSource` is the raw identity bytes, one `0x0A`, then the raw events bytes. `source.hash` is SHA-256 hex of that buffer, compared after `trim()`. The same buffer is the single-file `swiftc` unit under the cache dir. `computeSwiftSourceHash` hashes one path and is not this digest.

`ensureBinary` replaces the helper when the hash changes or the binary is missing or not executable. A packaged app takes its bundled helper, `Resources/googlemeet-events-<arch>`, if `<helper>.source.hash` equals the hash of the current sources. Otherwise, and in dev mode, `swiftc` builds one. `scripts/swift-helper-package.mjs` makes the bundled helper with the same source order and flags; `tests/scripts/swift-helper-package.test.ts` fails when the two drift apart.

One `runSwiftHelper` may replace the helper on a pre-flight hash mismatch, or once on spawn `ENOENT` / `ENOEXEC`. `ENOEXEC` alone proves a damaged binary: `source.hash` only describes the sources. macOS reports it as errno -85, -86 or -88, which Node cannot name; `spawnErrorCode` maps them. The replacement is always compiled here: the bundled copy may be the broken one, so it stays out until `clearBuildCooldown`. Abort, timeout, overflow, exits 2/3/4, signals, other spawn errors, bad stdout, and parser diagnostics replace nothing.

A new helper is written to `googlemeet-events.<uuid>.tmp`, made `0o700`, renamed, and only then gets its `source.hash`. A failure at any step leaves the installed helper and its hash alone. A compiled helper is stripped before the rename. The bundled one is copied as it is, because its signature must stay valid.

Concurrent callers share one build. It stops when the last of them aborts. After a failed build every caller gets the stored error for `BUILD_FAILURE_COOLDOWN_MS` (60 minutes) without a compile. Changed sources, a user refresh, a permission request, and resume (`reviveWatch`) end that early; a background poll and the sidecar do not. An aborted build starts no cooldown. Missing Command Line Tools end the cycle after one attempt.

## Protocol

| Mode | Prompts | Output |
|------|---------|--------|
| none | only as a fallback: before its first read the provider runs `--status`, which has the deadline, and `--request-access` only when macOS has no answer yet | events |
| `--status` | never | one word: `not-determined`, `restricted`, `denied`, `full-access`, `write-only`, `unknown` |
| `--request-access` | yes, without a deadline | the same word, after the answer |
| `--watch` | never; exit 2 without full access | `CHANGED` |

`--status`, `--request-access` and `--watch` exit when stdin closes, so they end with the app, also after a crash or while the calendar service does not answer. An event read ends through its abort signal.

In the event mode, each stdout line on exit 0 is a JSON array of nine strings: `uid`, `title`, `startISO`, `endISO`, `url`, `calName`, `allDay` (`"true"` or `"false"`), `email`, `notes`. Missing url, email, and notes are `""`. Notes have at most 3,000 UTF-16 units, so 200 full events stay below half of the stdout ceiling; the link is searched in the full notes.

| Exit | Meaning |
|------|---------|
| 0 | Parse stdout. Any diagnostic becomes live partial |
| 2 | Permission denied |
| 3 | No calendars |
| 4 | Runtime / helper error |

`--watch` prints `CHANGED`, not JSON. The sidecar accepts any line containing `CHANGED`.

## Watch sidecar

Swift debounce is 1000ms. Node debounce is 2000ms. Backoff runs through `MAX_RETRIES` (5), then a 5-minute cooldown. A child alive for 60s resets the retry count. Stdout overflow stops the child and uses the restart budget. Stderr past the cap logs once and does not restart. `error` and `exit` share one `scheduleRestart` per child.

Exit 2 parks the watcher: no timer, one log line. `reviveWatchSidecar` (resume) or `reviveDeniedWatchSidecar` (the provider saw access) starts it again with all retries.

## Rules

- Recurring instances share `calendarItemIdentifier`. The parser brands the full `id:bitPattern` string as `EventId`.
- Closed diagnostic reasons: `malformed_record`, `malformed_field_count`, `invalid_iso`, `invalid_id`, `duplicate_uid`. Events outside today and tomorrow stay silent. An event that began before midnight and has not ended by then is inside, as in the Google provider.
- A change to the link rules goes into `url-extract.ts`, `MeetingLinkFinder`, and the shared list `tests/main/swift/meeting-link-examples.ts` together.
- `fail()` in the helper must not signal the main thread: the process could then end with exit 0, which reads as "no meetings".
- No Electron, window, or scheduler imports.
- Tests: `tests/main/swift/` (real spawn, parser; darwin-only `swiftc` suites for the identity file and for the whole helper against `EventKitStub.swift`, which skip without the Command Line Tools) and top-level `swift-binary-manager`, `swift-guards`, `calendar-watch-sidecar`.
