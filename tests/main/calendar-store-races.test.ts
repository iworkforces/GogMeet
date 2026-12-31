import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { asTestIsoUtc, createMockEvent } from "../helpers/test-utils.js";
import { captureLog } from "../helpers/main-log.js";
import { fsError, type FsHook } from "./fs-hook.js";

const { appState, gate, fsHook } = vi.hoisted(() => ({
  fsHook: { at: undefined } as FsHook,
  appState: { userData: "" },
  gate: {
    entered: undefined as (() => void) | undefined,
    release: undefined as Promise<void> | undefined,
    dirEntered: undefined as (() => void) | undefined,
    dirRelease: undefined as Promise<void> | undefined,
    failNext: false,
  },
}));

/** Encrypts with the current key; old keys still open their files, as after a key rotation. */
const cipher = vi.hoisted(() => ({
  key: 1,
  encrypted: [] as string[],
  /** Held while a value is being encrypted, as when the keychain is waiting for the user. */
  at: undefined as (() => void | Promise<void>) | undefined,
}));

vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: () => appState.userData },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value: string) => {
      cipher.encrypted.push(value);
      const { key } = cipher;
      await cipher.at?.();
      return Buffer.from(`enc${key}:${value}`);
    },
    decryptStringAsync: async (value: Buffer) => ({
      shouldReEncrypt: !value.toString().startsWith(`enc${cipher.key}:`),
      result: value.toString().slice(5),
    }),
  },
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const { hookFs } = await import("./fs-hook.js");
  return hookFs(await importOriginal<typeof import("node:fs/promises")>(), fsHook);
});

vi.mock("../../src/main/utils/secure-fs.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/main/utils/secure-fs.js")>();
  return {
    ...original,
    ensureSecureDir: async (path: string): Promise<void> => {
      if (gate.dirRelease) {
        gate.dirEntered?.();
        await gate.dirRelease;
      }
      await original.ensureSecureDir(path);
    },
    writeSecureFile: async (...args: Parameters<typeof original.writeSecureFile>) => {
      if (gate.release) {
        gate.entered?.();
        await gate.release;
      }
      if (gate.failNext) {
        gate.failNext = false;
        throw new Error("injected write failure");
      }
      return original.writeSecureFile(...args);
    },
  };
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function pauseNextWrite(): Promise<() => void> {
  const entered = deferred();
  const release = deferred();
  gate.entered = entered.resolve;
  gate.release = release.promise;
  return async () => {
    await entered.promise;
    release.resolve();
    gate.release = undefined;
  };
}

function pauseNextDirectory(): { entered: Promise<void>; release: () => void } {
  const entered = deferred();
  const release = deferred();
  gate.dirEntered = entered.resolve;
  gate.dirRelease = release.promise;
  return {
    entered: entered.promise,
    release: () => {
      gate.dirRelease = undefined;
      release.resolve();
    },
  };
}

