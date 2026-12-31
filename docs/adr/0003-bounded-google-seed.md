# ADR 0003: Seed Google sync from the days GogMeet shows

| Field | Value |
| --- | --- |
| Status | Accepted, on condition of the live check below, which is **still open** |
| Date | 2026-12-31 |
| Supersedes | Decisions 1 and 3 of [ADR 0002](0002-google-incremental-sync.md); amends decision 2 |

## Context

ADR 0002 seeded every calendar with an unbounded `events.list`, because it assumed that a request with `timeMin` and `timeMax` cannot seed incremental sync. Every launch, local midnight, timezone change and account change therefore downloaded the whole calendar history. A calendar with more than 12,500 events hit the 50-page limit on each poll, needed a second bounded download, and never earned a token. One failed delta also dropped the index, so an outage repeated the full download on every poll.

Google's documentation says otherwise. The [synchronization guide](https://developers.google.com/workspace/calendar/api/guides/sync) limits its sample initial sync with `timeMin`, and the [`events.list` reference](https://developers.google.com/workspace/calendar/api/v3/reference/events/list) forbids `timeMin`, `timeMax` and `orderBy` only on requests that carry a `syncToken`. The last page of the initial sync returns `nextSyncToken`.

## Decision

1. Seed each calendar with `singleEvents=true`, the fixed `fields` selector, `maxResults=250`, and `timeMin`/`timeMax` for the exact two local days. Leave out `orderBy`, which is not compatible with sync. Every page repeats the same query. The last page's `nextSyncToken` pairs with the events of that window, including none at all.
2. A delta sends the stored `syncToken` and the same shared parameters, without the bounds. Google does not say which changes outside the window a bounded token reports, so `filterEventsInWindow` runs on every result before it is committed or shown. The index therefore holds only the polled days.
3. A pair stays tied to its window, timezone and account. A change to any of them, a cold process or HTTP 410 requires a new seed. HTTP 410 clears the token and index first.
4. Token and index are replaced together, and only after a complete page chain has been stored. When a delta fails with a server or transport error, the pair stays as it is. The same poll fetches the two days for display only and takes no token from that response; the next poll resumes from the kept token. Throttling sends no fallback request.
5. A page chain that reaches 50 pages, or contains a malformed page, is discarded. There is no second download. A page without `items` counts as empty only when it carries `nextPageToken` or `nextSyncToken`.
6. A complete calendar list drops the token and index of every calendar that is no longer on it. An incomplete list drops nothing.

## Live check before merge

Not done: it needs a real Google account. If a delta misses an event that was moved into the window, the bounded seed does not ship.

Seed a test calendar, then make each change in Google Calendar and wait for the next delta poll.

| Change | Expected in the next delta | Result |
| --- | --- | --- |
| Create a meeting inside the window | Appears | open |
| Move a meeting from next month into today | Appears | open |
| Move a meeting from today to next month | Disappears | open |
| Cancel a meeting inside the window | Disappears | open |
| Create a recurring meeting with an instance today | That instance appears | open |
| Move, then cancel, one instance of a recurring meeting | Only that instance changes | open |
| Poll an empty calendar with the `fields` selector | Complete and empty, with a token | open |

## Consequences

- The first list needs one small request per calendar instead of the whole history.
- Changes outside the window still arrive in deltas and are dropped locally.
- During an outage each poll costs at most one delta and one two-day request per calendar.
- Decisions 4 and 5 of ADR 0002 (cancellation, disconnect, offline cache, no push notifications, no event database) still hold.