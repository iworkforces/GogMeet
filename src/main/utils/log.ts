/**
 * The way for the main process to report a warning or an error. Production builds drop every
 * `console` call, so only what goes through here can be read later, in `main.log`.
 *
 * People send that file to us, and it must not tell what their meetings are or who is in them. A
 * line is therefore a fixed event name with a few allowlisted fields. Text from anywhere else does
 * not compile, and if it gets here all the same it is written as `[redacted]`.
 */

import log from "electron-log";
import { app } from "electron";
import { join } from "node:path";
import { getSystemErrorMap } from "node:util";

import { detectPlatform, type MeetingPlatform } from "../../domain/services/platform.js";
import { As } from "../../shared/utils/as.js";

// Until `configureMainLogging` has chosen the file. Tests and scripts load these modules too, and
// electron-log's default is the log of the GogMeet that is installed on the machine.
log.transports.file.level = false;

/** `string`, and a template with a hole in it, become `never`: only words spelled out in the code compile. */
type Literal<T extends string> = Record<never, never> extends Record<T, 1> ? never : T;

type AppVersion = `${number}.${number}.${number}` | `${number}.${number}.${number}-beta.${number}`;

/** Everything a line can say besides its event name. */
export interface LogFields<Reason extends string = never, Part extends string = never> {
  /** Which one of several: a window, a stored file, a startup step. */
  readonly part?: Literal<Part> | undefined;
  readonly reason?: Literal<Reason> | undefined;
  readonly platform?: MeetingPlatform | "other" | undefined;
  readonly version?: AppVersion | undefined;
  readonly signal?: NodeJS.Signals | null | undefined;
  /** HTTP status, or Chromium's network error number. */
  readonly status?: number | undefined;
  readonly exitCode?: number | null | undefined;
  readonly count?: number | undefined;
  readonly durationMs?: number | undefined;
  /** Any thrown value. Only its name, its code and a message without free text are written. */
  readonly error?: unknown;
}

type Write = <Event extends string, Reason extends string = never, Part extends string = never>(
  event: Literal<Event>,
  fields?: LogFields<Reason, Part>,
) => void;

export interface ScopedLog {
  readonly info: Write;
  readonly warn: Write;
  readonly error: Write;
  /**
   * For work that is tried again and again: call it after every failed attempt. Writes
   * `<task>-failed` when the failure is a new one, and nothing while it stays the same.
   */
  readonly failing: Write;
  /**
   * Call it after every attempt that worked. If the task was failing, writes
   * `<task>-failure-ended` with how often and for how long.
   */
  readonly working: <Task extends string, Part extends string = never>(
    task: Literal<Task>,
    part?: Literal<Part>,
  ) => void;
}

const REDACTED = "[redacted]";

function matching(pattern: RegExp): (value: unknown) => string {
  return (value) => (typeof value === "string" && pattern.test(value) ? value : REDACTED);
}

function wholeNumber(value: unknown): string {
  return typeof value === "number" ? String(Math.round(value)) : REDACTED;
}

/** Our own words are lower case with hyphens, so a name or a title with a capital never passes for one. */
const word = matching(/^[a-z][a-z0-9]*(?:-[a-z0-9]+){0,7}$/);

/** The order of the fields in a line. A field without an entry here is never written. */
const FORMATS: Readonly<Record<Exclude<keyof LogFields, "error">, (value: unknown) => string>> = {
  part: word,
  reason: word,
  platform: word,
  version: matching(/^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-beta\.\d{1,4})?$/),
  signal: matching(/^SIG[A-Z0-9]{2,8}$/),
  status: wholeNumber,
  exitCode: wholeNumber,
  count: wholeNumber,
  durationMs: wholeNumber,
};

/** Where our own error classes, and those of Node, keep the value of a field. */
const ERROR_PROPERTIES: Readonly<Record<string, readonly string[]>> = {
  reason: ["failureKind", "errorClass"],
  signal: ["signal"],
  status: ["status"],
  exitCode: ["exitCode"],
};

