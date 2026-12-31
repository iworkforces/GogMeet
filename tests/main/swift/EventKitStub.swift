import Foundation

// Stand-in for the EventKit framework. It lets the tests run the real helper with chosen
// events and permission answers, without a dialog and without anybody's calendar.
// EVENTKIT_STUB names the JSON file with the scenario.

private struct Scenario: Decodable {
    struct Event: Decodable {
        let id: String
        let title: String
        let start: Date
        let end: Date
        let url: String?
        let location: String?
        let notes: String?
    }

    /// One of the words of the helper, or "hung" for a calendar service that never answers.
    let status: String
    /// "grant" or "deny". Without an answer the question stays open.
    let answer: String?
    let calendars: Int
    let events: [Event]
}

private let scenario: Scenario = {
    let path = ProcessInfo.processInfo.environment["EVENTKIT_STUB"]!
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    return try! decoder.decode(Scenario.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
}()

extension Notification.Name {
    public static let EKEventStoreChanged = Notification.Name("EKEventStoreChangedNotification")
}

public enum EKEntityType { case event }
public enum EKAuthorizationStatus { case notDetermined, restricted, denied, fullAccess, writeOnly }
public enum EKEventStatus { case none, canceled }
public enum EKParticipantStatus { case accepted, declined }

public final class EKCalendar {
    public let title: String! = "Work"
}

public final class EKParticipant {
    public let isCurrentUser = true
    public let participantStatus = EKParticipantStatus.accepted
    public let url = URL(string: "mailto:me@example.com")!
}

public final class EKEvent {
    private let source: Scenario.Event

    fileprivate init(_ source: Scenario.Event) { self.source = source }

    public let status = EKEventStatus.none
    public let attendees: [EKParticipant]? = [EKParticipant()]
    public let calendar: EKCalendar! = EKCalendar()
    public let isAllDay = false
    public var calendarItemIdentifier: String { source.id }
    public var occurrenceDate: Date! { source.start }
    public var startDate: Date! { source.start }
    public var endDate: Date! { source.end }
    public var title: String! { source.title }
    public var url: URL? { source.url.flatMap { URL(string: $0) } }
    public var location: String? { source.location }
    public var notes: String? { source.notes }
}

public final class EKEventStore {
    private static let statuses: [String: EKAuthorizationStatus] = [
        "not-determined": .notDetermined,
        "restricted": .restricted,
        "denied": .denied,
        "full-access": .fullAccess,
        "write-only": .writeOnly,
    ]
    nonisolated(unsafe) private static var answer: EKAuthorizationStatus?

    public init() {}

    public static func authorizationStatus(for _: EKEntityType) -> EKAuthorizationStatus {
        if scenario.status == "hung" {
            fputs("stub: no answer\n", stderr)
            DispatchSemaphore(value: 0).wait()
        }
        return answer ?? statuses[scenario.status]!
    }

    public func requestFullAccessToEvents(completion: @escaping (Bool, Error?) -> Void) {
        let status = Self.authorizationStatus(for: .event)
        // macOS asks again when an app that may only add events wants to read them.
        if status == .notDetermined || status == .writeOnly {
            fputs("stub: dialog shown\n", stderr)
            guard let reply = scenario.answer else { return }
            Self.answer = reply == "grant" ? .fullAccess : .denied
        }
        let granted = Self.authorizationStatus(for: .event) == .fullAccess
        DispatchQueue.global().async { completion(granted, nil) }
    }

    public func requestAccess(to _: EKEntityType, completion: @escaping (Bool, Error?) -> Void) {
        requestFullAccessToEvents(completion: completion)
    }

    public func calendars(for _: EKEntityType) -> [EKCalendar] {
        (0..<scenario.calendars).map { _ in EKCalendar() }
    }

    public func predicateForEvents(
        withStart _: Date, end _: Date, calendars _: [EKCalendar]?
    ) -> NSPredicate {
        NSPredicate(value: true)
    }

    public func events(matching _: NSPredicate) -> [EKEvent] {
        scenario.events.map { EKEvent($0) }
    }
}