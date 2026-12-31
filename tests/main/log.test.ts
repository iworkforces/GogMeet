import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import log from "electron-log";
import ts from "typescript";
import type { LogFields, ScopedLog } from "../../src/main/utils/log.js";
import { captureLog } from "../helpers/main-log.js";

const { electron } = vi.hoisted(() => ({
  electron: {
    folders: { logs: "", userData: "" },
    switches: new Set<string>(),
    isPackaged: true,
  },
}));

vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return electron.isPackaged;
    },
    getPath: (name: "logs" | "userData") => electron.folders[name],
    commandLine: { hasSwitch: (name: string) => electron.switches.has(name) },
  },
}));

let root: string;
let logFile: string;

beforeEach(() => {
  vi.resetModules();
  root = mkdtempSync(join(tmpdir(), "gogmeet-log-"));
  // Where electron-log would write by itself is the log of the GogMeet installed here.
  log.transports.file.resolvePathFn = () => join(root, "default.log");
  electron.folders = { logs: join(root, "logs"), userData: join(root, "user-data") };
  electron.switches.clear();
  electron.isPackaged = true;
  logFile = join(root, "logs", "main.log");
});

afterEach(() => {
  log.transports.file.level = false;
  log.transports.console.level = false;
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function loadLog(): Promise<typeof import("../../src/main/utils/log.js")> {
  return import("../../src/main/utils/log.js");
}

/** The same as `configureMainLogging`, without the copy on the terminal. */
async function loadConfiguredLog(): Promise<typeof import("../../src/main/utils/log.js")> {
  const module = await loadLog();
  module.configureMainLogging();
  log.transports.console.level = false;
  return module;
}

describe("the log file", () => {
  it("is main.log in the system's folder, with electron-log's own size limit", async () => {
    const { mainLog } = await loadConfiguredLog();
    mainLog.warn("tray-icon-missing");

    expect(readFileSync(logFile, "utf8")).toMatch(
      /^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}\] \[warn\] +\(main\) +tray-icon-missing\r?\n$/,
    );
    expect(log.transports.file.maxSize).toBe(1024 ** 2);
  });

  it("moves with the user data of a run that brings its own", async () => {
    electron.switches.add("user-data-dir");
    const { mainLog } = await loadConfiguredLog();
    mainLog.warn("tray-icon-missing");

    expect(existsSync(logFile)).toBe(false);
    expect(readFileSync(join(root, "user-data", "logs", "main.log"), "utf8")).toContain(
      "tray-icon-missing",
    );
  });

  it("is not touched by code that never configured it", async () => {
    const { mainLog } = await loadLog();
    mainLog.error("tray-icon-missing");
    expect(readdirSync(root)).toEqual([]);
  });

  it("gets one line per event, also with many fields", async () => {
    const { calendarLog } = await loadConfiguredLog();
    calendarLog.error("events-failed", {
      part: "alert",
      reason: "timeout",
      platform: "google-meet",
      version: "2.3.0-beta.4",
      signal: "SIGTERM",
      status: 503,
      exitCode: 4,
      count: 12,
      durationMs: 15_003.4,
      error: Object.assign(new TypeError("net::ERR_INTERNET_DISCONNECTED"), { code: "EPIPE" }),
    });
    // electron-log pads the scope.
    const written = readFileSync(logFile, "utf8").replaceAll(/ +/g, " ");
    expect(written.trimEnd().split("\n")).toEqual([
      expect.stringContaining(
        "[error] (calendar) events-failed part=alert reason=timeout platform=google-meet version=2.3.0-beta.4 " +
          "signal=SIGTERM status=503 exitCode=4 count=12 durationMs=15003 " +
          'error=TypeError code=EPIPE message="net::ERR_INTERNET_DISCONNECTED"',
      ),
    ]);
  });
});

/** One value of every kind that must never reach the file, and the parts to look for. */
const PRIVATE = {
  title: "Quarterly layoffs planning",
  shortTitle: "Layoffs",
  description: "Dial in and bring the severance list",
  url: "https://meet.google.com/abc-defg-hij?authuser=jane.doe@example.com",
  email: "jane.doe@example.com",
  accessToken: "ya29.a0AfB_byC-secret-access",
  refreshToken: "1//0gSecretRefresh-token",
  authorizationCode: "4/0AX4XfWhSecretCode",
  body: '{"error":{"message":"jane.doe@example.com has no access to Quarterly layoffs planning"}}',
  path: "/Users/jane.doe/Library/Application Support/GogMeet/settings.json",
} as const;