const errorName = matching(/^[A-Za-z]{0,60}Error$/);

/** What JavaScript and Electron say themselves. Other messages may quote a title, a link or a path. */
const KNOWN_MESSAGES = [
  "Cannot read properties of undefined",
  "Cannot read properties of null",
  "Cannot set properties of undefined",
  "Cannot set properties of null",
  "is not a function",
  "is not iterable",
  "is not valid JSON",
  "Unexpected end of JSON input",
  "Invalid time value",
  "Maximum call stack size exceeded",
  "Object has been destroyed",
] as const;

/** An error and what caused it. A wrapper says what was tried, so the reason may sit further in. */
function errorChain(error: unknown): Error[] {
  const chain: Error[] = [];
  for (let next = error; next instanceof Error && chain.length < 5; next = next.cause) {
    chain.push(next);
  }
  return chain;
}

function property(error: Error, name: string): unknown {
  return As<Readonly<Record<string, unknown>>>(error)[name];
}

function firstDefined<T, R>(items: readonly T[], pick: (item: T) => R | null): R | undefined {
  for (const item of items) {
    const picked = pick(item);
    if (picked !== undefined && picked !== null) return picked;
  }
  return undefined;
}

/** `EACCES`, `ERR_UPDATER_…` or the exit code of a program. */
function errorCode(error: Error): string | undefined {
  const code = property(error, "code");
  if (Number.isInteger(code)) return String(code);
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : undefined;
}

/** The part of a message that is ours to repeat: looked up or picked from a list, never copied. */
function safeMessage(error: Error): string | undefined {
  const errno = property(error, "errno");
  const [name, text] = (typeof errno === "number" && getSystemErrorMap().get(errno)) || [];
  // Chromium numbers its errors too, and means something else by them.
  if (text !== undefined && name === property(error, "code")) {
    const syscall = property(error, "syscall");
    return typeof syscall === "string" && /^[a-z]{2,16}$/.test(syscall)
      ? `${text}, ${syscall}`
      : text;
  }
  return (
    /\bnet::ERR_[A-Z0-9_]{1,60}\b/.exec(error.message)?.[0] ??
    KNOWN_MESSAGES.find((known) => error.message.includes(known))
  );
}

function describeError(error: unknown, chain: readonly Error[]): string[] {
  const [thrown] = chain;
  if (thrown === undefined) return [`error=${typeof error}`];
  const code = firstDefined(chain, errorCode);
  const message = firstDefined(chain, safeMessage);
  const parts = [`error=${errorName(thrown.name)}`];
  if (code !== undefined) parts.push(`code=${code}`);
  if (message !== undefined) parts.push(`message="${message}"`);
  else if (thrown.message !== "") parts.push(`message=${REDACTED}`);
  return parts;
}

/** The fields once the types have done their work. */
type AnyFields = Omit<LogFields, "part" | "reason"> & {
  readonly part?: string | undefined;
  readonly reason?: string | undefined;
};

interface Description {
  /** Everything there is to say. */
  readonly full: string;
  /** What tells one kind of failure from another. The same text again means the same failure. */
  readonly kind: string;
}

function describe(fields: AnyFields): Description {
  const values = As<Readonly<Record<string, unknown>>>(fields);
  const chain = errorChain(fields.error);
  const parts = new Map<string, string>();
  for (const [name, format] of Object.entries(FORMATS)) {
    const value =
      values[name] ??
      firstDefined(ERROR_PROPERTIES[name] ?? [], (key) =>
        firstDefined(chain, (error) => property(error, key)),
      );
    if (value !== undefined && value !== null) parts.set(name, `${name}=${format(value)}`);
  }
  const error = fields.error === undefined ? [] : describeError(fields.error, chain);
  const full = [...parts.values(), ...error].join(" ");
  // An offline Mac that wakes now and then sees several network errors, and one wait is never
  // exactly as long as another.
  const hasReason = parts.has("reason");
  parts.delete("durationMs");
  return { full, kind: [...parts.values(), ...(hasReason ? [] : error)].join(" ") };
}

