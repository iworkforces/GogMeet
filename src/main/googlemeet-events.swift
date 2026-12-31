import EventKit
import Foundation

// GogMeet Swift EventKit Helper
//
// Four modes:
//   1. One-shot (default): outputs one JSON array line per meeting event for today+tomorrow
//      [uid, title, startISO, endISO, meetUrl, calendarName, isAllDay, userEmail, notes]
//   2. Watch mode (--watch): runs indefinitely, prints `CHANGED` to stdout whenever
//      EKEventStore broadcasts a change notification (debounced 1000ms). Never asks for
//      access: without it the exit code is 2.
//   3. Status mode (--status): prints one word for the calendar access. Never asks for it.
//   4. Request mode (--request-access): asks for access if macOS has no answer yet, waits
//      as long as the person needs, and prints the word for the result.
//
// Modes 2, 3 and 4 exit cleanly when stdin closes (parent process death), also while they
// wait for a calendar service that does not answer.
//
// Structured exit codes (consumed by event-parser.ts via err.code):
//   0 — success
//   2 — calendar permission denied
//   3 — no calendars found / nothing to query
//   4 — other error (date range, regex compile, etc.)

let store = EKEventStore()
let sema = DispatchSemaphore(value: 0)

// Request calendar access with backward compatibility
// macOS 14+ uses requestFullAccessToEvents, older versions use requestAccess(to: .event)
func requestCalendarAccess(completion: @escaping (Bool) -> Void) {
    if #available(macOS 14.0, *) {
        store.requestFullAccessToEvents { granted, _ in
            completion(granted)
        }
    } else {
        store.requestAccess(to: .event) { granted, _ in
            completion(granted)
        }
    }
}

// Do not signal `sema` here: the main thread could then finish first, with exit code 0.
func fail(_ message: String, code: Int32) -> Never {
    fputs("error: \(message)\n", stderr)
    exit(code)
}

// One fixed word per EventKit state, read by darwin-eventkit.ts.
func accessWord() -> String {
    switch EKEventStore.authorizationStatus(for: .event) {
    case .notDetermined: return "not-determined"
    case .restricted: return "restricted"
    case .denied: return "denied"
    case .fullAccess: return "full-access"
    case .writeOnly: return "write-only"
    @unknown default: return "unknown"
    }
}

// Detect parent process death via stdin EOF.
func exitWhenStdinCloses() {
    FileHandle.standardInput.readabilityHandler = { handle in
        let data = handle.availableData
        if data.count == 0 {
            exit(0)
        }
    }
}

// MARK: - Status mode
if CommandLine.arguments.contains("--status") {
    exitWhenStdinCloses()
    print(accessWord())
    exit(0)
}

// MARK: - Request mode
if CommandLine.arguments.contains("--request-access") {
    exitWhenStdinCloses()
    requestCalendarAccess { granted in
        print(granted ? "full-access" : accessWord())
        exit(0)
    }
    RunLoop.main.run()
}

// MARK: - Watch mode
// When invoked with --watch, register for EKEventStoreChanged notifications and emit
// `CHANGED` on stdout (debounced). The Node.js side handles the actual event fetch via
// its regular poll — we only signal that *something* changed.
if CommandLine.arguments.contains("--watch") {
    exitWhenStdinCloses()
    // The app asks for access and starts the watch again once it has it. It logs the exit code.
    guard accessWord() == "full-access" else { exit(2) }
    requestCalendarAccess { granted in
        if !granted { exit(2) }
    }

    // Debounce state — coalesce rapid consecutive change notifications into one emit.
    let debounceMs: Int = 1000
    var pendingEmit: DispatchWorkItem?

    let observer = NotificationCenter.default.addObserver(
        forName: .EKEventStoreChanged,
        object: store,
        queue: .main
    ) { _ in
        pendingEmit?.cancel()
        let work = DispatchWorkItem {
            print("CHANGED")
            fflush(__stdoutp)
        }
        pendingEmit = work
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(debounceMs), execute: work)
    }
    _ = observer  // retain

    RunLoop.main.run()
    exit(0)
}

// MARK: - One-shot mode (default)

requestCalendarAccess { granted in
    guard granted else {
        fail("calendar access denied", code: 2)
    }

    let cal = Calendar.current
    var startComps = cal.dateComponents([.year, .month, .day], from: Date())
    startComps.hour = 0; startComps.minute = 0; startComps.second = 0
    guard let startDate = cal.date(from: startComps),
          let endDate = cal.date(byAdding: .day, value: 2, to: startDate) else {
        fail("could not compute date range", code: 4)
    }

    let pred = store.predicateForEvents(withStart: startDate, end: endDate, calendars: nil)
    let availableCalendars = store.calendars(for: .event)
    if availableCalendars.isEmpty {
        fail("no calendars available", code: 3)
    }
    let events = store.events(matching: pred)

    guard let linkFinder = try? MeetingLinkFinder() else {
        fail("could not compile the meeting link patterns", code: 4)
    }
    let isoFormatter = ISO8601DateFormatter()

    for event in events {
        if event.status == .canceled { continue }
        // Skip events the user has declined
        if let attendees = event.attendees,
           let self_ = attendees.first(where: { $0.isCurrentUser }),
           self_.participantStatus == .declined {
            continue
        }
        // Search the full notes: in long invitations the link is often at the end.
        let url = linkFinder.firstLink(in: [event.url?.absoluteString, event.location, event.notes]) ?? ""
        let notes = limitedNotes(event.notes ?? "")

        let uid = eventRecordIdentifier(
            calendarItemIdentifier: event.calendarItemIdentifier,
            occurrenceDate: event.occurrenceDate,
            startDate: event.startDate
        )
        let title = event.title ?? ""
        let start = isoFormatter.string(from: event.startDate)
        let end = isoFormatter.string(from: event.endDate)
        let calName = event.calendar?.title ?? ""
        let allDay = event.isAllDay ? "true" : "false"

        // Extract user's Google email from attendees (self attendee)
        var userEmail = ""
        if let attendees = event.attendees {
            for attendee in attendees {
                if attendee.isCurrentUser {
                    let raw = attendee.url.absoluteString
                    if raw.hasPrefix("mailto:") {
                        userEmail = String(raw.dropFirst(7))
                    }
                    break
                }
            }
        }

        let fields = [uid, title, start, end, url, calName, allDay, userEmail, notes]
        guard let jsonData = try? JSONSerialization.data(withJSONObject: fields),
              let jsonLine = String(data: jsonData, encoding: .utf8) else {
            fail("could not serialize event", code: 4)
        }
        print(jsonLine)
    }

    sema.signal()
}

sema.wait()
