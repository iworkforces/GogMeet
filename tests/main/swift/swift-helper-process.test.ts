import { describe, it, expect, afterEach, beforeEach, onTestFinished, vi } from "vitest";
import { writeFile, chmod, mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { EventEmitter, on } from "node:events";
import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";

/**
 * Hoisted spawn control: default to real child_process.spawn so existing
 * fixture tests keep working; individual cases override with mock children
 * or synchronous throws for hard-to-reach branches.
 */
const spawnControl = vi.hoisted(() => {
  let realSpawn: ((...args: unknown[]) => unknown) | null = null;
  const spawnMock = vi.fn((...args: unknown[]) => {
    if (!realSpawn) {
      throw new Error("real spawn not installed yet");
    }
    return realSpawn(...args);
  });

  return {
    spawnMock,
    setRealSpawn(fn: (...args: unknown[]) => unknown): void {
      realSpawn = fn;
    },
    useRealSpawn(): void {
      spawnMock.mockImplementation((...args: unknown[]) => {
        if (!realSpawn) {
          throw new Error("real spawn not installed yet");
        }
        return realSpawn(...args);
      });
    },
    useMockChild(child: unknown): void {
      spawnMock.mockImplementation(() => child);
    },
    useSpawnThrow(err: unknown): void {
      spawnMock.mockImplementation(() => {
        throw err;
      });
    },
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  spawnControl.setRealSpawn(actual.spawn as unknown as (...args: unknown[]) => unknown);
  spawnControl.useRealSpawn();
  return {
    ...actual,
    spawn: spawnControl.spawnMock,
  };
});

import {
  runSwiftHelperProcess,
  SWIFT_HELPER_STDOUT_LIMIT_BYTES,
  SWIFT_HELPER_STDERR_LIMIT_BYTES,
  SWIFT_HELPER_TIMEOUT_MS,
  SWIFT_HELPER_KILL_GRACE_MS,
  SwiftHelperProcessError,
  isIntegritySpawnFailure,
} from "../../../src/main/swift/swift-helper-process.js";
import { calendarLiveOk } from "../../../src/domain/entities/calendar-result.js";
import { createCalendarRefreshCoordinator } from "../../../src/main/calendar/refresh-coordinator.js";
import { createMockEvent } from "../../helpers/test-utils.js";

const tempDirs: string[] = [];

beforeEach(() => {
  spawnControl.useRealSpawn();
});

afterEach(async () => {
  spawnControl.useRealSpawn();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

type MockChild = ChildProcessWithoutNullStreams & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
};

/**
 * Minimal duplex child used to exercise runner branches without a real binary.
 * Like Node, `kill()` sets `killed` as soon as the signal is sent, whether or not
 * the process ends; only an ended process has an exit code or a signal.
 */
function createMockChild(options: { ignoresSigterm?: boolean } = {}): MockChild {
  const child = new EventEmitter() as MockChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn((signal: NodeJS.Signals) => {
    child.killed = true;
    if (signal === "SIGTERM" && options.ignoresSigterm === true) return true;
    queueMicrotask(() => {
      child.signalCode = signal;
      child.emit("close", null, signal);
    });
    return true;
  }) as unknown as ChildProcessWithoutNullStreams["kill"];
  return child;
}

function sentSignals(child: MockChild): unknown[] {
  return vi.mocked(child.kill).mock.calls.map(([signal]) => signal);
}

/** What `spawn` returns when the system has no file descriptors left. */
function createChildWithoutStreams(code: "EMFILE" | "ENFILE"): EventEmitter {
  const child = Object.assign(new EventEmitter(), {
    pid: undefined,
    exitCode: null as number | null,
    signalCode: null,
    kill: vi.fn(() => false),
  });
  process.nextTick(() => {
    child.exitCode = -24;
    child.emit("error", Object.assign(new Error(`spawn helper ${code}`), { code, errno: -24 }));
    child.emit("close", -24, null);
  });
  return child;
}

async function writeNodeFixture(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gogmeet-swift-helper-"));
  tempDirs.push(dir);
  const path = join(dir, "fixture.mjs");
  await writeFile(path, source, "utf-8");
  await chmod(path, 0o755);
  return path;
}

describe("runSwiftHelperProcess", () => {
  it("returns stdout from a successful child (chunked multi-MiB JSONL-like output)", async () => {
    // Generate ~2 MiB of chunked output via a real Node child.
    const line = `${JSON.stringify("id")}\n`;
    const targetBytes = 2 * 1024 * 1024;
    const path = await writeNodeFixture(`
      const line = ${JSON.stringify(line)};
      const target = ${targetBytes};
      let written = 0;
      while (written < target) {
        const n = Math.min(line.length, target - written);
        process.stdout.write(line.slice(0, n));
        written += n;
      }
    `);

    const result = await runSwiftHelperProcess({
      binaryPath: process.execPath,
      args: [path],
      timeoutMs: 10_000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.length).toBeGreaterThanOrEqual(targetBytes);
    expect(result.stdout.length).toBeLessThanOrEqual(targetBytes + line.length);
  });

  it("succeeds at stdout limit - 1 and limit", async () => {
    const limit = 64 * 1024; // use smaller limit for fast tests of boundary math
    for (const size of [limit - 1, limit]) {
      const path = await writeNodeFixture(`
        process.stdout.write(Buffer.alloc(${size}, 0x61));
      `);
      const result = await runSwiftHelperProcess({
        binaryPath: process.execPath,
        args: [path],
        stdoutLimitBytes: limit,
        timeoutMs: 5_000,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.length).toBe(size);
    }
  });

  it("fails at stdout limit + 1 with stdout-overflow and retains bounded bytes", async () => {
    const limit = 32 * 1024;
    const path = await writeNodeFixture(`
      process.stdout.write(Buffer.alloc(${limit + 1}, 0x62));
      // Keep alive briefly so kill path can run
      setTimeout(() => {}, 2000);
    `);
    await expect(
      runSwiftHelperProcess({
        binaryPath: process.execPath,
        args: [path],
        stdoutLimitBytes: limit,
        timeoutMs: 5_000,
        killGraceMs: 50,
      }),
    ).rejects.toMatchObject({
      name: "SwiftHelperProcessError",
      failureKind: "stdout-overflow",
    });
  });

  it("fails at stderr limit + 1 with stderr-overflow", async () => {
    const limit = 8 * 1024;
    const path = await writeNodeFixture(`
      process.stderr.write(Buffer.alloc(${limit + 1}, 0x63));
      setTimeout(() => {}, 2000);
    `);
    await expect(
      runSwiftHelperProcess({
        binaryPath: process.execPath,
        args: [path],
        stderrLimitBytes: limit,
        timeoutMs: 5_000,
        killGraceMs: 50,
      }),
    ).rejects.toMatchObject({
      name: "SwiftHelperProcessError",
      failureKind: "stderr-overflow",
    });
  });

  it("aborts on upstream AbortSignal and settles once", async () => {
    const path = await writeNodeFixture(`
      setInterval(() => process.stdout.write("x"), 20);
    `);
    const controller = new AbortController();
    const promise = runSwiftHelperProcess({
      binaryPath: process.execPath,
      args: [path],
      signal: controller.signal,
      timeoutMs: 10_000,
      killGraceMs: 50,
    });
    setTimeout(() => controller.abort(), 30);
    await expect(promise).rejects.toMatchObject({
      failureKind: "abort",
    });
  });

  it("times out and kills the child", async () => {
    const path = await writeNodeFixture(`
      setInterval(() => {}, 1000);
    `);
    await expect(
      runSwiftHelperProcess({
        binaryPath: process.execPath,
        args: [path],
        timeoutMs: 80,
        killGraceMs: 30,
      }),
    ).rejects.toMatchObject({
      failureKind: "timeout",
    });
  });

  it("classifies spawn ENOENT as integrity spawn failure", async () => {
    try {
      await runSwiftHelperProcess({
        binaryPath: join(tmpdir(), "gogmeet-definitely-missing-binary-xyz"),
        args: [],
        timeoutMs: 2_000,
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(SwiftHelperProcessError);
      const e = err as SwiftHelperProcessError;
      expect(e.failureKind).toBe("spawn");
      expect(isIntegritySpawnFailure(e)).toBe(true);
    }
  });

  it("surfaces semantic non-zero exit codes without overflow", async () => {
    for (const code of [2, 3, 4]) {
      const path = await writeNodeFixture(`process.exit(${code});`);
      try {
        await runSwiftHelperProcess({
          binaryPath: process.execPath,
          args: [path],
          timeoutMs: 5_000,
        });
        expect.unreachable(`exit ${code} should throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(SwiftHelperProcessError);
        const e = err as SwiftHelperProcessError;
        expect(e.failureKind).toBe("exit");
        expect(e.exitCode).toBe(code);
        expect(isIntegritySpawnFailure(e)).toBe(false);
      }
    }
  });

  it("exports production safety ceilings", () => {
    expect(SWIFT_HELPER_STDOUT_LIMIT_BYTES).toBe(8 * 1024 * 1024);
    expect(SWIFT_HELPER_STDERR_LIMIT_BYTES).toBe(256 * 1024);
    expect(SWIFT_HELPER_TIMEOUT_MS).toBe(15_000);
    expect(SWIFT_HELPER_KILL_GRACE_MS).toBe(5_000);
  });

  it("rejects immediately when AbortSignal is already aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("pre-aborted");
    reason.name = "TimeoutError";
    controller.abort(reason);

    await expect(
      runSwiftHelperProcess({
        binaryPath: process.execPath,
        args: ["-e", "process.exit(0)"],
        signal: controller.signal,
        timeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({
      failureKind: "abort",
      message: expect.stringContaining("TimeoutError"),
    });
  });

  // Windows does not deliver POSIX signals to Node children the same way
  // (process.kill(pid, "SIGTERM") often surfaces as a plain exit). Signal
  // classification is covered cross-platform via the mock close path below.
  it.skipIf(process.platform === "win32")(
    "surfaces signal failures when a real child is killed with SIGTERM",
    async () => {
      const path = await writeNodeFixture(`
      process.kill(process.pid, "SIGTERM");
      setInterval(() => {}, 1000);
    `);
      await expect(
        runSwiftHelperProcess({
          binaryPath: process.execPath,
          args: [path],
          timeoutMs: 5_000,
          killGraceMs: 50,
        }),
      ).rejects.toMatchObject({
        failureKind: "signal",
        signal: "SIGTERM",
      });
    },
  );

  it("classifies close-with-signal as signal failure (cross-platform)", async () => {
    const child = createMockChild();
    spawnControl.useMockChild(child);

    const promise = runSwiftHelperProcess({
      binaryPath: "/mock-helper",
      timeoutMs: 2_000,
      killGraceMs: 10,
    });

    child.emit("close", null, "SIGTERM");

    await expect(promise).rejects.toMatchObject({
      failureKind: "signal",
      signal: "SIGTERM",
    });
  });

  it("classifies ENOEXEC as integrity spawn failure and rejects non-spawn kinds", () => {
    expect(isIntegritySpawnFailure({ failureKind: "spawn", spawnCode: "ENOEXEC" })).toBe(true);
    expect(isIntegritySpawnFailure({ failureKind: "spawn", spawnCode: "EACCES" })).toBe(false);
    expect(isIntegritySpawnFailure({ failureKind: "spawn", spawnCode: undefined })).toBe(false);
    expect(isIntegritySpawnFailure({ failureKind: "exit", spawnCode: "ENOENT" })).toBe(false);
    expect(isIntegritySpawnFailure({ failureKind: "timeout", spawnCode: "ENOENT" })).toBe(false);
  });

  it("maps synchronous spawn throw with errno code to spawn failure", async () => {
    spawnControl.useSpawnThrow(Object.assign(new Error("sync spawn denied"), { code: "EACCES" }));

    await expect(
      runSwiftHelperProcess({
        binaryPath: "/tmp/gogmeet-not-used",
        timeoutMs: 1_000,
      }),
    ).rejects.toMatchObject({
      failureKind: "spawn",
      spawnCode: "EACCES",
      message: "sync spawn denied",
    });
  });

  it("maps synchronous non-Error spawn throw without code", async () => {
    spawnControl.useSpawnThrow("raw-spawn-failure");

    await expect(
      runSwiftHelperProcess({
        binaryPath: "/tmp/gogmeet-not-used",
        timeoutMs: 1_000,
      }),
    ).rejects.toMatchObject({
      failureKind: "spawn",
      spawnCode: undefined,
      message: "Swift helper spawn failed",
    });
  });

  it("accepts string stream chunks and resolves on exit 0", async () => {
    const child = createMockChild();
    spawnControl.useMockChild(child);

    const promise = runSwiftHelperProcess({
      binaryPath: "/mock-helper",
      timeoutMs: 2_000,
      killGraceMs: 20,
    });

    child.stdout.emit("data", "hello-");
    child.stdout.emit("data", Buffer.from("world"));
    child.stderr.emit("data", "diag");
    child.emit("close", 0, null);

    await expect(promise).resolves.toEqual({
      stdout: "hello-world",
      stderr: "diag",
      exitCode: 0,
    });
  });

  it("keeps a partial last chunk when stdout overflows mid-buffer", async () => {
    const child = createMockChild();
    spawnControl.useMockChild(child);
    const limit = 8;

    const promise = runSwiftHelperProcess({
      binaryPath: "/mock-helper",
      stdoutLimitBytes: limit,
      timeoutMs: 2_000,
      killGraceMs: 10,
    });

    // 4 bytes ok, then 8-byte chunk only keeps 4 more before overflow.
    child.stdout.emit("data", Buffer.from("abcd"));
    child.stdout.emit("data", Buffer.from("01234567"));
    // Further data after overflow is ignored.
    child.stdout.emit("data", Buffer.from("zzz"));
    child.emit("close", null, "SIGTERM");

    await expect(promise).rejects.toMatchObject({
      failureKind: "stdout-overflow",
      stdout: "abcd0123",
    });
  });

  it("overflows stderr with zero retained bytes when already at the limit", async () => {
    const child = createMockChild();
    spawnControl.useMockChild(child);
    const limit = 4;

    const promise = runSwiftHelperProcess({
      binaryPath: "/mock-helper",
      stderrLimitBytes: limit,
      timeoutMs: 2_000,
      killGraceMs: 10,
    });

    child.stderr.emit("data", Buffer.from("abcd"));
    child.stderr.emit("data", Buffer.from("x"));
    child.stderr.emit("data", Buffer.from("y"));
    child.emit("close", 1, null);

    await expect(promise).rejects.toMatchObject({
      failureKind: "stderr-overflow",
      stderr: "abcd",
    });
  });

  it("maps child error events to spawn failures (including empty messages)", async () => {
    const child = createMockChild();
    spawnControl.useMockChild(child);

    const promise = runSwiftHelperProcess({
      binaryPath: "/mock-helper",
      timeoutMs: 2_000,
      killGraceMs: 10,
    });

    const err = Object.assign(new Error(""), { code: "EAGAIN" });
    child.emit("error", err);
    child.emit("close", null, null);

    await expect(promise).rejects.toMatchObject({
      failureKind: "spawn",
      spawnCode: "EAGAIN",
      message: "Swift helper spawn failed",
    });
  });

  it("reports unknown exit when close fires without code or signal", async () => {
    const child = createMockChild();
    spawnControl.useMockChild(child);

    const promise = runSwiftHelperProcess({
      binaryPath: "/mock-helper",
      timeoutMs: 2_000,
      killGraceMs: 10,
    });

    child.emit("close", null, null);

    await expect(promise).rejects.toMatchObject({
      failureKind: "exit",
      message: expect.stringContaining("unknown"),
      exitCode: undefined,
    });
  });

  it("gives a person as long as they need", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const child = createMockChild();
    spawnControl.useMockChild(child);

    const promise = runSwiftHelperProcess({ binaryPath: "/fake/helper", interactive: true });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(child.kill).not.toHaveBeenCalled();
    child.stdout.emit("data", Buffer.from("full-access\n"));
    child.emit("close", 0, null);

    await expect(promise).resolves.toMatchObject({ stdout: "full-access\n" });
  });

  it("holds the stdin open that tells the helper whether the app is alive", async () => {
    const path = await writeNodeFixture(`
      process.stdin.once("end", () => process.stdout.write("app gone")).resume();
      process.stdout.write("ready");
    `);
    const promise = runSwiftHelperProcess({ binaryPath: process.execPath, args: [path] });
    const child = spawnControl.spawnMock.mock.results.at(-1)?.value as ChildProcess;
    onTestFinished(() => void child.kill("SIGKILL"));

    // Closing the pipe is what happens when the app ends.
    child.stdout?.once("data", () => child.stdin?.end());

    await expect(promise).resolves.toMatchObject({ stdout: "readyapp gone" });
    expect(child.stdin).not.toBeNull();
  });

  describe("a helper that ignores SIGTERM", () => {
    beforeEach(() => {
      // Only the runner's own deadlines are faked; real children keep running in real time.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it.skipIf(process.platform === "win32")(
      "is killed after the grace period and rejects with the timeout",
      async () => {
        const path = await writeNodeFixture(`
          process.on("SIGTERM", () => process.stdout.write("ignored"));
          setInterval(() => {}, 1000);
          process.stdout.write("ready");
        `);
        const promise = runSwiftHelperProcess({ binaryPath: process.execPath, args: [path] });
        const settled = vi.fn();
        promise.then(settled, settled);
        const child = spawnControl.spawnMock.mock.results.at(-1)?.value as ChildProcess;
        onTestFinished(() => void child.kill("SIGKILL"));
        const says = async (word: string): Promise<void> => {
          for await (const [chunk] of on(child.stdout!, "data")) {
            if (String(chunk).includes(word)) return;
          }
        };

        await says("ready");
        const ignored = says("ignored");
        await vi.advanceTimersByTimeAsync(SWIFT_HELPER_TIMEOUT_MS);
        await ignored;
        expect(child.killed).toBe(true);
        expect(child.exitCode).toBeNull();
        expect(settled).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(SWIFT_HELPER_KILL_GRACE_MS);
        await expect(promise).rejects.toMatchObject({
          failureKind: "timeout",
          signal: "SIGKILL",
        });
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it.each([
      { trigger: "timeout" },
      { trigger: "abort" },
      { trigger: "stdout-overflow" },
      { trigger: "stderr-overflow" },
    ])("escalates once after $trigger and keeps that reason", async ({ trigger }) => {
      const child = createMockChild({ ignoresSigterm: true });
      spawnControl.useMockChild(child);
      const controller = new AbortController();
      const promise = runSwiftHelperProcess({
        binaryPath: "/mock-helper",
        stdoutLimitBytes: 4,
        stderrLimitBytes: 4,
        signal: controller.signal,
      });
      const rejection = expect(promise).rejects.toMatchObject({ failureKind: trigger });

      if (trigger === "timeout") await vi.advanceTimersByTimeAsync(SWIFT_HELPER_TIMEOUT_MS);
      if (trigger === "abort") controller.abort();
      if (trigger === "stdout-overflow") child.stdout.emit("data", Buffer.from("12345"));
      if (trigger === "stderr-overflow") child.stderr.emit("data", Buffer.from("12345"));
      expect(sentSignals(child)).toEqual(["SIGTERM"]);

      await vi.advanceTimersByTimeAsync(SWIFT_HELPER_KILL_GRACE_MS - 1);
      expect(sentSignals(child)).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(1);

      await rejection;
      expect(sentSignals(child)).toEqual(["SIGTERM", "SIGKILL"]);
    });

    it("runs one termination sequence for repeated abort and overflow events", async () => {
      const child = createMockChild({ ignoresSigterm: true });
      spawnControl.useMockChild(child);
      const controller = new AbortController();
      const promise = runSwiftHelperProcess({
        binaryPath: "/mock-helper",
        stdoutLimitBytes: 4,
        stderrLimitBytes: 4,
        signal: controller.signal,
      });
      const rejection = expect(promise).rejects.toMatchObject({ failureKind: "stdout-overflow" });

      child.stdout.emit("data", Buffer.from("12345"));
      await vi.advanceTimersByTimeAsync(SWIFT_HELPER_KILL_GRACE_MS - 1);
      controller.abort();
      child.stderr.emit("data", Buffer.from("12345"));
      child.stdout.emit("data", Buffer.from("12345"));
      await vi.advanceTimersByTimeAsync(1);

      await rejection;
      expect(sentSignals(child)).toEqual(["SIGTERM", "SIGKILL"]);
      await vi.advanceTimersByTimeAsync(SWIFT_HELPER_TIMEOUT_MS);
      expect(sentSignals(child)).toEqual(["SIGTERM", "SIGKILL"]);
    });

    it("does not signal a child again when it exits within the grace period", async () => {
      const child = createMockChild();
      spawnControl.useMockChild(child);
      const promise = runSwiftHelperProcess({ binaryPath: "/mock-helper" });
      const rejection = expect(promise).rejects.toMatchObject({ failureKind: "timeout" });

      await vi.advanceTimersByTimeAsync(SWIFT_HELPER_TIMEOUT_MS);
      await rejection;

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(SWIFT_HELPER_KILL_GRACE_MS);
      expect(sentSignals(child)).toEqual(["SIGTERM"]);
    });

    it("releases the refresh coordinator so that the next poll starts a new helper", async () => {
      const stuck = createMockChild({ ignoresSigterm: true });
      spawnControl.useMockChild(stuck);
      const coordinator = createCalendarRefreshCoordinator(async (signal) => {
        const { stdout } = await runSwiftHelperProcess({ binaryPath: "/mock-helper", signal });
        return calendarLiveOk([createMockEvent({ title: stdout })], "complete", Date.now());
      });
      const blocked = expect(coordinator.requestRefresh()).rejects.toMatchObject({
        failureKind: "timeout",
      });
      await vi.advanceTimersByTimeAsync(SWIFT_HELPER_TIMEOUT_MS + SWIFT_HELPER_KILL_GRACE_MS);
      await blocked;

      const healthy = createMockChild();
      spawnControl.useMockChild(healthy);
      const next = coordinator.requestRefresh();
      healthy.stdout.emit("data", "after the kill");
      healthy.emit("close", 0, null);

      await expect(next).resolves.toMatchObject({
        result: { kind: "ok", events: [{ title: "after the kill" }] },
      });
      expect(stuck.kill).toHaveBeenCalledWith("SIGKILL");
    });
  });

  it.each(["EMFILE", "ENFILE"] as const)(
    "reports %s from a child without streams as a spawn failure",
    async (code) => {
      const escaped = vi.fn();
      process.on("uncaughtException", escaped);
      process.on("unhandledRejection", escaped);
      try {
        spawnControl.useMockChild(createChildWithoutStreams(code));
        const promise = runSwiftHelperProcess({ binaryPath: "/mock-helper" });

        await expect(promise).rejects.toMatchObject({
          name: "SwiftHelperProcessError",
          failureKind: "spawn",
          spawnCode: code,
        });
        await promise.catch((err: SwiftHelperProcessError) => {
          expect(isIntegritySpawnFailure(err)).toBe(false);
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(escaped).not.toHaveBeenCalled();
      } finally {
        process.off("uncaughtException", escaped);
        process.off("unhandledRejection", escaped);
      }
    },
  );

  it.each([-85, -86, -88])(
    "reports macOS error %i, which Node cannot name, as a binary that cannot run",
    async (errno) => {
      spawnControl.useSpawnThrow(
        Object.assign(new Error(`spawn Unknown system error ${errno}`), {
          errno,
          code: `Unknown system error ${errno}`,
        }),
      );
      await expect(runSwiftHelperProcess({ binaryPath: "/mock-helper" })).rejects.toMatchObject({
        failureKind: "spawn",
        spawnCode: "ENOEXEC",
      });
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "reports a real truncated executable as a binary that cannot run",
    async () => {
      const path = await writeNodeFixture("");
      const source = await open(process.execPath);
      try {
        const { buffer } = await source.read(Buffer.alloc(4096), 0, 4096, 0);
        await writeFile(path, buffer);
      } finally {
        await source.close();
      }
      await expect(runSwiftHelperProcess({ binaryPath: path })).rejects.toMatchObject({
        failureKind: "spawn",
        spawnCode: "ENOEXEC",
      });
    },
  );

  it("defaults args to empty when omitted", async () => {
    const child = createMockChild();
    spawnControl.useMockChild(child);

    const promise = runSwiftHelperProcess({
      binaryPath: "/mock-helper",
      timeoutMs: 1_000,
    });
    child.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ exitCode: 0, stdout: "", stderr: "" });

    expect(spawnControl.spawnMock).toHaveBeenCalledWith(
      "/mock-helper",
      [],
      expect.objectContaining({ shell: false }),
    );
  });

  // Keep pathToFileURL referenced so tooling does not flag unused in some envs
  void pathToFileURL;
});

describe("SwiftHelperProcessError", () => {
  it("defaults empty stdout/stderr and omits cause when not provided", () => {
    const err = new SwiftHelperProcessError("exit", "failed", { exitCode: 7 });
    expect(err.stdout).toBe("");
    expect(err.stderr).toBe("");
    expect(err.exitCode).toBe(7);
    expect(err.cause).toBeUndefined();
  });

  it("forwards cause when provided", () => {
    const cause = new Error("root");
    const err = new SwiftHelperProcessError("spawn", "wrapped", { cause });
    expect(err.cause).toBe(cause);
  });
});