interface OngoingFailure {
  readonly kind: string;
  readonly sinceMs: number;
  failures: number;
}

const ongoingFailures = new Map<string, OngoingFailure>();

type Level = "info" | "warn" | "error";

function createScopedLog(scope: string): ScopedLog {
  const target = log.scope(scope);

  function write(level: Level, event: string, ...details: string[]): void {
    target[level]([word(event), ...details.filter((text) => text !== "")].join(" "));
  }

  function report(level: Level, event: string, text: string, error: unknown): void {
    write(level, event, text);
    // Whole, with its message and stack, on the terminal of a development run and nowhere else.
    if (error !== undefined) target.debug(error);
  }

  function failureKey(task: string, part: string | undefined): string {
    return [scope, task, part ?? ""].join(" ");
  }

  function working(task: string, part?: string): void {
    const key = failureKey(task, part);
    const ended = ongoingFailures.get(key);
    if (ended === undefined) return;
    ongoingFailures.delete(key);
    write(
      "info",
      `${task}-failure-ended`,
      ended.kind,
      `failures=${ended.failures}`,
      `durationMs=${Date.now() - ended.sinceMs}`,
    );
  }

  function failing(task: string, fields: AnyFields = {}): void {
    const key = failureKey(task, fields.part);
    const { full, kind } = describe(fields);
    const current = ongoingFailures.get(key);
    if (current?.kind === kind) {
      current.failures++;
      return;
    }
    working(task, fields.part);
    ongoingFailures.set(key, { kind, sinceMs: Date.now(), failures: 1 });
    report("warn", `${task}-failed`, full, fields.error);
  }

  function writer(level: Level) {
    return (event: string, fields: AnyFields = {}): void =>
      report(level, event, describe(fields).full, fields.error);
  }

  return {
    info: writer("info"),
    warn: writer("warn"),
    error: writer("error"),
    failing,
    working,
  };
}
export const mainLog: ScopedLog = createScopedLog("main");
export const schedulerLog: ScopedLog = createScopedLog("scheduler");
export const calendarLog: ScopedLog = createScopedLog("calendar");
export const swiftLog: ScopedLog = createScopedLog("swift");
export const settingsLog: ScopedLog = createScopedLog("settings");
export const updaterLog: ScopedLog = createScopedLog("updater");
export const ipcLog: ScopedLog = createScopedLog("ipc");
export const systemLog: ScopedLog = createScopedLog("system");
export const windowLog: ScopedLog = createScopedLog("window");

/** What a line says about a meeting link. The link itself opens the meeting to anybody. */
export function loggablePlatform(url: string): MeetingPlatform | "other" {
  return detectPlatform(url) ?? "other";
}

/** A version for a log line, or nothing when the update feed calls it something else. */
export function loggableVersion(version: string): AppVersion | undefined {
  return FORMATS.version(version) === version ? As<AppVersion>(version) : undefined;
}

/**
 * `main.log` in the system's folder for logs, or beside the user data of a run that brings its own.
 * macOS names the first folder after the app, so such a run would write into the real one.
 */
function logFilePath(): string {
  const folder = app.commandLine.hasSwitch("user-data-dir")
    ? join(app.getPath("userData"), "logs")
    : app.getPath("logs");
  return join(folder, "main.log");
}

/** Turn on the log file and the copy on the terminal. Works before Electron is ready. */
export function configureMainLogging(): void {
  log.transports.file.resolvePathFn = logFilePath;
  log.transports.file.level = "info";
  log.transports.console.level = app.isPackaged ? "info" : "debug";
}

/** Forget the failures that are still going on. */
export function _resetLoggedFailuresForTests(): void {
  ongoingFailures.clear();
}
