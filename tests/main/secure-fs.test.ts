import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { captureLog } from "../helpers/main-log.js";
import { createMockEvent } from "../helpers/test-utils.js";
import { fsError, type FsHook, type FsStep } from "./fs-hook.js";

const { appState, platform, delays, fsHook } = vi.hoisted(() => ({
  appState: { userData: "", isPackaged: true, encryption: true },
  platform: { win32: false },
  delays: [] as number[],
  fsHook: { at: undefined } as FsHook,
}));

vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return appState.isPackaged;
    },
    getPath: () => appState.userData,
  },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => appState.encryption,
    encryptStringAsync: async (value: string) =>
      Buffer.from(`enc:${Buffer.from(value).toString("base64")}`),
    decryptStringAsync: async (value: Buffer) => ({
      shouldReEncrypt: false,
      result: Buffer.from(value.toString().slice(4), "base64").toString("utf-8"),
    }),
  },
}));

vi.mock("../../src/main/platform/os.js", () => ({
  isWin32: () => platform.win32,
  isDarwin: () => !platform.win32,
}));

vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number) => {
    delays.push(ms);
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const { hookFs } = await import("./fs-hook.js");
  return hookFs(await importOriginal<typeof import("node:fs/promises")>(), fsHook);
});

import {
  RENAME_RETRY_LIMIT,
  removeSecureFile,
  writeSecureFile,
} from "../../src/main/utils/secure-fs.js";

function failAt(failing: FsStep, code: string): void {
  fsHook.at = (step) => {
    if (step === failing) throw fsError(code);
  };
}

const posixOnly = it.skipIf(process.platform === "win32");

