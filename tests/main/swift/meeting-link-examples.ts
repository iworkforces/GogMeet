/**
 * Texts and the meeting link that belongs to them. `extractMeetingUrl` and the Swift
 * helper must both give these answers.
 */
export interface MeetingLinkExample {
  readonly name: string;
  /** In search order: event URL, location, notes. */
  readonly texts: readonly (string | null)[];
  readonly link: string | null;
}

const MEET = "https://meet.google.com/abc-defg-hij";
const ZOOM = "https://us02web.zoom.us/j/123?pwd=a.b";

export const MEETING_LINK_EXAMPLES: readonly MeetingLinkExample[] = [
  { name: "no text", texts: [null, null, null], link: null },
  { name: "text without a link", texts: ["", "Room 4", "Bring the agenda."], link: null },
  {
    name: "a link that is no meeting",
    texts: ["https://docs.example.com/agenda", null, "https://meet.google.com.evil.example/x"],
    link: null,
  },
  { name: "a link without encryption", texts: ["http://zoom.us/j/1"], link: null },

  // Providers
  { name: "Zoom", texts: [`Join ${ZOOM} now`], link: ZOOM },
  { name: "Zoom without a subdomain", texts: ["https://zoom.us/j/1"], link: "https://zoom.us/j/1" },
  { name: "Google Meet", texts: [`Join ${MEET} now`], link: MEET },
  {
    name: "Teams",
    texts: ["https://teams.microsoft.com/l/meetup-join/19%3ameeting"],
    link: "https://teams.microsoft.com/l/meetup-join/19%3ameeting",
  },
  {
    name: "Teams for home",
    texts: ["https://teams.live.com/meet/94"],
    link: "https://teams.live.com/meet/94",
  },
  {
    name: "Webex",
    texts: ["https://acme.webex.com/meet/alice"],
    link: "https://acme.webex.com/meet/alice",
  },
  {
    name: "Calendly",
    texts: ["https://calendly.com/events/abc/google_meet"],
    link: "https://calendly.com/events/abc/google_meet",
  },
  {
    name: "providers in their fixed order, not the order of the text",
    texts: [
      "https://calendly.com/a https://acme.webex.com/b https://teams.live.com/c " +
        "https://meet.google.com/d https://zoom.us/e",
    ],
    link: "https://zoom.us/e",
  },
  {
    name: "Teams before Webex and Calendly",
    texts: ["https://calendly.com/a https://acme.webex.com/b https://teams.live.com/c"],
    link: "https://teams.live.com/c",
  },

  // Fields
  {
    name: "the first field with a link, whatever its provider",
    texts: ["https://calendly.com/a", ZOOM, MEET],
    link: "https://calendly.com/a",
  },
  {
    name: "a document as the event URL and a link in the notes",
    texts: ["https://docs.example.com/agenda", null, `Join: ${ZOOM}`],
    link: ZOOM,
  },
  {
    name: "a document href in the location and a link in the notes",
    texts: [null, '<a href="https://docs.example.com/agenda">Agenda</a>', MEET],
    link: MEET,
  },

  // HTML
  {
    name: "a document href above the meeting href",
    texts: [
      `<a href="https://docs.example.com/agenda">Agenda</a><br><a href="${ZOOM}">Join Zoom</a>`,
    ],
    link: ZOOM,
  },
  {
    name: "a document href above a link without a scheme",
    texts: ['<a href="https://docs.example.com/agenda">Agenda</a> or zoom.us/j/1'],
    link: "https://zoom.us/j/1",
  },
  {
    name: "a calendar page that is only in an href",
    texts: ['<A HREF = "https://Calendar.Google.com/event?eid=1">Event</A>'],
    link: "https://Calendar.Google.com/event?eid=1",
  },
  {
    name: "an href with the default port",
    texts: ['<a href="https://zoom.us:443/j/1">'],
    link: "https://zoom.us:443/j/1",
  },
  { name: "an href with another port", texts: ['<a href="https://zoom.us:8443/j/1">'], link: null },
  {
    name: "an href with a user name",
    texts: ['<a href="https://zoom.us@evil.example/j/1">'],
    link: null,
  },
  {
    name: "an href with a user name before a meeting host",
    texts: ['<a href="https://me:pw@acme.zoom.us/j/1">'],
    link: null,
  },

  // Punctuation, case and missing schemes
  { name: "a link that ends a sentence", texts: [`Dial in at ${MEET}.`], link: MEET },
  { name: "a link in brackets", texts: [`(see ${MEET}), thanks`], link: MEET },
  { name: "a mix of trailing punctuation", texts: [`${MEET}?!).,;: ok`], link: MEET },
  {
    name: "punctuation inside a link",
    texts: ["https://zoom.us/j/1?a=(b).c,d."],
    link: "https://zoom.us/j/1?a=(b).c,d",
  },
  {
    name: "mixed-case hosts",
    texts: ["https://Meet.Google.com/abc-defg-hij"],
    link: "https://Meet.Google.com/abc-defg-hij",
  },
  {
    name: "a mixed-case Zoom subdomain",
    texts: ["https://US02web.ZOOM.us/j/1"],
    link: "https://US02web.ZOOM.us/j/1",
  },
  { name: "a scheme in capitals", texts: ["HTTPS://meet.google.com/abc-defg-hij"], link: null },
  { name: "a bare host", texts: ["Room: zoom.us/j/1."], link: "https://zoom.us/j/1" },
  {
    name: "a bare mixed-case host",
    texts: ["(Acme.Webex.com/meet/al)"],
    link: "https://Acme.Webex.com/meet/al",
  },
  { name: "a host inside a longer name", texts: ["notzoom.us/j/1 my-meet.google.com/a"], link: null },

  // Characters around a link
  { name: "a link between quotes", texts: [`"${MEET}"`], link: MEET },
  { name: "a link before a backslash", texts: [`${MEET}\\nNext line`], link: MEET },
  { name: "a link before a line break", texts: [`${MEET}\r\nNext line`], link: MEET },
  { name: "a link before a no-break space", texts: [`${MEET}\u00a0now`], link: MEET },
  { name: "a link before a vertical tab", texts: [`${MEET}\u000bnow`], link: MEET },
  { name: "a link before a byte order mark", texts: [`${MEET}\ufeffnow`], link: MEET },
  { name: "a link after emoji", texts: [`\u{1f468}\u{200d}\u{1f469} e\u0301 ${MEET}`], link: MEET },
  {
    name: "a link with letters outside ASCII",
    texts: ["https://zoom.us/my/caf\u00e9-\u4f1a\u8b70."],
    link: "https://zoom.us/my/caf\u00e9-\u4f1a\u8b70",
  },
];