const TRACES = [
  "layoffs",
  "severance",
  "meet.google.com",
  "abc-defg-hij",
  "jane",
  "example.com",
  "secret",
  "Secret",
  "no access",
  "Application Support",
  "/Users",
];

describe("what a line can say", () => {
  it.each(Object.entries(PRIVATE))("never has a %s", async (_kind, value) => {
    const { mainLog } = await loadConfiguredLog();
    // The types already refuse every one of these; the cast stands for a mistake behind an `any`.
    const smuggle = mainLog.As<{
      warn: (event: string, fields?: Record<string, unknown>) => void;
      failing: (task: string, fields?: Record<string, unknown>) => void;
      working: (task: string, part?: string) => void;
    }>();
    smuggle.warn(value);
    for (const field of ["part", "reason", "platform", "version", "signal", "status", "exitCode"]) {
      smuggle.warn("leak", { [field]: value });
    }
    smuggle.warn("leak", { count: value, durationMs: value, title: value, url: value });
    smuggle.failing(value, { part: value, reason: value });
    smuggle.working(value, value);
    const wrapped = new Error(value, { cause: new Error(value) });
    for (const error of [
      value,
      { message: value },
      wrapped,
      new TypeError(`Failed to parse URL from ${value}`),
      Object.assign(new Error(value), { name: value, code: value, syscall: value, errno: -13 }),
      Object.assign(new Error(`EACCES: ${value}`), { code: "EACCES", errno: -13, syscall: value }),
    ]) {
      smuggle.warn("leak", { error });
      smuggle.failing("leak", { error });
    }

    const written = readFileSync(logFile, "utf8");
    expect(written.split("\n").length).toBeGreaterThan(20);
    for (const trace of [value, ...TRACES]) expect(written).not.toContain(trace);
  });

  it("does not quote what JSON.parse, the file system or fetch say", async () => {
    const { mainLog } = await loadConfiguredLog();
    const failures = await Promise.allSettled([
      (async () => JSON.parse(`"${PRIVATE.title}`))(),
      (async () => JSON.parse(`${PRIVATE.title}`))(),
      open(join(root, PRIVATE.title, "settings.json")),
      writeFile(join(root, PRIVATE.title, "settings.json"), PRIVATE.body),
      fetch(`http://${PRIVATE.accessToken}:notaport`),
      (async () => new URL(PRIVATE.authorizationCode))(),
    ]);
    for (const failure of failures) {
      expect(failure.status).toBe("rejected");
      if (failure.status === "rejected") mainLog.warn("leak", { error: failure.reason });
    }

    const written = readFileSync(logFile, "utf8");
    for (const trace of [...TRACES, root]) expect(written).not.toContain(trace);
    expect(written).toContain('error=Error code=ENOENT message="no such file or directory, open"');
    expect(written).toContain('error=SyntaxError message="is not valid JSON"');
  });

  it.each([
    ["shows a developer the whole error", false, true],
    ["repeats only the line of the file in the packaged app", true, false],
  ])("on the terminal, %s", async (_title, packaged, whole) => {
    electron.isPackaged = packaged;
    const { mainLog, configureMainLogging } = await loadLog();
    configureMainLogging();
    const shown: string[] = [];
    vi.spyOn(log.transports.console, "writeFn").mockImplementation(({ message }) => {
      shown.push(message.data.map((part) => (part instanceof Error ? part.stack : part)).join(" "));
    });
    const error = new Error(PRIVATE.title);
    mainLog.error("startup-failed", { error });
    mainLog.failing("poll", { error });

    const line = "error=Error message=[redacted]";
    const lines = [`startup-failed ${line}`, `poll-failed ${line}`];
    expect(shown.map((text) => text.replaceAll(/%c|color: \w+/g, ""))).toEqual(
      lines.flatMap((text) => [
        expect.stringContaining(text),
        ...(whole ? [expect.stringContaining(error.stack ?? "?")] : []),
      ]),
    );
    const written = readFileSync(logFile, "utf8");
    expect(written.trimEnd().split("\n")).toEqual(
      lines.map((text) => expect.stringContaining(text)),
    );
    expect(written).not.toContain(PRIVATE.title);
  });
  it("reduces an error to its name, its code and a message without free text", async () => {
    const { mainLog } = await loadLog();
    const lines = captureLog();
    const report = (error: unknown): string => {
      mainLog.warn("x", { error });
      return lines.pop()?.replace("[warn] (main) x", "").trim() ?? "";
    };

    expect(report(new RangeError("Invalid time value"))).toBe(
      'error=RangeError message="Invalid time value"',
    );
    expect(
      report(new TypeError("Cannot read properties of undefined (reading 'Quarterly layoffs')")),
    ).toBe('error=TypeError message="Cannot read properties of undefined"');
    expect(report(new Error("Meet Jane at noon"))).toBe("error=Error message=[redacted]");
    expect(report(new Error(""))).toBe("error=Error");
    expect(report("Meet Jane at noon")).toBe("error=string");
    expect(report(undefined)).toBe("");
    // The wrapper says what was tried; the reason sits in its cause.
    const cause = Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:443"), {
      code: "ECONNREFUSED",
    });
    expect(report(new TypeError("fetch failed", { cause }))).toBe(
      "error=TypeError code=ECONNREFUSED message=[redacted]",
    );
    expect(report(Object.assign(new Error("swiftc: 3 errors"), { code: 1 }))).toBe(
      "error=Error code=1 message=[redacted]",
    );
  });

  it("finds what our own errors know about the failure, also behind a wrapper", async () => {
    const { calendarLog } = await loadLog();
    const lines = captureLog();
    const timeout = Object.assign(new Error("Swift helper timed out after 15000ms"), {
      failureKind: "timeout",
      signal: "SIGTERM",
      stdout: PRIVATE.title,
    });
    const refused = Object.assign(new Error("Google HTTP auth failure (403)"), {
      errorClass: "auth",
      status: 403,
      apiErrorCode: PRIVATE.email,
      cause: new TypeError("net::ERR_FAILED"),
    });
    calendarLog.warn("x", { error: new Error("Swift helper failed", { cause: timeout }) });
    calendarLog.warn("x", { error: new Error("Token exchange failed", { cause: refused }) });
    calendarLog.warn("x", { reason: "invalid-grant", error: refused });
    calendarLog.warn("x", { error: Object.assign(new Error(""), { exitCode: 4, signal: null }) });
    expect(lines).toEqual([
      "[warn] (calendar) x reason=timeout signal=SIGTERM error=Error message=[redacted]",
      '[warn] (calendar) x reason=auth status=403 error=Error message="net::ERR_FAILED"',
      '[warn] (calendar) x reason=invalid-grant status=403 error=Error message="net::ERR_FAILED"',
      "[warn] (calendar) x exitCode=4 error=Error",
    ]);
  });
  it("does not compile with text that was not spelled out in the code", () => {
    const accepted = [
      'log.warn("poll-failed");',
      'log.error("poll-failed", { reason: "timeout", part: "alert", status: 503 });',
      'log.warn("poll-failed", { reason: Math.random() > 0.5 ? "network" : "timeout" });',
      'log.warn("poll-failed", { error: failure, platform: undefined, exitCode: null });',
      'log.failing("poll", { reason: "timeout" });',
      'log.working("poll");',
    ];
    const rejected = [
      "log.warn(title);",
      "log.warn(`opened ${title}`);",
      'log.warn("opened" + title);',
      'log.warn("opened", { reason: title });',
      'log.warn("opened", { reason: `no ${title}` });',
      'log.warn("opened", { part: title });',
      'log.warn("opened", { platform: title });',
      'log.warn("opened", { version: title });',
      'log.warn("opened", { status: title });',
      'log.warn("opened", { title });',
      'log.warn("opened", title);',
      "log.failing(title, {});",
      'log.failing("opened", { reason: title });',
      "log.working(title);",
    ];
    expect(compileErrors(accepted)).toEqual([]);
    expect(compileErrors(rejected)).toEqual(rejected);
  }, 60_000);
});

