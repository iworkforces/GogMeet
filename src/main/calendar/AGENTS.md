# calendar/ — Provider abstraction

**Parent:** `src/main/AGENTS.md`. Production callers use `facades/calendar.ts` or `graph.calendar`. `scheduler/poll.ts` may import `CalendarRefreshCancelledError` only. The safe-storage probe may import the token store, `auth/google-client-id.ts` and the offline cache.

## FILES

| File                                      | Role                                                                                                                  |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `provider.ts`                             | `CalendarProvider`. Ids include reserved `microsoft-graph` (no module)                                                |
| `factory.ts`                              | `getActiveCalendarProvider()` / `resetCalendarProvider()`                                                             |
| `refresh-coordinator.ts`                  | `createCalendarRefreshCoordinator`: `requestRefresh`, `getLastPublication`, `cancel`, `reset`                         |
| `google-http.ts`                          | Only transport: Electron `net.fetch`, uncached, no cookies. 15s / 8MiB / 60s poll budget                              |
| `encrypted-file.ts`                       | Only `safeStorage` caller, async API: read, write and delete for the three encrypted files; logs its own failures |
| `offline-cache.ts`                        | Encrypted `calendar-cache.enc` schema v1; live-complete writes only                                                   |
| `auth/google-oauth.ts`                    | PKCE on `127.0.0.1` only; 5-minute login; one in-flight browser flow; granted-scope check; typed token failures       |
| `auth/google-token-store.ts`              | `google.enc`; preserve ciphertext on load failure. `missing` only for ENOENT; other read errors are `read`            |
| `auth/google-sync-tokens.ts`              | `google-sync.enc` schema v1; opaque `nextSyncToken` per calendar. One read per poll; an update writes only a change   |
| `auth/google-client-id.ts`                | `GOOGLE_OAUTH_CLIENT_ID`                                                                                              |
| `providers/darwin-eventkit.ts`            | Only non-`swift/**` static importer of `swift/*`                                                                      |
| `providers/google-calendar.ts`            | Incremental sync; `MAX_PAGES=50`; id is `calendarId:event.id`                                                         |
| `providers/fixture-calendar.ts`           | Unpackaged `GOGMEET_CALENDAR_FIXTURE` only                                                                            |
| `providers/performance-probe-calendar.ts` | Empty live complete; provider id string is `"fixture"`                                                                |
| `providers/stub-unsupported.ts`           | Test-only. Returns `denied`                                                                                           |

Facade names: `refreshCalendarPublication` → `requestRefresh`, `getLastPublication`, `cancelActiveCalendarRefresh`. There is no `requestCalendarRefresh` / `bindCalendarRefreshFetcher`.

## Factory order

1. Non-empty `GOGMEET_PERF_PROBE` preflight. Pass → probe provider. Fail → throw (no EventKit, Google, or fixture fallthrough).
2. Unpackaged `GOGMEET_CALENDAR_FIXTURE` → fixture.
3. `isDarwin()` → EventKit (dynamic import).
4. Every other OS → Google.

## Provenance

Darwin live partial means `darwinPartialRefreshDiagnostics.total > 0`. Counts only: `total`, `malformedRecord`, `malformedFieldCount`, `invalidIso`, `invalidId`, `duplicateUid`. The log gets one line for each count that is not zero, and none while it stays the same. No retry and no Swift recompile. Google partials stay generic. Offline cache is never written by Darwin.

Google is live complete only when the calendar list and every selected calendar finish. With at least one finished calendar, a failed, throttled or cut-off one, or an expired 60s budget, makes the result partial. With none finished, the offline cache answers with its own `cachedAt`, then a `runtime` network error.

## Google