describe("secure-fs", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "gogmeet-secure-fs-"));
    path = join(dir, "state.enc");
    Object.assign(appState, { userData: dir, isPackaged: true, encryption: true });
    platform.win32 = false;
    delays.length = 0;
    fsHook.at = undefined;
  });

  afterEach(async () => {
    fsHook.at = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("replaces the file in one step through a sibling temporary file", async () => {
    await writeFile(path, "old");
    const steps: string[] = [];
    fsHook.at = async (step, target) => {
      steps.push(`${step} ${basename(target)}`);
      if (step === "rename") expect(await readFile(path, "utf-8")).toBe("old");
    };

    expect(await writeSecureFile(path, "new")).toBe(true);

    fsHook.at = undefined;
    expect(steps.filter((step) => !step.startsWith("read"))).toEqual([
      "write state.enc.tmp",
      "flush state.enc.tmp",
      "rename state.enc.tmp",
    ]);
    expect(await readFile(path, "utf-8")).toBe("new");
    expect(await readdir(dir)).toEqual(["state.enc"]);
  });

  posixOnly("keeps the temporary file owner-only even over a readable leftover", async () => {
    await writeFile(`${path}.tmp`, "crashed", { mode: 0o644 });
    const modes: number[] = [];
    fsHook.at = async (step, target) => {
      if (step === "flush") modes.push((await stat(target)).mode & 0o777);
    };

    await writeSecureFile(path, "first");
    await chmod(path, 0o644);
    await writeSecureFile(path, "second");

    expect(modes).toEqual([0o600, 0o600]);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  posixOnly("leaves the permissions of a file that is not a secret alone", async () => {
    const modes: number[] = [];
    fsHook.at = async (step, target) => {
      if (step === "flush") modes.push((await stat(target)).mode & 0o777);
    };

    await writeSecureFile(path, "first", { ownerOnly: false });
    expect((await stat(path)).mode & 0o777).toBe(0o644);
    await chmod(path, 0o640);
    await writeSecureFile(path, "second", { ownerOnly: false });

    expect((await stat(path)).mode & 0o777).toBe(0o640);
    expect(modes).toEqual([0o600, 0o600]);
  });

  it.each(["EPERM", "EACCES", "EBUSY"])(
    "waits for a Windows process that holds the file (%s)",
    async (code) => {
      platform.win32 = true;
      await writeFile(path, "old");
      let failures = RENAME_RETRY_LIMIT;
      fsHook.at = (step) => {
        if (step === "rename" && failures-- > 0) throw fsError(code);
      };

      expect(await writeSecureFile(path, "new")).toBe(true);

      expect(delays).toHaveLength(RENAME_RETRY_LIMIT);
      expect(await readFile(path, "utf-8")).toBe("new");
    },
  );

  it.each([
    { label: "after the last retry", win32: true, code: "EBUSY", waits: RENAME_RETRY_LIMIT },
    { label: "at once for another error", win32: true, code: "ENOSPC", waits: 0 },
    { label: "at once outside Windows", win32: false, code: "EACCES", waits: 0 },
  ])("reports a failed rename $label", async ({ win32, code, waits }) => {
    platform.win32 = win32;
    await writeFile(path, "old");
    failAt("rename", code);

    await expect(writeSecureFile(path, "new")).rejects.toMatchObject({ code });

    expect(delays).toHaveLength(waits);
    expect(await readFile(path, "utf-8")).toBe("old");
    expect(await readdir(dir)).toEqual(["state.enc"]);
  });

  it("drops a write that is superseded between two rename attempts", async () => {
    platform.win32 = true;
    await writeFile(path, "old");
    let current = true;
    fsHook.at = (step) => {
      if (step !== "rename") return;
      current = false;
      throw fsError("EBUSY");
    };

    expect(await writeSecureFile(path, "new", { isCurrent: () => current })).toBe(false);

    expect(delays).toHaveLength(1);
    expect(await readFile(path, "utf-8")).toBe("old");
    expect(await readdir(dir)).toEqual(["state.enc"]);
  });

  it("removes the file and a stale temporary file, whichever of them exist", async () => {
    await writeFile(path, "content");
    await writeFile(`${path}.tmp`, "stale");
    await removeSecureFile(path);
    expect(await readdir(dir)).toEqual([]);

    await writeFile(`${path}.tmp`, "stale");
    await removeSecureFile(path);
    expect(await readdir(dir)).toEqual([]);
  });

  it("removes the temporary file and reports the error when the file itself cannot go", async () => {
    await mkdir(path);
    await writeFile(`${path}.tmp`, "stale");

    await expect(removeSecureFile(path)).rejects.toMatchObject({
      code: expect.stringMatching(/^(EISDIR|EPERM)$/),
    });

    expect(await readdir(dir)).toEqual(["state.enc"]);
  });

  describe("stores", () => {
    interface Store {
      readonly file: () => string;
      readonly seed: () => Promise<unknown>;
      readonly change: () => Promise<unknown>;
    }

    const tokens = { refreshToken: "refresh", expiryMs: 1, clientId: "client" };
    const stores: Record<string, () => Promise<Store>> = {
      settings: async () => {
        const { createJsonSettingsStore } =
          await import("../../src/main/infrastructure/settings/json-settings-store.js");
        const store = createJsonSettingsStore();
        await store.load();
        return {
          file: () => join(dir, "settings.json"),
          seed: () => store.update({ openBeforeMinutes: 4 }),
          change: () => store.update({ openBeforeMinutes: 7 }),
        };
      },
      tokens: async () => {
        const store = await import("../../src/main/calendar/auth/google-token-store.js");
        return {
          file: store.googleTokenFilePath,
          seed: () => store.saveGoogleTokens({ ...tokens, accessToken: "original" }),
          change: () => store.saveGoogleTokens({ ...tokens, accessToken: "changed" }),
        };
      },
      "sync tokens": async () => {
        const store = await import("../../src/main/calendar/auth/google-sync-tokens.js");
        return {
          file: store.googleSyncTokenFilePath,
          seed: () => store.updateGoogleSyncToken("primary", "original"),
          change: () => store.updateGoogleSyncToken("primary", "changed"),
        };
      },
      "offline cache": async () => {
        const store = await import("../../src/main/calendar/offline-cache.js");
        return {
          file: store.offlineCacheFilePath,
          seed: () => store.saveOfflineCache([createMockEvent({ title: "original" })]),
          change: () => store.saveOfflineCache([createMockEvent({ title: "changed" })]),
        };
      },
    };
    const steps = ["write", "flush", "rename"] as const;

    it.each(Object.keys(stores).flatMap((name) => steps.map((step) => ({ name, step }))))(
      "$name keep the previous file when the $step fails",
      async ({ name, step }) => {
        const store = await stores[name]!();
        await store.seed();
        const before = await readFile(store.file());
        const lines = captureLog();
        failAt(step, "ENOSPC");

        if (name === "offline cache") {
          await store.change();
          expect(lines).toEqual([
            "[warn] (calendar) file-write-failed part=offline-cache error=Error code=ENOSPC message=[redacted]",
          ]);
        } else {
          await expect(store.change()).rejects.toMatchObject({ code: "ENOSPC" });
        }

        fsHook.at = undefined;
        expect(await readFile(store.file())).toEqual(before);
        const siblings = await readdir(join(store.file(), ".."));
        expect(siblings.filter((entry) => entry.endsWith(".tmp"))).toEqual([]);

        await store.change();
        expect(await readFile(store.file())).not.toEqual(before);
      },
    );

    it.each(["tokens", "sync tokens", "offline cache"])(
      "%s never reach the disk unencrypted in a packaged build",
      async (name) => {
        vi.stubEnv("GOGMEET_ALLOW_PLAINTEXT_TOKENS", "1");
        const store = await stores[name]!();
        const lines = captureLog();
        const written: string[] = [];
        fsHook.at = async (step, target) => {
          if (step === "flush") written.push(await readFile(target, "utf-8"));
        };

        appState.encryption = false;
        const change = store.change();
        // Without a cache the app works on, so only the log says that it was not saved.
        if (name === "offline cache") {
          await change;
          expect(lines).toEqual([
            "[warn] (calendar) file-write-failed part=offline-cache error=SecureStorageUnavailableError message=[redacted]",
          ]);
        } else {
          await expect(change).rejects.toThrow(Error);
        }
        expect(written).toEqual([]);

        appState.encryption = true;
        await store.change();
        expect(written).toHaveLength(1);
        expect(written[0]).toMatch(/^enc:/);
        expect(written[0]).not.toContain("changed");
      },
    );
  });
});
