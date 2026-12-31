import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);

type Result = { code: number | null; stdout: string; stderr: string; timedOut: boolean };
type Tools = {
  env: Record<string, string>;
  run: (
    command: string,
    args: readonly string[],
    options: { timeoutMs: number },
  ) => Promise<Result>;
  sleep: (milliseconds: number) => Promise<void>;
  now: () => number;
  exists: (path: string) => boolean;
};
type Limits = { totalMs: number; attemptMs: number; attempts: number; stapleAttempts: number };
type Hook = {
  (context: unknown, tools: Tools): Promise<void>;
  LIMITS: Limits;
};

const notarize = require(path.join(process.cwd(), "build/notarize.cjs")) as Hook;
const { LIMITS } = notarize;

const MINUTE = 60_000;
const ID = "2efe2717-52ef-43a5-96dc-0797e4ca1041";
const credentials = {
  APPLE_ID: "dev@example.com",
  APPLE_TEAM_ID: "ABCDE12345",
  APPLE_APP_SPECIFIC_PASSWORD: "abcd-efgh-ijkl-mnop",
};
const context = {
  electronPlatformName: "darwin",
  appOutDir: "/dist/mac arm64",
  packager: { appInfo: { productFilename: "GogMeet" } },
};

const ok = (value: unknown = ""): Result => ({
  code: 0,
  stdout: typeof value === "string" ? value : JSON.stringify(value),
  stderr: "",
  timedOut: false,
});
const failure = (stderr: string): Result => ({ code: 1, stdout: "", stderr, timedOut: false });
const hang = "hang";
const offline = failure("Error: The Internet connection appears to be offline.");
const info = (status: string): Result => ok({ id: ID, status, message: "ok" });

/** Queued answers per command; the last one repeats. Unlisted commands succeed. */
type Script = Partial<Record<string, (Result | typeof hang)[]>>;

function fakeMac(script: Script, env: Record<string, string> = credentials) {
  let clock = 0;
  const calls: string[] = [];
  const sleeps: number[] = [];
  const defaults: Script = { submit: [ok({ id: ID })], info: [info("Accepted")] };
  const answers = { ...defaults, ...script };
  const lines: string[] = [];
  let archive = "";
  const tools: Tools = {
    env,
    exists: () => true,
    now: () => clock,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      clock += milliseconds;
    },
    run: async (command, args, { timeoutMs }) => {
      const name = command === "xcrun" ? `${args[1]}` : command;
      calls.push(name);
      lines.push([command, ...args].join(" "));
      expect(timeoutMs).toBeGreaterThan(0);
      if (name === "submit") archive = path.basename(`${args[2]}`);
      const queue = answers[name] ?? [ok()];
      const answer = (queue.length > 1 ? queue.shift() : queue[0]) ?? ok();
      if (answer === hang) {
        clock += timeoutMs;
        return { code: null, stdout: "", stderr: "", timedOut: true };
      }
      clock += 1000;
      return { ...answer, stdout: answer.stdout.replace("ARCHIVE", archive) };
    },
  };
  return { tools, calls, sleeps, lines, elapsed: () => clock };
}

const count = (calls: readonly string[], name: string): number =>
  calls.filter((call) => call === name).length;

