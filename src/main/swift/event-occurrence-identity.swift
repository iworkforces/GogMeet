import Foundation

public func eventRecordIdentifier(
    calendarItemIdentifier: String,
    occurrenceDate: Date?,
    startDate: Date
) -> String {
    let timestamp = (occurrenceDate ?? startDate).timeIntervalSince1970.bitPattern
    return "\(calendarItemIdentifier):\(timestamp)"
}

/// Longest notes text in the output, in UTF-16 units. The app only shows the start of a
/// description. JSON needs at most six bytes per unit, so 200 events with full notes take
/// 3.6 MB: less than half of the 8 MiB at which the app stops the helper.
public let maxNotesLength = 3_000

/// The notes, cut between two characters so that no emoji or accent is split.
public func limitedNotes(_ notes: String) -> String {
    var length = 0
    return String(notes.prefix { character in
        length += character.utf16.count
        return length <= maxNotesLength
    })
}

/// Finds the join link of an event by the rules of `src/domain/services/url-extract.ts`,
/// so that a Mac and a Google account give the same answer for the same invitation.
public struct MeetingLinkFinder {
    /// The hosts of `src/domain/policies/meet-url-allowlist.ts`, which has the final say.
    public static let hosts = [
        "meet.google.com",
        "calendar.google.com",
        "accounts.google.com",
        "zoom.us",
        "calendly.com",
        "teams.microsoft.com",
        "teams.live.com",
    ]
    public static let hostSuffixes = [".zoom.us", ".webex.com"]

    private static let trailingJunk: Set<Unicode.Scalar> = [".", ",", ";", ":", "!", "?", ")"]

    private struct Pattern {
        let regex: NSRegularExpression
        let group: Int
        let prefix: String

        init(_ pattern: String, group: Int = 0, prefix: String = "") throws {
            regex = try NSRegularExpression(pattern: pattern, options: .caseInsensitive)
            self.group = group
            self.prefix = prefix
        }
    }

    private let patterns: [Pattern]

    public init() throws {
        // The two code points are spaces in JavaScript but not for this `\s`.
        let path = #"/[^\s\x0B\uFEFF"'<>\\]+"#
        let providers = [
            #"(?:[a-z0-9-]+\.)*zoom\.us"#,
            #"meet\.google\.com"#,
            #"(?:teams\.microsoft\.com|teams\.live\.com)"#,
            #"(?:[a-z0-9-]+\.)*webex\.com"#,
            #"calendly\.com"#,
        ]
        let anyProvider = "(?:" + providers.joined(separator: "|") + ")"
        patterns = try providers.map { try Pattern("https://" + $0 + path) } + [
            Pattern(#"href\s*=\s*["'](https://[^"']+)["']"#, group: 1),
            Pattern(
                #"(?:^|[\s\x0B\uFEFF"'<>(])("# + anyProvider + path + ")",
                group: 1,
                prefix: "https://"
            ),
        ]
    }

    /// The first link to a supported host. Earlier texts win over later ones.
    public func firstLink(in texts: [String?]) -> String? {
        for case let text? in texts {
            let range = NSRange(text.startIndex..., in: text)
            for pattern in patterns {
                guard let match = pattern.regex.firstMatch(in: text, range: range),
                      let found = Range(match.range(at: pattern.group), in: text) else { continue }
                let link = Self.trimmed(pattern.prefix + text[found])
                if Self.isSupported(link) { return link }
            }
        }
        return nil
    }

    private static func trimmed(_ link: String) -> String {
        var scalars = link.unicodeScalars[...]
        while let last = scalars.last, trailingJunk.contains(last) { scalars.removeLast() }
        return String(scalars)
    }

    /// Accepts a plain host, or one with the default port. A user name or another port
    /// could make a foreign host look like a listed one.
    private static func isSupported(_ link: String) -> Bool {
        let scheme = "https://"
        guard link.hasPrefix(scheme) else { return false }
        var host = link.dropFirst(scheme.count).prefix { !"/\\?#".contains($0) }.lowercased()
        if host.hasSuffix(":443") { host.removeLast(4) }
        guard !host.contains(where: { "@:".contains($0) }) else { return false }
        return hosts.contains(host) || hostSuffixes.contains { host.hasSuffix($0) }
    }
}