- `extractMeetingUrl` walks `hangoutLink`, `conferenceData.entryPoints` URIs, `location`, raw `description`, then `cleanDescription`. The first allowlisted match wins. `validateMeetUrl` brands it.
- The seed is bounded (ADR 0003): `singleEvents=true`, `fields=EVENT_FIELDS`, `maxResults=250`, `timeMin`/`timeMax` for the exact two local days, and no `orderBy`. `filterEventsInWindow` runs before every commit, so the process-local index holds only those days. A property that `mapGoogleEvent` starts reading must be added to `EVENT_FIELDS`.
- Incremental sync requires a persisted token paired with that index, exact UTC window endpoints, local timezone, and account identity. Each delta page sends the original `syncToken` and the seed's query without the bounds; only the last page can advance the token. Cold process, changed window or timezone, changed account, or HTTP 410 requires a new seed.
- A chain cut off after 50 pages or by a malformed page is discarded, without a second download. Missing `items` is a valid empty page only next to `nextPageToken` or `nextSyncToken`; non-array `items` never is.
- `commitPair` is the only writer of a calendar's token and index, always both. A complete calendar list drops the pairs of calendars that left it. When the token cannot be stored, neither changes: the fetched events still count as complete and the next poll repeats the request. Only a missing sync-token file reads as empty; after any other read or decrypt error an update rejects, because writing would drop the other calendars' tokens.
- Up to `CALENDAR_CONCURRENCY` (4) calendars run at once and merge in calendar-list order. A 401 aborts the others and waits for them before the single forced refresh.
- HTTP 410 invalidates that calendar's pair and clears its token before reseeding. Disconnect synchronously invalidates outstanding provider work and the process index, aborts token refresh and in-flight PKCE login, then clears tokens, sync tokens, and cache. An OS write already in progress cannot be undone; the subsequent queued clear wins.
- `disconnect()` tries all three deletions. When one fails it rejects with a sentence for the user (80 characters at most, no path), which reaches the tray and Settings as `lastError` of the disconnected state. Polls wait for `disconnectBarrier` only while files are being deleted. A file that could not be deleted reads as missing until the app restarts or a new write replaces it.
- Completed delta pages remove indexed events that become cancelled, declined, or unmappable. Incomplete page chains never apply staged events, deletions, or cursor. A finished sibling may still save its own token. Only aggregate live `completeness === "complete"` writes the offline cache, guarded against cancelled/replaced polls.
- HTTP 429, or 403 with a quota reason in `error.errors[].reason`, throws `RateLimitError`; the poll then sends nothing more. Any other 403 or a 404 skips that calendar. Other failed deltas fetch the two days for display and keep the pair for the next poll.
- After a throttled poll, scheduled polls answer from the offline cache until a jittered, doubling deadline (cap `GOOGLE_MAX_BACKOFF_MS`, or a longer `Retry-After`). Refresh reason `"user"` goes through once. A live result without throttling, a disconnect or a new sign-in resets it. The scheduler knows nothing about it.
- `poll.isCurrent()` is false after a disconnect, a newer poll or an upstream abort: commit and return nothing. An expired budget only aborts `poll.signal`: keep what finished.
- First 401 forces one token refresh and one retry. A second 401 clears exactly the tokens it was sent with (`clearGoogleTokensIfCurrent`); a sign-in saved meanwhile stays. Only `disconnect()` clears unconditionally. `if-needed` skips the network when expiry is more than 60s away. `force` joins the shared flight and runs one follow-up if that join did not refresh. The caller `AbortSignal` unblocks the waiter only.
- Without `calendar.readonly` among the granted scopes, sign-in stores nothing and ends as denied. Stored tokens without it, unreadable ones and ones from another client ask the user to reconnect, send no request and keep the file. Transient token failures never map to `permission-denied`.
- Calendar ids are often email addresses: keep them, response bodies and names out of logs and errors.
- Clear tokens for `invalid_grant`, `invalid_token`, or that second 401. Timeout, network, 429, 5xx, storage, and config keep ciphertext.
- Refresh saves and definitive invalid-grant clears are queue-atomic and require the exact origin credential to remain current, so stale account A cannot overwrite or clear newly connected B. PKCE login timeout also invalidates that in-flight login.
- `safeStorage` is required unless unpackaged `GOGMEET_ALLOW_PLAINTEXT_TOKENS=1`. Every await before a write is a point where a disconnect or a newer poll gets in, so ask `isCurrent` again after it. `shouldReEncrypt` means one more write of the same text; a failed one keeps the old file. Facts and open checks: `docs/plans/async-safe-storage.md`.
- No push or webhook watch (ADR 0002).

## RULES

- Honor `AbortSignal` on helper and HTTP calls.
- Facades do not import `auth/*` or `swift/*`.
- Fixture loading requires an unpackaged app.
- `resetCalendarProvider()` stops watch and drops the process cache. It does not clear tokens, sync tokens, the index, or the offline cache. Google `disconnect()` does.
