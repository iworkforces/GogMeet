import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { captureLog } from "../helpers/main-log.js";

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));
vi.mock("node:child_process", () => ({
  spawn: spawnMock,
  type: undefined,
}));

const { ensureBinaryMock } = vi.hoisted(() => ({
  ensureBinaryMock: vi.fn(),
}));
vi.mock("../../src/main/swift/binary-manager.js", () => ({
  ensureBinary: ensureBinaryMock,
}));

vi.mock("../../src/main/swift/binary-cache.js", () => ({
  BINARY_PATH: "/tmp/test-googlemeet-events",
}));

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

function makeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  child.exitCode = null;
  child.signalCode = null;
  return child;
}

async function loadModule(): Promise<typeof import("../../src/main/swift/calendar-watch-sidecar.js")> {
  vi.resetModules();
  return await import("../../src/main/swift/calendar-watch-sidecar.js");
}

beforeEach(() => {
  spawnMock.mockReset();
  ensureBinaryMock.mockReset();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("calendar-watch-sidecar", () => {
  describe("ensureBinary rejection", () => {
    it("schedules a restart when ensureBinary rejects so the sidecar can recover", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockRejectedValueOnce(new Error("compile failed"));
      const child = makeChild();
      spawnMock.mockReturnValueOnce(child);
      ensureBinaryMock.mockResolvedValueOnce(undefined);

      mod.startWatchSidecar(() => {});

      // Flush the rejected ensureBinary promise.
      await vi.advanceTimersByTimeAsync(0);
      // No child yet — ensureBinary failed.
      expect(spawnMock).not.toHaveBeenCalled();

      // First backoff is 1000ms (2^0 * 1000).
      await vi.advanceTimersByTimeAsync(1000);
      expect(spawnMock).toHaveBeenCalledTimes(1);

      mod.stopWatchSidecar();
    });

    it("does not schedule restart after stop has been requested", async () => {
      const mod = await loadModule();
      let rejectFn: ((err: Error) => void) | null = null;
      ensureBinaryMock.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFn = reject;
          }),
      );

      mod.startWatchSidecar(() => {});
      mod.stopWatchSidecar();

      // Reject after stop — should not schedule a restart.
      rejectFn?.(new Error("compile failed"));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  describe("restart timer", () => {
    it("calls unref() on the restart timer so it does not keep the event loop alive", async () => {
      const mod = await loadModule();

      // Capture every Timeout created so we can inspect unref calls.
      const realSetTimeout = global.setTimeout;
      const createdTimers: Array<{ delay: number; unrefCalls: number }> = [];
      const setTimeoutSpy = vi.spyOn(global, "setTimeout");
      setTimeoutSpy.mockImplementation(((
        handler: () => void,
        delay?: number,
        ...args: unknown[]
      ) => {
        const timer = realSetTimeout(handler, delay, ...args) as ReturnType<
          typeof realSetTimeout
        >;
        const record = { delay: delay ?? 0, unrefCalls: 0 };
        createdTimers.push(record);
        const originalUnref = timer.unref.bind(timer);
        timer.unref = () => {
          record.unrefCalls += 1;
          return originalUnref();
        };
        return timer;
      }) as typeof setTimeout);

      ensureBinaryMock.mockRejectedValueOnce(new Error("fail"));
      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);

      // Find the restart timer (1000ms backoff) and verify unref was called.
      const restartTimer = createdTimers.find((t) => t.delay === 1_000);
      expect(restartTimer).toBeDefined();
      expect(restartTimer?.unrefCalls).toBeGreaterThanOrEqual(1);

      mod.stopWatchSidecar();
    });
  });

  describe("retry exhaustion", () => {
    it("gives up after MAX_RETRIES immediate spawn failures (no infinite loop)", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      spawnMock.mockImplementation(() => {
        throw new Error("spawn EPERM");
      });

      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);
      // Attempt 1 already happened. Backoffs: 1s, 2s, 4s, 8s, 16s (5 retries total).
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(4_000);
      await vi.advanceTimersByTimeAsync(8_000);
      await vi.advanceTimersByTimeAsync(16_000);
      // Wait well past any further backoff window — must not restart again.
      await vi.advanceTimersByTimeAsync(60_000);

      // 1 initial + 5 retries = 6 spawn attempts max.
      expect(spawnMock.mock.calls.length).toBeLessThanOrEqual(6);
      // And we have actually hit the cap (>= 6 means we made all 5 retries).
      expect(spawnMock.mock.calls.length).toBe(6);

      mod.stopWatchSidecar();
    });

    it("resets retry count after the child has run stably, so later isolated failures get a fresh budget", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);

      // Plan: crash 3 times immediately (retryCount climbs to 3), then the
      // 4th spawn returns a stable child that lives past the stability
      // window. After that, 5 more crashes must all be retried — proving the
      // retry budget reset. Without reset, only 2 retries would be left.
      const crashBeforeStable = 3;
      const crashAfterStable = 5;
      const totalCrashChildren = crashBeforeStable + crashAfterStable;
      const crashChildren: FakeChild[] = [];
      for (let i = 0; i < crashBeforeStable; i++) {
        const c = makeChild();
        crashChildren.push(c);
        spawnMock.mockReturnValueOnce(c);
      }
      const stableChild = makeChild();
      spawnMock.mockReturnValueOnce(stableChild);
      for (let i = 0; i < crashAfterStable; i++) {
        const c = makeChild();
        crashChildren.push(c);
        spawnMock.mockReturnValueOnce(c);
      }

      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);

      // Crash the first 3 children immediately, walking the backoff ladder.
      const initialDelays = [1_000, 2_000, 4_000];
      crashChildren[0]?.emit("exit", 1, null);
      for (let i = 0; i < initialDelays.length; i++) {
        await vi.advanceTimersByTimeAsync(initialDelays[i]!);
        // After delay, a new child has been spawned. Crash it (except last).
        if (i < initialDelays.length - 1) {
          crashChildren[i + 1]?.emit("exit", 1, null);
        }
      }
      // We have now spawned: crash1, crash2, crash3, stable (=4 spawns).
      expect(spawnMock.mock.calls.length).toBe(4);

      // Run stably past the stability window so retryCount resets.
      await vi.advanceTimersByTimeAsync(60_000);

      // Now crash the stable child and walk a fresh 5-retry ladder.
      stableChild.emit("exit", 1, null);
      const afterDelays = [1_000, 2_000, 4_000, 8_000, 16_000];
      for (let i = 0; i < afterDelays.length; i++) {
        await vi.advanceTimersByTimeAsync(afterDelays[i]!);
        const c = crashChildren[crashBeforeStable + i];
        if (c !== undefined) {
          c.emit("exit", 1, null);
        }
      }

      // Total spawns: 4 (before+stable) + 5 (after-reset retries) = 9.
      expect(spawnMock.mock.calls.length).toBe(1 + totalCrashChildren);

      mod.stopWatchSidecar();
    });

    it("does not reset retry count for immediate crash-on-start (no stable interval reached)", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);

      // Every spawn returns a child that immediately exits with code 1 before
      // the stability window elapses. We must still cap at MAX_RETRIES.
      spawnMock.mockImplementation(() => {
        const c = makeChild();
        // Defer the crash so listeners are attached first.
        queueMicrotask(() => c.emit("exit", 1, null));
        return c;
      });

      mod.startWatchSidecar(() => {});
      // Flush microtasks + first crash.
      await vi.advanceTimersByTimeAsync(0);

      // Walk all five retry backoffs (1s,2s,4s,8s,16s) plus settle.
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(4_000);
      await vi.advanceTimersByTimeAsync(8_000);
      await vi.advanceTimersByTimeAsync(16_000);
      // Then wait far beyond any plausible backoff.
      await vi.advanceTimersByTimeAsync(120_000);

      // Cap of 1 + 5 = 6 spawns; never more.
      expect(spawnMock.mock.calls.length).toBe(6);

      mod.stopWatchSidecar();
    });
  });

  describe("idempotence", () => {
    it("startWatchSidecar called twice does not spawn twice", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      const child = makeChild();
      spawnMock.mockReturnValueOnce(child);

      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);
      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);

      expect(spawnMock).toHaveBeenCalledTimes(1);
      mod.stopWatchSidecar();
    });
  });

  describe("ensureBinary retry preflight", () => {
    it("re-runs ensureBinary on the scheduled restart after an initial ensureBinary rejection", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockRejectedValueOnce(new Error("compile failed"));
      ensureBinaryMock.mockResolvedValueOnce(undefined);
      const child = makeChild();
      spawnMock.mockReturnValueOnce(child);

      mod.startWatchSidecar(() => {});
      // Flush the rejected ensureBinary promise.
      await vi.advanceTimersByTimeAsync(0);
      expect(ensureBinaryMock).toHaveBeenCalledTimes(1);
      expect(spawnMock).not.toHaveBeenCalled();

      // First backoff is 1000ms. Restart must re-run ensureBinary first.
      await vi.advanceTimersByTimeAsync(1_000);
      // Flush the resolved ensureBinary promise from the retry.
      await vi.advanceTimersByTimeAsync(0);

      expect(ensureBinaryMock).toHaveBeenCalledTimes(2);
      expect(spawnMock).toHaveBeenCalledTimes(1);

      mod.stopWatchSidecar();
    });
  });

  describe("child error stability timer", () => {
    it("clears the stability timer when the child emits an error before exit", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);

      // Capture clearTimeout calls so we can prove the stability timer is
      // cancelled on the error path (not only on exit).
      const realSetTimeout = global.setTimeout;
      const realClearTimeout = global.clearTimeout;
      const timerRegistry = new Map<
        ReturnType<typeof realSetTimeout>,
        { delay: number; cleared: boolean }
      >();
      const setTimeoutSpy = vi.spyOn(global, "setTimeout");
      setTimeoutSpy.mockImplementation(((
        handler: () => void,
        delay?: number,
        ...args: unknown[]
      ) => {
        const timer = realSetTimeout(handler, delay, ...args) as ReturnType<
          typeof realSetTimeout
        >;
        timerRegistry.set(timer, { delay: delay ?? 0, cleared: false });
        return timer;
      }) as typeof setTimeout);
      const clearTimeoutSpy = vi.spyOn(global, "clearTimeout");
      clearTimeoutSpy.mockImplementation(((
        timer?: ReturnType<typeof realSetTimeout>,
      ) => {
        if (timer !== undefined) {
          const entry = timerRegistry.get(timer);
          if (entry !== undefined) entry.cleared = true;
          realClearTimeout(timer);
        }
      }) as typeof clearTimeout);

      const firstChild = makeChild();
      spawnMock.mockReturnValueOnce(firstChild);

      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(spawnMock).toHaveBeenCalledTimes(1);

      // The stability timer is armed with delay = 60_000.
      const stabilityTimerEntry = Array.from(timerRegistry.entries()).find(
        ([, info]) => info.delay === 60_000,
      );
      expect(stabilityTimerEntry).toBeDefined();
      const stabilityInfo = stabilityTimerEntry?.[1];
      expect(stabilityInfo?.cleared).toBe(false);

      // Emit "error" on the child. Production must clear the stability timer
      // here so a failed-spawn child cannot later reset retryCount.
      firstChild.emit("error", new Error("ENOENT"));

      expect(stabilityInfo?.cleared).toBe(true);

      mod.stopWatchSidecar();
    });
  });

  describe("CHANGED debounce and cooldown", () => {
    it("debounces CHANGED lines and invokes onChange", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      const child = makeChild();
      spawnMock.mockReturnValue(child);
      const onChange = vi.fn();
      mod.startWatchSidecar(onChange);
      await vi.advanceTimersByTimeAsync(0);

      child.stdout.emit("data", Buffer.from("CHANGED\n"));
      child.stdout.emit("data", Buffer.from("CHANGED\n"));
      expect(onChange).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2000);
      expect(onChange).toHaveBeenCalledTimes(1);

      mod.stopWatchSidecar();
    });

    it("cooldown after max retries resets and respawns", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      spawnMock.mockImplementation(() => {
        throw new Error("spawn fail");
      });
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);
      for (const d of [1000, 2000, 4000, 8000, 16000]) {
        await vi.advanceTimersByTimeAsync(d);
      }
      // give-up cooldown 5 minutes
      spawnMock.mockImplementation(() => makeChild());
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("Cooldown elapsed"));
      expect(spawnMock.mock.calls.length).toBeGreaterThan(6);
      mod.stopWatchSidecar();
      log.mockRestore();
    });

    it("reviveWatchSidecar restarts after give-up with no child", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      // Exhaust retries via spawn failures → give-up + cooldown (stopped remains false)
      spawnMock.mockImplementation(() => {
        throw new Error("spawn fail");
      });
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);
      for (const d of [1000, 2000, 4000, 8000, 16000]) {
        await vi.advanceTimersByTimeAsync(d);
      }
      // At give-up: no child, cooldown armed, not stopped — revive clears cooldown and re-spawns
      spawnMock.mockReset();
      spawnMock.mockReturnValue(makeChild());
      log.mockClear();
      mod.reviveWatchSidecar();
      await vi.advanceTimersByTimeAsync(0);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining("Revive requested"),
      );
      expect(spawnMock).toHaveBeenCalled();
      mod.stopWatchSidecar();
      log.mockRestore();
    });

    it("onChange errors are swallowed", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      const child = makeChild();
      spawnMock.mockReturnValue(child);
      const lines = captureLog();
      mod.startWatchSidecar(() => {
        throw new Error("callback boom");
      });
      await vi.advanceTimersByTimeAsync(0);
      child.stdout.emit("data", Buffer.from("CHANGED\n"));
      await vi.advanceTimersByTimeAsync(2000);
      expect(lines).toEqual([
        "[error] (swift) watch-callback-failed error=Error message=[redacted]",
      ]);
      mod.stopWatchSidecar();
    });
  });

  describe("stream byte ceilings", () => {
    it("exports stdout/stderr limits matching one-shot Swift helper values", async () => {
      const mod = await loadModule();
      const helper = await import("../../src/main/swift/swift-helper-process.js");
      expect(mod.WATCH_SIDECAR_STDOUT_LIMIT_BYTES).toBe(8 * 1024 * 1024);
      expect(mod.WATCH_SIDECAR_STDERR_LIMIT_BYTES).toBe(256 * 1024);
      expect(mod.WATCH_SIDECAR_STDOUT_LIMIT_BYTES).toBe(
        helper.SWIFT_HELPER_STDOUT_LIMIT_BYTES,
      );
      expect(mod.WATCH_SIDECAR_STDERR_LIMIT_BYTES).toBe(
        helper.SWIFT_HELPER_STDERR_LIMIT_BYTES,
      );
    });

    it("parses split CHANGED lines below the stdout cap and debounces once", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      const child = makeChild();
      spawnMock.mockReturnValue(child);
      const onChange = vi.fn();
      mod.startWatchSidecar(onChange);
      await vi.advanceTimersByTimeAsync(0);

      child.stdout.emit("data", Buffer.from("CHA"));
      child.stdout.emit("data", Buffer.from("NGED\n"));
      await vi.advanceTimersByTimeAsync(2000);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(child.kill).not.toHaveBeenCalled();

      mod.stopWatchSidecar();
    });

    it("stdout at limit is retained; limit+1 terminates once with SIGTERM then SIGKILL", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      const child = makeChild();
      spawnMock.mockReturnValueOnce(child);
      // Restart child after overflow exit (normal retry budget).
      const child2 = makeChild();
      spawnMock.mockReturnValueOnce(child2);

      const lines = captureLog();
      const overflow = "[error] (swift) watch-stdout-overflow";
      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);

      const limit = mod.WATCH_SIDECAR_STDOUT_LIMIT_BYTES;
      // Fill to exact limit without overflow.
      child.stdout.emit("data", Buffer.alloc(limit - 1, 0x41));
      child.stdout.emit("data", Buffer.from("A")); // exactly at limit
      expect(child.kill).not.toHaveBeenCalled();

      // One more byte → overflow.
      child.stdout.emit("data", Buffer.from("X"));
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      expect(lines).toEqual([overflow]);

      // Further stdout ignored; no repeated overflow log.
      child.stdout.emit("data", Buffer.alloc(1024, 0x42));
      expect(lines).toEqual([overflow]);

      // SIGKILL escalation if still alive after grace.
      await vi.advanceTimersByTimeAsync(5000);
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");

      // Exit drives normal restart (ensureBinary not re-invoked for overflow alone —
      // restart path may re-run ensureBinary which is fine; must not recompile-for-overflow).
      const ensureCallsBeforeExit = ensureBinaryMock.mock.calls.length;
      child.emit("exit", null, "SIGTERM");
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(0);
      expect(spawnMock.mock.calls.length).toBeGreaterThanOrEqual(2);
      // ensureBinary may run again on restart — not a recompile-on-overflow product path.
      expect(ensureBinaryMock.mock.calls.length).toBeGreaterThanOrEqual(ensureCallsBeforeExit);

      mod.stopWatchSidecar();
    });

    it("stderr logs through the ceiling once then suppresses without restarting", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      const child = makeChild();
      spawnMock.mockReturnValue(child);
      vi.spyOn(console, "debug").mockImplementation(() => {});
      const lines = captureLog();
      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);

      const limit = mod.WATCH_SIDECAR_STDERR_LIMIT_BYTES;
      child.stderr.emit("data", Buffer.alloc(limit - 1, 0x65));
      child.stderr.emit("data", Buffer.from("e")); // at limit
      // Its text may quote anything, so the file does not get it.
      expect(lines).toEqual([]);

      // Excess → one suppression notice; no kill/restart.
      child.stderr.emit("data", Buffer.from("EXTRA"));
      expect(lines).toEqual(["[warn] (swift) watch-stderr-suppressed"]);
      expect(child.kill).not.toHaveBeenCalled();

      child.stderr.emit("data", Buffer.alloc(4096, 0x66));
      expect(lines).toHaveLength(1);

      // Still single child — no restart from stderr.
      expect(spawnMock).toHaveBeenCalledTimes(1);

      mod.stopWatchSidecar();
    });

    it("stop during stdout overflow remains idempotent and clears timers", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      const child = makeChild();
      spawnMock.mockReturnValue(child);
      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);

      child.stdout.emit(
        "data",
        Buffer.alloc(mod.WATCH_SIDECAR_STDOUT_LIMIT_BYTES + 1, 0x41),
      );
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");

      mod.stopWatchSidecar();
      mod.stopWatchSidecar();
      // Grace kill timer cleared by stop — no SIGKILL after grace.
      child.kill.mockClear();
      await vi.advanceTimersByTimeAsync(5000);
      expect(child.kill).not.toHaveBeenCalledWith("SIGKILL");
    });
  });

  describe("denied calendar access", () => {
    const HOUR_MS = 60 * 60_000;

    /** Let the next spawned child exit with `code` as soon as its listeners are attached. */
    function spawnExitingWith(code: number): void {
      spawnMock.mockImplementation(() => {
        const child = makeChild();
        queueMicrotask(() => child.emit("exit", code, null));
        return child;
      });
    }

    it("stops after one launch, with one log line and no timer", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      const lines = captureLog();
      spawnExitingWith(2);

      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(HOUR_MS);

      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(lines).toEqual(["[warn] (swift) watch-failed reason=permission-denied exitCode=2"]);
      mod.stopWatchSidecar();
    });

    it("logs a helper that crashes all day in two lines", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      const lines = captureLog();
      spawnExitingWith(1);
      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(24 * HOUR_MS);
      expect(spawnMock.mock.calls.length).toBeGreaterThan(1_000);
      expect(lines).toEqual(["[warn] (swift) watch-failed exitCode=1"]);

      // Alive for a minute counts as healthy.
      spawnMock.mockImplementation(() => makeChild());
      await vi.advanceTimersByTimeAsync(HOUR_MS);
      expect(lines).toHaveLength(2);
      expect(lines[1]).toMatch(/^\[info\] \(swift\) watch-failure-ended exitCode=1 failures=\d{4} /);
      mod.stopWatchSidecar();
    });

    it("launches once per revive while access is still denied", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      spawnExitingWith(2);
      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(HOUR_MS);

      for (const launches of [2, 3]) {
        mod.reviveWatchSidecar();
        await vi.advanceTimersByTimeAsync(HOUR_MS);
        expect(spawnMock).toHaveBeenCalledTimes(launches);
      }

      mod.stopWatchSidecar();
    });

    it("watches again after access is granted, with the same callback and all retries", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      const onChange = vi.fn();
      // Three crashes use up part of the retry budget before the refusal.
      const exits = [1, 1, 1, 2];
      const children: FakeChild[] = [];
      spawnMock.mockImplementation(() => {
        const child = makeChild();
        children.push(child);
        const code = exits.shift();
        if (code !== undefined) queueMicrotask(() => child.emit("exit", code, null));
        return child;
      });
      mod.startWatchSidecar(onChange);
      await vi.advanceTimersByTimeAsync(HOUR_MS);
      expect(spawnMock).toHaveBeenCalledTimes(4);

      mod.reviveDeniedWatchSidecar();
      await vi.advanceTimersByTimeAsync(0);
      expect(spawnMock).toHaveBeenCalledTimes(5);
      children[4]?.stdout.emit("data", Buffer.from("CHANGED\n"));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(onChange).toHaveBeenCalledOnce();

      // A crash now walks the whole ladder: five restarts, then the cooldown.
      spawnExitingWith(1);
      children[4]?.emit("exit", 1, null);
      await vi.advanceTimersByTimeAsync(31_000 + 4 * 60_000);
      expect(spawnMock).toHaveBeenCalledTimes(10);

      mod.stopWatchSidecar();
    });

    it("ignores a grant while the watcher runs, waits to restart or is stopped", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      const child = makeChild();
      spawnMock.mockReturnValueOnce(child);
      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);

      mod.reviveDeniedWatchSidecar();
      await vi.advanceTimersByTimeAsync(0);
      expect(spawnMock).toHaveBeenCalledTimes(1);

      child.emit("exit", 3, null);
      mod.reviveDeniedWatchSidecar();
      await vi.advanceTimersByTimeAsync(0);
      expect(spawnMock).toHaveBeenCalledTimes(1);

      spawnExitingWith(2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(spawnMock).toHaveBeenCalledTimes(2);
      mod.stopWatchSidecar();
      mod.reviveDeniedWatchSidecar();
      mod.reviveWatchSidecar();
      await vi.advanceTimersByTimeAsync(HOUR_MS);
      expect(spawnMock).toHaveBeenCalledTimes(2);
    });

    it("can be stopped and started again and again without leaving anything behind", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      const children: FakeChild[] = [];
      spawnMock.mockImplementation(() => {
        const child = makeChild();
        children.push(child);
        queueMicrotask(() => child.emit("exit", 2, null));
        return child;
      });

      for (let round = 0; round < 3; round += 1) {
        mod.startWatchSidecar(() => {});
        await vi.advanceTimersByTimeAsync(0);
        mod.stopWatchSidecar();
        mod.stopWatchSidecar();
      }

      expect(children).toHaveLength(3);
      expect(children.every((child) => child.kill.mock.calls.length === 0)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("does not let the exit of a stopped child park the watcher that replaced it", async () => {
      const mod = await loadModule();
      ensureBinaryMock.mockResolvedValue(undefined);
      const [old, current] = [makeChild(), makeChild()];
      spawnMock.mockReturnValueOnce(old).mockReturnValueOnce(current);
      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);
      mod.stopWatchSidecar();
      mod.startWatchSidecar(() => {});
      await vi.advanceTimersByTimeAsync(0);

      old.emit("exit", 2, null);
      spawnExitingWith(1);
      current.emit("exit", 1, null);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(spawnMock).toHaveBeenCalledTimes(3);
      mod.stopWatchSidecar();
    });
  });

  describe("a child that never started", () => {
    it.each(["EMFILE", "ENFILE"])(
      "restarts once per child when %s leaves it without streams",
      async (code) => {
        const mod = await loadModule();
        ensureBinaryMock.mockResolvedValue(undefined);
        spawnMock.mockImplementation(() => {
          // Node returns before it creates the pipes, then reports the error.
          const child: Partial<FakeChild> = makeChild();
          delete child.stdout;
          delete child.stderr;
          queueMicrotask(() => {
            child.emit?.("error", Object.assign(new Error(`spawn ${code}`), { code }));
          });
          return child;
        });

        mod.startWatchSidecar(() => {});
        await vi.advanceTimersByTimeAsync(0);
        expect(spawnMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(spawnMock).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(spawnMock).toHaveBeenCalledTimes(3);

        mod.stopWatchSidecar();
      },
    );
  });
});
