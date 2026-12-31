import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { captureLog } from "../helpers/main-log.js";
import { fsError, type FsHook, type FsStep } from "./fs-hook.js";

const { appState, encryptMock, decryptMock, encryptionOn, encryptionThrows, fsHook } = vi.hoisted(
  () => ({
    fsHook: { at: undefined } as FsHook,
    appState: { isPackaged: false, userData: "" },
    encryptMock: vi.fn((s: string) => Buffer.from(`enc:${s}`, "utf-8")),
    decryptMock: vi.fn((b: Buffer) => {
      const s = b.toString("utf-8");
      return s.startsWith("enc:") ? s.slice(4) : s;
    }),
    encryptionOn: { value: true },
    encryptionThrows: { value: false },
  }),
);

vi.mock("node:fs/promises", async (importOriginal) => {
  const { hookFs } = await import("./fs-hook.js");
  return hookFs(await importOriginal<typeof import("node:fs/promises")>(), fsHook);
});

vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return appState.isPackaged;
    },
    getPath: (name: string) => (name === "userData" ? appState.userData : "/tmp"),
  },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => {
      if (encryptionThrows.value) throw new Error("safeStorage boom");
      return encryptionOn.value;
    },
    encryptStringAsync: async (text: string) => encryptMock(text),
    decryptStringAsync: async (data: Buffer) => ({
      shouldReEncrypt: false,
      result: decryptMock(data),
    }),
  },
}));