describe("notarize.cjs", () => {
  const output: string[] = [];

  beforeEach(() => {
    output.length = 0;
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...values: unknown[]) => {
        output.push(values.join(" "));
      });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const secret of Object.values(credentials)) {
      expect(output.join("\n")).not.toContain(secret);
    }
  });

  it("uploads once, waits, then staples and validates the app", async () => {
    const mac = fakeMac({});

    await notarize(context, mac.tools);

    expect(mac.calls).toEqual(["ditto", "submit", "wait", "info", "staple", "validate"]);
    expect(mac.lines.at(-1)).toBe("xcrun stapler validate /dist/mac arm64/GogMeet.app");
  });

  it.each([
    ["APPLE_ID", { APPLE_ID: "" }],
    ["APPLE_TEAM_ID", { APPLE_TEAM_ID: "" }],
    ["the password", { APPLE_APP_SPECIFIC_PASSWORD: "" }],
  ])("skips with a warning without %s", async (_name, missing) => {
    const mac = fakeMac({}, { ...credentials, ...missing });

    await notarize(context, mac.tools);

    expect(mac.calls).toEqual([]);
    expect(output.join("\n")).toContain("Skipping");
  });

  it.each([
    [true, 0],
    [false, 1],
  ])("says when the app has no signature (signed: %s)", async (signed, warnings) => {
    const { tools } = fakeMac({}, {});
    const exists = vi.fn(() => signed);

    await notarize(context, { ...tools, exists });

    expect(exists).toHaveBeenCalledWith("/dist/mac arm64/GogMeet.app/Contents/_CodeSignature");
    expect(output.filter((line) => line.includes("not signed"))).toHaveLength(warnings);
  });

  it("does nothing for Windows builds", async () => {
    const mac = fakeMac({});

    await notarize({ ...context, electronPlatformName: "win32" }, mac.tools);

    expect(mac.calls).toEqual([]);
  });

  it("uploads again after a network error, with a growing delay", async () => {
    const mac = fakeMac({ submit: [offline, offline, ok({ id: ID })] });

    await notarize(context, mac.tools);

    expect(count(mac.calls, "submit")).toBe(3);
    expect(mac.sleeps[1]).toBeGreaterThan(mac.sleeps[0] ?? 0);
    expect(mac.calls.at(-1)).toBe("validate");
  });

  it("keeps waiting for a slow submission without uploading again", async () => {
    const mac = fakeMac({
      wait: [hang, offline, ok()],
      info: [info("In Progress"), offline, info("Accepted")],
    });

    await notarize(context, mac.tools);

    expect(count(mac.calls, "submit")).toBe(1);
    expect(count(mac.calls, "wait")).toBe(3);
    expect(mac.calls.at(-1)).toBe("validate");
  });

  it("resumes the submission of an upload that timed out", async () => {
    const mac = fakeMac({
      submit: [hang],
      history: [ok({ history: [{ id: "other", name: "GogMeet.zip" }, { id: ID, name: "ARCHIVE" }] })],
    });

    await notarize(context, mac.tools);

    expect(count(mac.calls, "submit")).toBe(1);
    expect(mac.lines.filter((line) => line.includes("notarytool wait"))).toEqual([
      expect.stringContaining(`wait ${ID}`),
    ]);
  });

  it("uploads again when Apple never received the upload that timed out", async () => {
    const mac = fakeMac({
      submit: [hang, ok({ id: ID })],
      history: [offline, ok({ history: [] })],
    });

    await notarize(context, mac.tools);

    expect(mac.calls.slice(0, 5)).toEqual(["ditto", "submit", "history", "history", "submit"]);
  });

  it.each(["Invalid", "Rejected"])("stops at once with Apple's log when %s", async (status) => {
    const mac = fakeMac({
      info: [info(status)],
      log: [ok('{"issues":[{"message":"The binary is not signed. ABCDE12345"}]}')],
    });

    const error: unknown = await notarize(context, mac.tools).catch((reason: unknown) => reason);

    expect(String(error)).toContain("The binary is not signed.");
    expect(String(error)).not.toContain(credentials.APPLE_TEAM_ID);
    expect(count(mac.calls, "submit")).toBe(1);
    expect(mac.sleeps).toEqual([]);
    expect(mac.calls).not.toContain("staple");
  });

  it.each([
    ["submit", "Error: HTTP status code: 401. Invalid credentials for dev@example.com."],
    ["wait", "Error: HTTP status code: 403. A required agreement is missing or has expired."],
  ])("stops at once when %s is not authorized", async (command, message) => {
    const mac = fakeMac({ [command]: [failure(message)] });

    const error: unknown = await notarize(context, mac.tools).catch((reason: unknown) => reason);

    expect(String(error)).toMatch(/HTTP status code: 40[13]/);
    expect(String(error)).not.toContain(credentials.APPLE_ID);
    expect(mac.calls.at(-1)).toBe(command);
    expect(mac.sleeps).toEqual([]);
  });

  it.each(["429", "503"])("retries HTTP %s", async (status) => {
    const mac = fakeMac({
      submit: [failure(`Error: HTTP status code: ${status}. Try later.`), ok({ id: ID })],
    });

    await notarize(context, mac.tools);

    expect(count(mac.calls, "submit")).toBe(2);
  });

  it.each(["staple", "validate"])("retries stapler %s without uploading again", async (action) => {
    const pending = failure("CloudKit query failed: Record not found");
    const mac = fakeMac({ [action]: [pending, pending, ok()] });

    await notarize(context, mac.tools);

    expect(count(mac.calls, action)).toBe(3);
    expect(count(mac.calls, "submit")).toBe(1);
  });

  it.each(["staple", "validate"])("fails the build when stapler %s keeps failing", async (action) => {
    const mac = fakeMac({ [action]: [failure("Record not found")] });

    await expect(notarize(context, mac.tools)).rejects.toThrow(`stapler ${action} failed`);
    expect(count(mac.calls, action)).toBe(LIMITS.stapleAttempts);
  });

  it.each<[string, Script]>([
    ["every command hangs", { ditto: [ok()], submit: [hang], history: [hang] }],
    ["Apple never finishes", { wait: [hang], info: [info("In Progress")] }],
    ["status requests hang too", { wait: [hang], info: [hang] }],
    ["stapling hangs", { wait: [hang], info: [info("Accepted")], staple: [hang] }],
  ])("ends within its limits when %s", async (_name, script) => {
    const mac = fakeMac(script);

    await expect(notarize(context, mac.tools)).rejects.toThrow();

    expect(mac.elapsed()).toBeLessThanOrEqual(LIMITS.totalMs);
    expect(count(mac.calls, "submit")).toBe(1);
  });

  it("names the submission that Apple still works on", async () => {
    const mac = fakeMac({ wait: [hang], info: [info("In Progress")] });

    await expect(notarize(context, mac.tools)).rejects.toThrow(ID);
  });

  it.each([
    ["release.yml", "release-mac"],
    ["beta-release.yml", "beta-mac"],
  ])("leaves the macOS job of %s time to package and verify", (file, job) => {
    const workflow = readFileSync(path.join(process.cwd(), ".github/workflows", file), "utf8");
    const minutes = new RegExp(`^  ${job}:\\n[\\s\\S]*?timeout-minutes: (\\d+)`, "m").exec(workflow);
    const apps = 2; // arm64 and x64, one after the other

    expect(LIMITS.attempts * LIMITS.attemptMs).toBeLessThan(LIMITS.totalMs);
    expect(apps * LIMITS.totalMs + 15 * MINUTE).toBeLessThanOrEqual(Number(minutes?.[1]) * MINUTE);
  });
});
