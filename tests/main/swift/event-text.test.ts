import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MEET_URL_ALLOWED_HOSTNAME_SUFFIXES,
  MEET_URL_ALLOWED_HOSTNAMES,
} from "../../../src/domain/policies/meet-url-allowlist.js";
import { extractMeetingUrl } from "../../../src/domain/services/url-extract.js";
import { MEETING_LINK_EXAMPLES } from "./meeting-link-examples.js";
import { compileSwift, HAS_SWIFT_COMPILER, SWIFT_BUILD_TIMEOUT_MS } from "./swift-toolchain.js";

/** Reads one JSON request from stdin and answers with JSON. */
const MAIN_SWIFT = `
import Foundation

struct Request: Decodable {
    let links: [[String?]]
    let notes: [String]
}
struct Reply: Encodable {
    let links: [String]
    let notes: [String]
    let hosts = MeetingLinkFinder.hosts
    let hostSuffixes = MeetingLinkFinder.hostSuffixes
}
let input = FileHandle.standardInput.readDataToEndOfFile()
let request = try JSONDecoder().decode(Request.self, from: input)
let finder = try MeetingLinkFinder()
let reply = Reply(
    links: request.links.map { finder.firstLink(in: $0) ?? "" },
    notes: request.notes.map(limitedNotes)
)
FileHandle.standardOutput.write(try JSONEncoder().encode(reply))
`;

interface Request {
  readonly links?: readonly (readonly (string | null)[])[];
  readonly notes?: readonly string[];
}

interface Reply {
  /** An empty string where there is no link. */
  readonly links: string[];
  readonly notes: string[];
  readonly hosts: string[];
  readonly hostSuffixes: string[];
}

describe("extractMeetingUrl", () => {
  it.each(MEETING_LINK_EXAMPLES)("gives the shared answer for $name", ({ texts, link }) => {
    expect(extractMeetingUrl(...texts.map((text) => text ?? undefined)) ?? null).toBe(link);
  });
});

describe.skipIf(!HAS_SWIFT_COMPILER)("event-occurrence-identity.swift", () => {
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "gogmeet-event-text-"));
    await writeFile(join(directory, "main.swift"), MAIN_SWIFT);
    const source = new URL(
      "../../../src/main/swift/event-occurrence-identity.swift",
      import.meta.url,
    );
    await compileSwift([fileURLToPath(source), "main.swift", "-o", "event-text"], directory);
  }, SWIFT_BUILD_TIMEOUT_MS);

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  async function ask(request: Request): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const child = spawn(join(directory, "event-text"), { timeout: 10_000 });
      let stdout = "";
      child.stdout.setEncoding("utf-8").on("data", (chunk: string) => (stdout += chunk));
      child.once("error", reject);
      child.once("close", (code, signal) => {
        if (code === 0) resolve(JSON.parse(stdout));
        else reject(new Error(`event-text ended with ${code ?? signal}`));
      });
      child.stdin.end(JSON.stringify({ links: [], notes: [], ...request }));
    });
  }

  it("gives the shared answer for every example", async () => {
    const { links } = await ask({ links: MEETING_LINK_EXAMPLES.map(({ texts }) => texts) });

    expect(MEETING_LINK_EXAMPLES.map(({ name }, index) => [name, links[index]])).toEqual(
      MEETING_LINK_EXAMPLES.map(({ name, link }) => [name, link ?? ""]),
    );
  });

  it("supports exactly the hosts of the allowlist", async () => {
    const { hosts, hostSuffixes } = await ask({});

    expect(hosts.sort()).toEqual([...MEET_URL_ALLOWED_HOSTNAMES].sort());
    expect(hostSuffixes.sort()).toEqual([...MEET_URL_ALLOWED_HOSTNAME_SUFFIXES].sort());
  });

  it("does work in proportion to the length of the text", { timeout: 15_000 }, async () => {
    // Each part makes a pattern start or nearly match as often as possible. Work that grew
    // with the square of 100,000 characters would outlast the process's ten seconds.
    const parts = [".,;:!?)", "a.", "zoom.us", "https://", "href=", 'href="https://', "x"];
    const texts = parts
      .map((part) => part.repeat(Math.ceil(100_000 / part.length)))
      .flatMap((long) => [long, `${long} zoom.us/j/1`, `https://meet.google.com/${long}x`]);

    const { links } = await ask({ links: texts.map((text) => [text]) });

    expect(links.map((link) => link.length)).toEqual(
      texts.map((text) => (extractMeetingUrl(text) ?? "").length),
    );
  });

  it("cuts notes between characters", async () => {
    const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";
    const accented = "e\u0301";
    const upTo = (free: number): string => "x".repeat(3_000 - free);
    const cases = [
      ["short", "short"],
      [upTo(0), upTo(0)],
      [`${upTo(0)}y`, upTo(0)],
      [`${upTo(8)}${family}y`, `${upTo(8)}${family}`],
      [`${upTo(7)}${family}y`, upTo(7)],
      [`${upTo(2)}${accented}y`, `${upTo(2)}${accented}`],
      [`${upTo(1)}${accented}y`, upTo(1)],
    ] as const;

    const { notes } = await ask({ notes: cases.map(([text]) => text) });

    expect(notes).toEqual(cases.map(([, cut]) => cut));
  });
});