describe("google-sync-tokens", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "gogmeet-sync-"));
    appState.userData = dir;
    appState.isPackaged = false;
    encryptionOn.value = true;
    encryptionThrows.value = false;
    fsHook.at = undefined;
    encryptMock.mockClear();
    decryptMock.mockClear();
    encryptMock.mockImplementation((s: string) => Buffer.from(`enc:${s}`, "utf-8"));
    decryptMock.mockImplementation((b: Buffer) => {
      const s = b.toString("utf-8");
      return s.startsWith("enc:") ? s.slice(4) : s;
    });
    process.env["GOGMEET_ALLOW_PLAINTEXT_TOKENS"] = "1";
    vi.resetModules();
  });

  afterEach(async () => {
    delete process.env["GOGMEET_ALLOW_PLAINTEXT_TOKENS"];
    await rm(dir, { recursive: true, force: true });
  });

  it("round-trips per-calendar tokens and supports clear", async () => {
    const {
      loadGoogleSyncTokens,
      saveGoogleSyncTokens,
      clearGoogleSyncToken,
      clearAllGoogleSyncTokens,
      googleSyncTokenFilePath,
    } = await import("../../src/main/calendar/auth/google-sync-tokens.js");

    expect(await loadGoogleSyncTokens()).toEqual({});
    expect(googleSyncTokenFilePath()).toContain("google-sync.enc");
    await saveGoogleSyncTokens({ primary: "sync-1", work: "sync-2" });
    expect(await loadGoogleSyncTokens()).toEqual({ primary: "sync-1", work: "sync-2" });
    expect(encryptMock).toHaveBeenCalled();
    await clearGoogleSyncToken("primary");
    expect(await loadGoogleSyncTokens()).toEqual({ work: "sync-2" });
    // No-op when calendar id is absent
    await clearGoogleSyncToken("missing");
    expect(await loadGoogleSyncTokens()).toEqual({ work: "sync-2" });
    await clearAllGoogleSyncTokens();
    expect(await loadGoogleSyncTokens()).toEqual({});
    // clearAll is idempotent when file already gone
    await clearAllGoogleSyncTokens();
  });

  it("rejects invalid schema / non-object tokens and filters empty values", async () => {
    const { loadGoogleSyncTokens, googleSyncTokenFilePath } = await import(
      "../../src/main/calendar/auth/google-sync-tokens.js"
    );
    const path = googleSyncTokenFilePath();
    await mkdir(join(dir, "calendar-auth"), { recursive: true });

    await writeFile(path, encryptMock(JSON.stringify({ version: 99, tokens: { a: "x" } })));
    expect(await loadGoogleSyncTokens()).toEqual({});

    await writeFile(path, encryptMock(JSON.stringify({ version: 1, tokens: "nope" })));
    expect(await loadGoogleSyncTokens()).toEqual({});

    await writeFile(
      path,
      encryptMock(JSON.stringify({ version: 1, tokens: { ok: "tok", bad: "", num: 1 } })),
    );
    expect(await loadGoogleSyncTokens()).toEqual({ ok: "tok" });
  });

  it("uses plaintext in unpackaged dev when encryption is unavailable", async () => {
    encryptionOn.value = false;
    process.env["GOGMEET_ALLOW_PLAINTEXT_TOKENS"] = "1";
    const { saveGoogleSyncTokens, loadGoogleSyncTokens } = await import(
      "../../src/main/calendar/auth/google-sync-tokens.js"
    );
    await saveGoogleSyncTokens({ primary: "plain-tok" });
    expect(encryptMock).not.toHaveBeenCalled();
    expect(await loadGoogleSyncTokens()).toEqual({ primary: "plain-tok" });
  });

  it("reports save failures when encryption is unavailable in packaged builds", async () => {
    appState.isPackaged = true;
    encryptionOn.value = false;
    delete process.env["GOGMEET_ALLOW_PLAINTEXT_TOKENS"];
    const { saveGoogleSyncTokens, loadGoogleSyncTokens } = await import(
      "../../src/main/calendar/auth/google-sync-tokens.js"
    );
    await expect(saveGoogleSyncTokens({ primary: "x" })).rejects.toThrow(
      "OS secure storage unavailable",
    );
    expect(await loadGoogleSyncTokens()).toEqual({});
  });

  it("treats encryptionAvailable throw as unavailable", async () => {
    encryptionThrows.value = true;
    process.env["GOGMEET_ALLOW_PLAINTEXT_TOKENS"] = "1";
    const { saveGoogleSyncTokens, loadGoogleSyncTokens } = await import(
      "../../src/main/calendar/auth/google-sync-tokens.js"
    );
    await saveGoogleSyncTokens({ primary: "via-catch" });
    expect(await loadGoogleSyncTokens()).toEqual({ primary: "via-catch" });
  });

  it("returns empty map for corrupt JSON payloads", async () => {
    const { loadGoogleSyncTokens, googleSyncTokenFilePath } = await import(
      "../../src/main/calendar/auth/google-sync-tokens.js"
    );
    const path = googleSyncTokenFilePath();
    await mkdir(join(dir, "calendar-auth"), { recursive: true });
    await writeFile(path, encryptMock("not-json{"));
    expect(await loadGoogleSyncTokens()).toEqual({});
  });

  it("returns empty map when decrypt fails", async () => {
    decryptMock.mockImplementation(() => {
      throw new Error("decrypt fail");
    });
    const { saveGoogleSyncTokens, loadGoogleSyncTokens } = await import(
      "../../src/main/calendar/auth/google-sync-tokens.js"
    );
    await saveGoogleSyncTokens({ primary: "x" });
    expect(await loadGoogleSyncTokens()).toEqual({});
  });

  describe("a poll", () => {
    const saved = { primary: "p1", work: "w1", team: "t1" };

    /** A store that starts with three calendars on disk and has read none of them yet. */
    async function restarted() {
      const before = await import("../../src/main/calendar/auth/google-sync-tokens.js");
      await before.saveGoogleSyncTokens(saved);
      vi.resetModules();
      const store = await import("../../src/main/calendar/auth/google-sync-tokens.js");
      encryptMock.mockClear();
      decryptMock.mockClear();
      const steps: FsStep[] = [];
      fsHook.at = (step) => void steps.push(step);
      const count = () => ({
        reads: steps.filter((step) => step === "read").length,
        decrypts: decryptMock.mock.calls.length,
        encrypts: encryptMock.mock.calls.length,
        writes: steps.filter((step) => step === "write").length,
      });
      return { store, count };
    }

    it("writes nothing while every token stays the same", async () => {
      const { store, count } = await restarted();

      expect(await store.loadGoogleSyncTokens()).toEqual(saved);
      for (const [id, token] of Object.entries(saved)) {
        expect(await store.updateGoogleSyncToken(id, token)).toBe(true);
      }
      expect(await store.updateGoogleSyncToken("unknown", null)).toBe(true);

      expect(count()).toEqual({ reads: 1, decrypts: 1, encrypts: 0, writes: 0 });
    });

    it("writes once per changed token without reading the file again", async () => {
      const { store, count } = await restarted();

      await store.loadGoogleSyncTokens();
      await Promise.all([
        store.updateGoogleSyncToken("primary", "p1"),
        store.updateGoogleSyncToken("work", "w2"),
        store.updateGoogleSyncToken("team", "t2"),
      ]);

      expect(count()).toEqual({ reads: 1, decrypts: 1, encrypts: 2, writes: 2 });
      expect(await store.loadGoogleSyncTokens()).toEqual({ primary: "p1", work: "w2", team: "t2" });
    });

    it("compares with the file, not with a write that failed", async () => {
      const { store } = await restarted();
      await store.loadGoogleSyncTokens();
      fsHook.at = (step) => {
        if (step === "write") throw fsError("ENOSPC");
      };
      await expect(store.updateGoogleSyncToken("work", "w2")).rejects.toMatchObject({
        code: "ENOSPC",
      });
      fsHook.at = undefined;

      expect(await store.updateGoogleSyncToken("work", "w2")).toBe(true);
      expect(await store.loadGoogleSyncTokens()).toEqual({ ...saved, work: "w2" });
    });

    it.each([
      [
        "the file cannot be read",
        () => {
          fsHook.at = (step) => {
            if (step === "read") throw fsError("EIO");
          };
        },
      ],
      [
        "the file cannot be decrypted",
        () => {
          decryptMock.mockImplementation(() => {
            throw new Error("keychain is locked");
          });
        },
      ],
      [
        "secure storage is away",
        () => {
          appState.isPackaged = true;
          encryptionOn.value = false;
        },
      ],
    ])("keeps all three tokens when %s", async (_reason, fail) => {
      const { store } = await restarted();
      const before = await readFile(store.googleSyncTokenFilePath());
      const lines = captureLog();
      fail();

      expect(await store.loadGoogleSyncTokens()).toEqual({});
      await expect(store.updateGoogleSyncToken("primary", "p2")).rejects.toThrow();
      await expect(store.updateGoogleSyncToken("primary", null)).rejects.toThrow();
      // Three attempts, one failure.
      expect(lines).toEqual([
        expect.stringMatching(/^\[warn\] \(calendar\) file-read-failed part=sync-tokens reason=/),
      ]);
      expect(lines.join()).not.toMatch(/p1|p2|w1|t1/);
      expect(lines.join()).not.toContain(dir);

      fsHook.at = undefined;
      encryptionOn.value = true;
      decryptMock.mockImplementation((data: Buffer) => data.toString().slice(4));
      expect(await readFile(store.googleSyncTokenFilePath())).toEqual(before);
      expect(await store.updateGoogleSyncToken("primary", "p2")).toBe(true);
      expect(await store.loadGoogleSyncTokens()).toEqual({ ...saved, primary: "p2" });
    });
  });
});