/** The statements that TypeScript refuses, each compiled as a line of a module in `src/main`. */
function compileErrors(statements: readonly string[]): string[] {
  const { options } = ts.parseJsonConfigFileContent(
    ts.readConfigFile(resolve("src/main/tsconfig.json"), ts.sys.readFile).config,
    ts.sys,
    resolve("src/main"),
  );
  const file = resolve("src/main/utils/log-compile-check.ts");
  const header =
    'import { mainLog as log } from "./log.js"; declare const title: string; declare const failure: unknown;';
  const source = [header, ...statements].join("\n");
  const compilerOptions = { ...options, composite: false, incremental: false };
  const host = ts.createCompilerHost(compilerOptions);
  const readFile = host.readFile.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.readFile = (name) => (resolve(name) === file ? source : readFile(name));
  host.getSourceFile = (name, version, ...rest) =>
    resolve(name) === file
      ? ts.createSourceFile(name, source, version, true)
      : getSourceFile(name, version, ...rest);
  const program = ts.createProgram([file], compilerOptions, host);
  const checked = program.getSourceFile(file);
  const lines = ts
    .getPreEmitDiagnostics(program, checked)
    .map(({ start = 0 }) => checked?.getLineAndCharacterOfPosition(start).line ?? 0);
  return [...new Set(lines)]
    .toSorted((left, right) => left - right)
    .map((line) => statements[line - 1] ?? header);
}

