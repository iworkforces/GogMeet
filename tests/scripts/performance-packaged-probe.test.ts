import { describe, it, expect, afterEach, beforeEach, onTestFinished, vi } from "vitest";
import { once, on } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { FAKE_APP, perfTestFolder } from "../helpers/perf-script.js";
import {
  createProbeUserDataDir,
  cleanupProbeUserDataDir,
  isValidProbeMode,
  KILL_GRACE_MS,
  launchPackagedProbe,
  withPackagedProbe,
  PERF_PROBE_USER_DATA_PREFIX,
  PERF_TRACE_FILENAME,
} from "../../scripts/performance/helpers/packaged-probe.mjs";

describe("packaged-probe helper", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const r of roots) {
      try {
        cleanupProbeUserDataDir(r);
      } catch {
        try {
          rmSync(r, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
    roots.length = 0;
  });

  it("validates finite modes", () => {
    expect(isValidProbeMode("startup")).toBe(true);
    expect(isValidProbeMode("evil")).toBe(false);
  });

  it("creates and cleans prefixed userData under tmpdir", () => {
    const dir = createProbeUserDataDir();
    roots.push(dir);
    expect(dir.includes(PERF_PROBE_USER_DATA_PREFIX)).toBe(true);
    expect(existsSync(dir)).toBe(true);
    cleanupProbeUserDataDir(dir);
    expect(existsSync(dir)).toBe(false);
    roots.length = 0;
  });

  it("refuses to delete non-probe paths", () => {
    const dir = join(tmpdir(), "not-a-probe-dir");
    mkdirSync(dir, { recursive: true });
    try {
      expect(() => cleanupProbeUserDataDir(dir)).toThrow(/Refusing/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks when electron path missing", async () => {
    const userDataDir = createProbeUserDataDir();
    roots.push(userDataDir);
    const outputDir = createProbeUserDataDir();
    roots.push(outputDir);
    const result = await launchPackagedProbe({
      electronPath: join(tmpdir(), "definitely-missing-electron-binary"),
      mode: "startup",
      userDataDir,
      outputDir,
      timeoutMs: 1_000,
    });
    expect(result.status).toBe("blocked");
    expect(result.reason).toBe("native-runner-unavailable");
  });

  it("blocks invalid mode", async () => {
    const userDataDir = createProbeUserDataDir();
    roots.push(userDataDir);
    const outputDir = createProbeUserDataDir();
    roots.push(outputDir);
    const result = await launchPackagedProbe({
      electronPath: process.execPath, // exists but mode invalid
      mode: "not-a-mode",
      userDataDir,
      outputDir,
      timeoutMs: 500,
    });
    expect(result.status).toBe("blocked");
  });
});

/** Waits for the lines the stand-in app reports. */
async function probeEvents(): Promise<{ port: string; connection: () => Promise<ProbeConnection> }> {
  const server = createServer();
  const sockets: Socket[] = [];
  server.on("connection", (socket) => {
    sockets.push(socket);
    // A killed process may reset its connection instead of closing it.
    socket.on("error", () => undefined);
  });
  const connections = on(server, "connection");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    port: String(address.port),
    connection: async () => {
      const [socket]: [Socket] = (await connections.next()).value;
      const lines = on(createInterface({ input: socket }), "line");
      return {
        closed: once(socket, "close"),
        line: async () => (await lines.next()).value[0],
        send: (text) => socket.write(text),
      };
    },
  };
}

interface ProbeConnection {
  readonly closed: Promise<unknown>;
  readonly line: () => Promise<string>;
  readonly send: (text: string) => void;
}

const LIMIT_MS = 1_000;

describe("launchPackagedProbe with a real child", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function launch(behaviour: string, port?: string) {
    const folder = perfTestFolder();
    writeFileSync(join(folder, "tray.jsonl"), "{}\n");
    const userDataDir = createProbeUserDataDir();
    const outputDir = join(folder, "out");
    const done = withPackagedProbe({
      electronPath: process.execPath,
      appArgs: [FAKE_APP],
      mode: "tray",
      userDataDir,
      outputDir,
      timeoutMs: LIMIT_MS,
      env: {
        FAKE_PROBE: behaviour,
        FAKE_PROBE_TRACES: folder,
        ...(port === undefined ? {} : { FAKE_PROBE_PORT: port }),
      },
    });
    return { done, userDataDir, outputDir };
  }

  it("accepts a probe that finishes just in time and leaves no timer behind", async () => {
    const events = await probeEvents();
    const { done, userDataDir, outputDir } = launch("finish-when-told", events.port);
    const app = await events.connection();
    await app.line();
    vi.advanceTimersByTime(LIMIT_MS - 1);
    app.send("go");

    expect(await done).toMatchObject({
      status: "ok",
      exitCode: 0,
      tracePath: join(outputDir, PERF_TRACE_FILENAME),
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(existsSync(userDataDir)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "kills a probe that ignores SIGTERM after the grace period",
    async () => {
      const events = await probeEvents();
      const { done, userDataDir } = launch("ignore-sigterm", events.port);
      const app = await events.connection();
      await app.line();
      vi.advanceTimersByTime(LIMIT_MS);
      expect(await app.line()).toBe("sigterm");
      vi.advanceTimersByTime(KILL_GRACE_MS);

      expect(await done).toMatchObject({ status: "timeout", exitCode: null, tracePath: null });
      expect(vi.getTimerCount()).toBe(0);
      expect(existsSync(userDataDir)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports timeout for a probe that quits politely after its limit",
    async () => {
      const events = await probeEvents();
      const { done, outputDir } = launch("quit-on-sigterm", events.port);
      const app = await events.connection();
      await app.line();
      vi.advanceTimersByTime(LIMIT_MS);

      expect(await done).toMatchObject({
        status: "timeout",
        exitCode: 0,
        // Kept for inspection only.
        tracePath: join(outputDir, PERF_TRACE_FILENAME),
      });
      // No second signal can follow.
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.skipIf(process.platform === "win32")(
    "asks taskkill for exactly the tree it started on Windows",
    async () => {
      const bin = perfTestFolder();
      const log = join(bin, "taskkill.log");
      writeFileSync(
        join(bin, "taskkill"),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nkill -9 "$2"\n`,
        { mode: 0o755 },
      );
      vi.stubEnv("PATH", `${bin}${delimiter}${process.env["PATH"]}`);
      const events = await probeEvents();
      const { done } = launch("ignore-sigterm", events.port);
      const app = await events.connection();
      const pid = (await app.line()).split(" ")[1];
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      vi.advanceTimersByTime(LIMIT_MS);

      expect(await done).toMatchObject({ status: "timeout" });
      expect(readFileSync(log, "utf8")).toBe(`/PID ${pid} /T /F\n`);
    },
  );

  it.skipIf(process.platform !== "win32")(
    "ends the helper processes of a hung probe on Windows",
    async () => {
      const events = await probeEvents();
      const { done } = launch("with-helper-process", events.port);
      const processes = [await events.connection(), await events.connection()];
      for (const started of processes) await started.line();
      vi.advanceTimersByTime(LIMIT_MS);

      expect(await done).toMatchObject({ status: "timeout" });
      await Promise.all(processes.map((ended) => ended.closed));
    },
  );

  it.each([
    ["refuse", { status: "blocked", exitCode: 2, reason: "probe-preflight-refused" }],
    ["fail", { status: "crash", exitCode: 1 }],
    ["no-trace", { status: "crash", exitCode: 0, reason: "missing-trace" }],
  ])("keeps the meaning of the other exits: %s", async (behaviour, expected) => {
    expect(await launch(behaviour).done).toMatchObject(expected);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.skipIf(process.platform === "win32")(
    "calls a probe that was killed from outside a crash, not a timeout",
    async () => {
      expect(await launch("killed-from-outside").done).toMatchObject({ status: "crash" });
    },
  );

  it("reports an app that cannot be started as a crash without its path", async () => {
    const folder = perfTestFolder();
    const result = await withPackagedProbe({
      electronPath: folder,
      mode: "tray",
      outputDir: join(folder, "out"),
      timeoutMs: LIMIT_MS,
    });
    expect(result).toMatchObject({ status: "crash", tracePath: null });
    expect(result.reason).toMatch(/^spawn-failed:[A-Z]+$/);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("packaged-probe constants", () => {
  it("exports fixed trace filename", () => {
    expect(PERF_TRACE_FILENAME).toBe("gogmeet-perf-trace-v1.jsonl");
  });
});
