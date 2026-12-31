import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SWIFT_HELPER_STDOUT_LIMIT_BYTES } from "../../../src/main/swift/swift-helper-process.js";
import { MEETING_LINK_EXAMPLES } from "./meeting-link-examples.js";
import { compileSwift, HAS_SWIFT_COMPILER, SWIFT_BUILD_TIMEOUT_MS } from "./swift-toolchain.js";

const START = "2026-07-27T10:00:00Z";
const END = "2026-07-27T10:30:00Z";
const LINK = "https://meet.google.com/abc-defg-hij";
/** `maxNotesLength` in the Swift source. */
const NOTES_LIMIT = 3_000;

interface StubEvent {
  readonly id: string;
  readonly title: string;
  readonly start: string;
  readonly end: string;
  readonly url?: string | null;
  readonly location?: string | null;
  readonly notes?: string | null;
}

interface Scenario {
  readonly status: string;
  readonly answer?: "grant" | "deny";
  readonly calendars: number;
  readonly events: readonly StubEvent[];
}

interface HelperRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function source(name: string): string {
  return fileURLToPath(new URL(name, import.meta.url));
}

function stubEvent(id: string, fields: Partial<StubEvent> = {}): StubEvent {
  return { id, title: id, start: START, end: END, ...fields };
}