describe("a failure that comes back at every attempt", () => {
  const POLL_MS = 2 * 60_000;
  let schedulerLog: ScopedLog;
  let lines: string[];

  beforeEach(async () => {
    // A Friday evening.
    vi.useFakeTimers({ now: Date.UTC(2027, 0, 1, 17) });
    ({ schedulerLog } = await loadLog());
    lines = captureLog();
  });

  function failPolls(polls: number, fields: LogFields<"network" | "timeout">): void {
    for (let poll = 0; poll < polls; poll++) {
      schedulerLog.failing("poll", fields);
      vi.advanceTimersByTime(POLL_MS);
    }
  }

  it("writes two lines for a whole weekend offline", () => {
    const pollsUntilMonday = (62 * 60 * 60_000) / POLL_MS;
    failPolls(pollsUntilMonday, { reason: "network" });
    expect(lines).toEqual(["[warn] (scheduler) poll-failed reason=network"]);

    schedulerLog.working("poll");
    schedulerLog.working("poll");
    expect(lines).toEqual([
      "[warn] (scheduler) poll-failed reason=network",
      "[info] (scheduler) poll-failure-ended reason=network failures=1860 durationMs=223200000",
    ]);
  });

  it("starts over when the failure turns into another one", () => {
    failPolls(3, { reason: "network" });
    failPolls(2, { reason: "timeout" });
    schedulerLog.working("poll");
    expect(lines).toEqual([
      "[warn] (scheduler) poll-failed reason=network",
      "[info] (scheduler) poll-failure-ended reason=network failures=3 durationMs=360000",
      "[warn] (scheduler) poll-failed reason=timeout",
      "[info] (scheduler) poll-failure-ended reason=timeout failures=2 durationMs=240000",
    ]);
  });

  it("does not take a longer wait for another failure", () => {
    schedulerLog.failing("poll", { reason: "timeout", durationMs: 15_001 });
    schedulerLog.failing("poll", { reason: "timeout", durationMs: 15_007 });
    expect(lines).toEqual(["[warn] (scheduler) poll-failed reason=timeout durationMs=15001"]);
  });

  it("takes a failure for the same one while its reason is the same", () => {
    const network = (message: string): Error =>
      Object.assign(new TypeError(message), { errorClass: "network" });
    schedulerLog.failing("poll", { error: network("net::ERR_INTERNET_DISCONNECTED") });
    schedulerLog.failing("poll", { error: network("net::ERR_NETWORK_IO_SUSPENDED") });
    schedulerLog.failing("poll", { reason: "network" });
    schedulerLog.working("poll");
    schedulerLog.failing("poll", { error: new TypeError("Object has been destroyed") });
    schedulerLog.failing("poll", { error: new RangeError("Invalid time value") });
    expect(lines).toEqual([
      '[warn] (scheduler) poll-failed reason=network error=TypeError message="net::ERR_INTERNET_DISCONNECTED"',
      "[info] (scheduler) poll-failure-ended reason=network failures=3 durationMs=0",
      '[warn] (scheduler) poll-failed error=TypeError message="Object has been destroyed"',
      '[info] (scheduler) poll-failure-ended error=TypeError message="Object has been destroyed" failures=1 durationMs=0',
      '[warn] (scheduler) poll-failed error=RangeError message="Invalid time value"',
    ]);
  });

  it("keeps tasks and their parts apart", () => {
    schedulerLog.failing("poll", { reason: "network" });
    schedulerLog.failing("record", { part: "invalid-iso", count: 1 });
    schedulerLog.failing("record", { part: "invalid-id", count: 2 });
    schedulerLog.working("record", "invalid-id");
    schedulerLog.working("other");
    expect(lines).toEqual([
      "[warn] (scheduler) poll-failed reason=network",
      "[warn] (scheduler) record-failed part=invalid-iso count=1",
      "[warn] (scheduler) record-failed part=invalid-id count=2",
      "[info] (scheduler) record-failure-ended part=invalid-id count=2 failures=1 durationMs=0",
    ]);
  });
});