describe("serialized calendar stores", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "gogmeet-store-race-"));
    appState.userData = dir;
    gate.failNext = false;
    fsHook.at = undefined;
    vi.resetModules();
  });

  afterEach(async () => {
    gate.release = undefined;
    gate.entered = undefined;
    gate.dirRelease = undefined;
    gate.dirEntered = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it.each(["before", "after"])("keeps a sign-in saved %s the cleanup of a rejected one is queued", async (order) => {
    vi.stubEnv("GOOGLE_OAUTH_CLIENT_ID", "test-client-id.apps.googleusercontent.com");
    try {
      const store = await import("../../src/main/calendar/auth/google-token-store.js");
      await store.saveGoogleTokens({ accessToken: "A", refreshToken: "A-refresh", expiryMs: 1 });
      const rejected = await store.loadGoogleTokens();
      if (!rejected) throw new Error("Expected the first sign-in");
      const reading = deferred();
      const release = deferred();
      fsHook.at = async (step) => {
        if (step !== "read") return;
        reading.resolve();
        await release.promise;
      };
      const signIn = () =>
        store.saveGoogleTokens({ accessToken: "B", refreshToken: "B-refresh", expiryMs: 2 });

      // Whichever is queued second waits until the comparison and the deletion are both done.
      const saved = order === "before" ? signIn() : undefined;
      const cleared = store.clearGoogleTokensIfCurrent(rejected);
      await reading.promise;
      const savedLater = saved ?? signIn();
      release.resolve();

      expect(await cleared).toBe(order === "after");
      await savedLater;
      fsHook.at = undefined;
      expect(await store.loadGoogleTokens()).toMatchObject({ accessToken: "B" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("drains a started token write before clear and does not resurrect it", async () => {
    const { saveGoogleSyncTokens, clearAllGoogleSyncTokens, loadGoogleSyncTokens } =
      await import("../../src/main/calendar/auth/google-sync-tokens.js");
    const waitForWrite = await pauseNextWrite();
    const save = saveGoogleSyncTokens({ primary: "old" });
    const clear = clearAllGoogleSyncTokens();
    await waitForWrite();
    await Promise.all([save, clear]);
    expect(await loadGoogleSyncTokens()).toEqual({});
  });

  it("preserves sibling tokens across simultaneous per-calendar updates", async () => {
    const { updateGoogleSyncToken, loadGoogleSyncTokens } =
      await import("../../src/main/calendar/auth/google-sync-tokens.js");
    const waitForWrite = await pauseNextWrite();
    const first = updateGoogleSyncToken("primary", "one");
    const second = updateGoogleSyncToken("work", "two");
    await waitForWrite();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(await loadGoogleSyncTokens()).toEqual({ primary: "one", work: "two" });
  });

  it("skips queued stale token updates and recovers after a rejected save", async () => {
    const { updateGoogleSyncToken, saveGoogleSyncTokens, loadGoogleSyncTokens } =
      await import("../../src/main/calendar/auth/google-sync-tokens.js");
    const waitForWrite = await pauseNextWrite();
    const first = updateGoogleSyncToken("primary", "one");
    let current = true;
    const stale = updateGoogleSyncToken("work", "obsolete", () => current);
    current = false;
    await waitForWrite();
    expect(await Promise.all([first, stale])).toEqual([true, false]);
    expect(await loadGoogleSyncTokens()).toEqual({ primary: "one" });
    gate.failNext = true;
    await expect(saveGoogleSyncTokens({ primary: "two" })).rejects.toThrow(
      "injected write failure",
    );
    expect(await updateGoogleSyncToken("work", "three")).toBe(true);
    expect(await loadGoogleSyncTokens()).toEqual({ primary: "one", work: "three" });
  });

  it("skips a token write when its guard expires during directory I/O", async () => {
    const { updateGoogleSyncToken, googleSyncTokenFilePath } =
      await import("../../src/main/calendar/auth/google-sync-tokens.js");
    await updateGoogleSyncToken("primary", "original");
    const before = await readFile(googleSyncTokenFilePath());
    const directory = pauseNextDirectory();
    let current = true;
    const update = updateGoogleSyncToken("primary", "stale", () => current);

    await directory.entered;
    current = false;
    directory.release();
    expect(await update).toBe(false);
    expect(await readFile(googleSyncTokenFilePath())).toEqual(before);
  });

  it("reports token clear failure and permits a later operation", async () => {
    const { clearAllGoogleSyncTokens, googleSyncTokenFilePath, updateGoogleSyncToken } =
      await import("../../src/main/calendar/auth/google-sync-tokens.js");
    await mkdir(googleSyncTokenFilePath(), { recursive: true });
    await expect(clearAllGoogleSyncTokens()).rejects.toThrow();
    await rm(googleSyncTokenFilePath(), { recursive: true });
    await expect(updateGoogleSyncToken("primary", "fresh")).resolves.toBe(true);
  });

  it("drains cache writes before clear and keeps load ordered", async () => {
    const { saveOfflineCache, clearOfflineCache, loadOfflineCache } =
      await import("../../src/main/calendar/offline-cache.js");
    const waitForWrite = await pauseNextWrite();
    const save = saveOfflineCache([createMockEvent()]);
    const clear = clearOfflineCache();
    const load = loadOfflineCache();
    await waitForWrite();
    await Promise.all([save, clear]);
    expect(await load).toBeNull();
    expect(await loadOfflineCache()).toBeNull();
  });

  it("skips a queued stale cache save after clear", async () => {
    const { saveOfflineCache, clearOfflineCache, loadOfflineCache } =
      await import("../../src/main/calendar/offline-cache.js");
    const waitForWrite = await pauseNextWrite();
    const first = saveOfflineCache([createMockEvent()]);
    const clear = clearOfflineCache();
    let current = true;
    const stale = saveOfflineCache([createMockEvent()], Date.now(), () => current);
    current = false;
    await waitForWrite();
    await Promise.all([first, clear, stale]);
    expect(await loadOfflineCache()).toBeNull();
  });

  it("skips a cache write when its guard expires during directory I/O", async () => {
    const { saveOfflineCache, offlineCacheFilePath } =
      await import("../../src/main/calendar/offline-cache.js");
    await saveOfflineCache([createMockEvent()]);
    const before = await readFile(offlineCacheFilePath());
    const directory = pauseNextDirectory();
    let current = true;
    const save = saveOfflineCache([createMockEvent({ title: "stale" })], Date.now(), () => current);

    await directory.entered;
    current = false;
    directory.release();
    await save;
    expect(await readFile(offlineCacheFilePath())).toEqual(before);
  });

  it("keeps cache save best-effort and reports clear failure without poisoning the lane", async () => {
    const { saveOfflineCache, clearOfflineCache, loadOfflineCache, offlineCacheFilePath } =
      await import("../../src/main/calendar/offline-cache.js");
    const lines = captureLog();
    gate.failNext = true;
    await expect(saveOfflineCache([createMockEvent()])).resolves.toBeUndefined();
    expect(lines).toEqual([
      "[warn] (calendar) file-write-failed part=offline-cache error=Error message=[redacted]",
    ]);
    await mkdir(offlineCacheFilePath(), { recursive: true });
    await expect(clearOfflineCache()).rejects.toThrow();
    expect(lines[1]).toContain("file-removal-failed part=offline-cache");
    await rm(offlineCacheFilePath(), { recursive: true });
    await saveOfflineCache([createMockEvent()]);
    expect(await loadOfflineCache()).not.toBeNull();
    expect(lines[2]).toContain("file-write-failure-ended part=offline-cache");
  });

  describe("a disconnect between the flush and the rename", () => {
    const live = { accessToken: "original", refreshToken: "refresh", expiryMs: 1 };
    const stores = {
      tokens: async () => {
        const store = await import("../../src/main/calendar/auth/google-token-store.js");
        await store.saveGoogleTokens(live);
        const original = await store.loadGoogleTokens();
        if (!original) throw new Error("Expected original tokens");
        return {
          file: store.googleTokenFilePath(),
          write: (isCurrent: () => boolean) =>
            store.saveGoogleTokensIfCurrent(original, { ...original, expiryMs: 2 }, isCurrent),
          dropped: false,
          clear: store.clearGoogleTokens,
        };
      },
      "sync tokens": async () => {
        const store = await import("../../src/main/calendar/auth/google-sync-tokens.js");
        await store.updateGoogleSyncToken("primary", "original");
        return {
          file: store.googleSyncTokenFilePath(),
          write: (isCurrent: () => boolean) =>
            store.updateGoogleSyncToken("primary", "stale", isCurrent),
          dropped: false,
          clear: store.clearAllGoogleSyncTokens,
        };
      },
      "offline cache": async () => {
        const store = await import("../../src/main/calendar/offline-cache.js");
        await store.saveOfflineCache([createMockEvent()]);
        return {
          file: store.offlineCacheFilePath(),
          write: (isCurrent: () => boolean) =>
            store.saveOfflineCache([createMockEvent({ title: "stale" })], Date.now(), isCurrent),
          dropped: undefined,
          clear: store.clearOfflineCache,
        };
      },
    };

    beforeEach(() => {
      vi.stubEnv("GOOGLE_OAUTH_CLIENT_ID", "test-client-id.apps.googleusercontent.com");
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each(["tokens", "sync tokens", "offline cache"] as const)(
      "drops the %s write, keeps the file and lets the clear finish the job",
      async (name) => {
        const store = await stores[name]();
        const before = await readFile(store.file);
        const flushed = deferred();
        const release = deferred();
        const steps: string[] = [];
        fsHook.at = async (step) => {
          steps.push(step);
          if (step !== "flush") return;
          flushed.resolve();
          await release.promise;
        };

        let connected = true;
        const write = store.write(() => connected);
        await flushed.promise;
        connected = false;
        release.resolve();

        expect(await write).toBe(store.dropped);
        fsHook.at = undefined;
        expect(steps).not.toContain("rename");
        expect(await readFile(store.file)).toEqual(before);
        expect(await readdir(dirname(store.file))).toEqual([basename(store.file)]);

        await writeFile(`${store.file}.tmp`, "left by a crash");
        await store.clear();
        expect(await readdir(dirname(store.file))).toEqual([]);
      },
    );
  });

  describe("while a value is being encrypted", () => {
    const events = (title: string) => [
      createMockEvent({ title, endDate: asTestIsoUtc(new Date(Date.now() + 60_000).toISOString()) }),
    ];
    const always = () => true;
    /** `save` answers false (tokens) or undefined (cache) when it was dropped. */
    const stores = {
      tokens: async () => {
        const store = await import("../../src/main/calendar/auth/google-token-store.js");
        return {
          file: store.googleTokenFilePath(),
          save: (value: string, isCurrent: () => boolean = always) =>
            store.saveGoogleTokens(
              { accessToken: value, refreshToken: "refresh", expiryMs: 1 },
              isCurrent,
            ),
          read: async () => (await store.loadGoogleTokens())?.accessToken,
          clear: store.clearGoogleTokens,
        };
      },
      "sync tokens": async () => {
        const store = await import("../../src/main/calendar/auth/google-sync-tokens.js");
        return {
          file: store.googleSyncTokenFilePath(),
          save: (value: string, isCurrent: () => boolean = always) =>
            store.updateGoogleSyncToken("primary", value, isCurrent),
          read: async () => (await store.loadGoogleSyncTokens())["primary"],
          clear: store.clearAllGoogleSyncTokens,
        };
      },
      "offline cache": async () => {
        const store = await import("../../src/main/calendar/offline-cache.js");
        return {
          file: store.offlineCacheFilePath(),
          save: (value: string, isCurrent: () => boolean = always) =>
            store.saveOfflineCache(events(value), Date.now(), isCurrent),
          read: async () => (await store.loadOfflineCache())?.events[0]?.title,
          clear: store.clearOfflineCache,
        };
      },
    };
    const names = ["tokens", "sync tokens", "offline cache"] as const;

    /** Holds the next encryption open and records every step the files go through. */
    function holdEncryption() {
      const entered = deferred();
      const release = deferred();
      const steps: string[] = [];
      cipher.at = async () => {
        cipher.at = undefined;
        entered.resolve();
        await release.promise;
      };
      fsHook.at = (step) => void steps.push(step);
      return { entered: entered.promise, release: release.resolve, steps };
    }

    beforeEach(() => {
      vi.stubEnv("GOOGLE_OAUTH_CLIENT_ID", "test-client-id.apps.googleusercontent.com");
      cipher.key = 1;
      cipher.encrypted = [];
    });

    afterEach(() => {
      cipher.at = undefined;
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it.each(names)("a disconnect stops the %s before anything is written", async (name) => {
      const store = await stores[name]();
      await store.save("original");
      const held = holdEncryption();
      let connected = true;
      const write = store.save("stale", () => connected);
      await held.entered;

      connected = false;
      const cleared = store.clear();
      held.release();
      await Promise.all([write, cleared]);

      expect(held.steps).not.toContain("write");
      expect(await readdir(dirname(store.file))).toEqual([]);
      expect(await store.read()).toBeUndefined();
    });

    it.each(names)("a newer save of the %s replaces the one it overtakes", async (name) => {
      const store = await stores[name]();
      await store.save("original");
      const held = holdEncryption();
      let current = true;
      const stale = store.save("stale", () => current);
      await held.entered;

      current = false;
      const newer = store.save("newer");
      held.release();
      await Promise.all([stale, newer]);

      expect(held.steps.filter((step) => step === "write")).toHaveLength(1);
      expect(await store.read()).toBe("newer");
    });

    it.each(names)("the %s move to a new key with one write of the same content", async (name) => {
      const store = await stores[name]();
      await store.save("original");
      const [content] = cipher.encrypted;
      cipher.key = 2;
      cipher.encrypted = [];

      expect(await store.read()).toBe("original");
      expect(await store.read()).toBe("original");

      expect(cipher.encrypted).toEqual([content]);
      expect((await readFile(store.file)).toString()).toBe(`enc2:${content}`);
    });

    it.each(names)("the %s stay readable when moving to a new key fails", async (name) => {
      const store = await stores[name]();
      await store.save("original");
      const before = await readFile(store.file);
      const lines = captureLog();
      cipher.key = 2;
      fsHook.at = (step) => {
        if (step === "write") throw fsError("ENOSPC");
      };

      expect(await store.read()).toBe("original");
      expect(await readFile(store.file)).toEqual(before);
      expect(await readdir(dirname(store.file))).toEqual([basename(store.file)]);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("(calendar) file-re-encryption-failed part=");
      expect(lines[0]).toContain("code=ENOSPC");
      expect(lines[0]).not.toContain(dir);

      fsHook.at = undefined;
      expect(await store.read()).toBe("original");
      expect((await readFile(store.file)).toString()).toMatch(/^enc2:/);
    });

    it.each(names)("moving the %s to a new key gives way to a disconnect or a save", async (name) => {
      const store = await stores[name]();
      for (const next of ["clear", "save"] as const) {
        await store.save("original");
        cipher.key += 1;
        const held = holdEncryption();
        const read = store.read();
        await held.entered;
        const changed = next === "clear" ? store.clear() : store.save("newer");
        held.release();

        expect(await read).toBe("original");
        await changed;
        expect(await store.read()).toBe(next === "clear" ? undefined : "newer");
      }
    });
  });
});