/** The real helper, built from both sources as the app does, but linked to a stub of EventKit. */
describe.skipIf(!HAS_SWIFT_COMPILER)("googlemeet-events.swift", { timeout: 15_000 }, () => {
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "gogmeet-helper-program-"));
    await compileSwift(
      [
        ...["-parse-as-library", "-emit-module", "-emit-library", "-static"],
        ...["-module-name", "EventKit", source("./EventKitStub.swift"), "-o", "libEventKit.a"],
      ],
      directory,
    );
    const [identity, events] = await Promise.all([
      readFile(source("../../../src/main/swift/event-occurrence-identity.swift"), "utf-8"),
      readFile(source("../../../src/main/googlemeet-events.swift"), "utf-8"),
    ]);
    await writeFile(join(directory, "main.swift"), `${identity}\n${events}`);
    await compileSwift(["main.swift", "-I", ".", "-L", ".", "-lEventKit", "-o", "helper"], directory);
  }, SWIFT_BUILD_TIMEOUT_MS);

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  /** The helper ends when stdin closes. `closeStdinAfter` does that once stderr holds the text. */
  async function runHelper(
    scenario: Partial<Scenario>,
    args: readonly string[] = [],
    { closeStdinAfter }: { readonly closeStdinAfter?: string } = {},
  ): Promise<HelperRun> {
    const scenarioPath = join(directory, "scenario.json");
    await writeFile(
      scenarioPath,
      JSON.stringify({ status: "full-access", calendars: 1, events: [], ...scenario }),
    );
    return new Promise((resolve, reject) => {
      const child = spawn(join(directory, "helper"), args, {
        env: { ...process.env, EVENTKIT_STUB: scenarioPath },
        timeout: 10_000,
      });
      let stdout = "";
      let stderr = "";
      const closeStdin = (): void => {
        if (closeStdinAfter !== undefined && stderr.includes(closeStdinAfter)) child.stdin.end();
      };
      child.stdout.setEncoding("utf-8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {
        stderr += chunk;
        closeStdin();
      });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, stdout, stderr }));
      closeStdin();
    });
  }
  /** Run the default mode and check that every line is nine strings. */
  async function listEvents(events: readonly StubEvent[]): Promise<{ stdout: string; records: string[][] }> {
    const { code, stdout } = await runHelper({ events });
    expect(code).toBe(0);
    const records = stdout
      .split("\n")
      .filter((line) => line !== "")
      .map((line): string[] => JSON.parse(line));
    const strings = Array.from({ length: 9 }, () => expect.any(String));
    expect(records).toEqual(events.map(() => strings));
    return { stdout, records };
  }

  it("prints nine strings per event", async () => {
    const { records } = await listEvents([
      stubEvent("standup", { title: 'Stand-up "A"\n\u4f1a\u8b70', url: LINK, notes: "Agenda" }),
    ]);

    expect(records).toEqual([
      [
        // The identifier and the bit pattern of the occurrence date.
        expect.stringMatching(/^standup:\d+$/),
        'Stand-up "A"\n\u4f1a\u8b70',
        START,
        END,
        LINK,
        "Work",
        "false",
        "me@example.com",
        "Agenda",
      ],
    ]);
  });

  it.each([
    ["access is denied", { status: "denied" }, 2],
    ["the user denies access", { status: "not-determined", answer: "deny" }, 2],
    ["there is no calendar", { calendars: 0 }, 3],
  ] satisfies [string, Partial<Scenario>, number][])(
    "exits with its own code when %s",
    async (_case, scenario, code) => {
      expect(await runHelper(scenario)).toMatchObject({ code, stdout: "" });
    },
  );

  it("takes the link from the event URL, then the location, then the notes", async () => {
    // Foundation rewrites some texts when they become a URL, so those stay out of that field.
    const examples = MEETING_LINK_EXAMPLES.filter(({ texts }) => /^(?:https?:[!-~]+)?$/.test(texts[0] ?? ""));
    expect(examples.length).toBeGreaterThan(10);

    const { records } = await listEvents(
      examples.map(({ name, texts: [url, location, notes] }) =>
        stubEvent(name, { url: url === "" ? null : url, location, notes }),
      ),
    );

    expect(records.map((record) => [record[1], record[4]])).toEqual(
      examples.map(({ name, link }) => [name, link ?? ""]),
    );
  });

  it("returns every event when the notes of one are several megabytes long", async () => {
    const { stdout, records } = await listEvents([
      stubEvent("before", { url: LINK }),
      stubEvent("contract", { notes: `${"Clause \u{1f4dc}\n".repeat(700_000)}${LINK}` }),
      stubEvent("after", { url: LINK }),
    ]);

    expect(Buffer.byteLength(stdout)).toBeLessThan(SWIFT_HELPER_STDOUT_LIMIT_BYTES);
    // The only link of the long event stands after the cut.
    expect(records.map((record) => [record[1], record[4]])).toEqual([
      ["before", LINK],
      ["contract", LINK],
      ["after", LINK],
    ]);
    expect(records[1]?.[8]?.length).toBeLessThanOrEqual(NOTES_LIMIT);
  });

  it("stays below half of the output limit with two hundred events at the notes limit", async () => {
    // JSON writes a control character as six bytes, more than any other.
    const notes = "\u0001".repeat(NOTES_LIMIT + 1);
    const { stdout, records } = await listEvents(
      Array.from({ length: 200 }, (_, index) => stubEvent(`busy-${index}`, { url: LINK, notes })),
    );

    expect(records.every((record) => record[8]?.length === NOTES_LIMIT)).toBe(true);
    expect(Buffer.byteLength(stdout)).toBeLessThan(SWIFT_HELPER_STDOUT_LIMIT_BYTES / 2);
  });

  describe("permission modes", () => {
    const STATES = ["not-determined", "restricted", "denied", "full-access", "write-only"];
    const DIALOG = "stub: dialog shown";

    it.each(STATES)("--status prints %s and never asks", async (status) => {
      expect(await runHelper({ status, answer: "grant" }, ["--status"])).toEqual({
        code: 0,
        stdout: `${status}\n`,
        stderr: "",
      });
    });

    it.each(["--status", "--watch"])(
      "%s ends when the app is gone although the calendar service does not answer",
      async (mode) => {
        const run = await runHelper({ status: "hung" }, [mode], { closeStdinAfter: "no answer" });

        expect(run).toMatchObject({ code: 0, stdout: "" });
      },
    );

    it.each([
      ["grant", "full-access"],
      ["deny", "denied"],
    ] as const)("--request-access asks and prints the state after %s", async (answer, word) => {
      const run = await runHelper({ status: "not-determined", answer }, ["--request-access"]);

      expect(run).toMatchObject({ code: 0, stdout: `${word}\n` });
      expect(run.stderr).toContain(DIALOG);
    });

    it.each([
      ["full-access", "full-access"],
      ["denied", "denied"],
    ])("--request-access does not ask again when the state is %s", async (status, word) => {
      expect(await runHelper({ status }, ["--request-access"])).toEqual({
        code: 0,
        stdout: `${word}\n`,
        stderr: "",
      });
    });

    it("--request-access ends without an answer when the app is gone", async () => {
      const run = await runHelper({ status: "not-determined" }, ["--request-access"], {
        closeStdinAfter: DIALOG,
      });

      expect(run).toMatchObject({ code: 0, stdout: "" });
    });

    it.each(["not-determined", "denied", "write-only"])(
      "--watch reports missing access as exit 2 without asking when the state is %s",
      async (status) => {
        expect(await runHelper({ status, answer: "grant" }, ["--watch"])).toEqual({
          code: 2,
          stdout: "",
          stderr: "",
        });
      },
    );

    it("--watch runs with access until the app is gone", async () => {
      const run = await runHelper({}, ["--watch"], { closeStdinAfter: "" });

      expect(run).toEqual({ code: 0, stdout: "", stderr: "" });
    });
  });
});
