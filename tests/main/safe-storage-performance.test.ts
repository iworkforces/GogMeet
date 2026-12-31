import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile, readdir, access } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { constants as fsConstants, writeFileSync } from "node:fs";
import { parseSafeStorageTrace } from "../../scripts/performance/measure-safe-storage.mjs";

const { appState, encryptMock, decryptMock, encryptionOn } = vi.hoisted(() => ({
  appState: { isPackaged: false, userData: "" },
  encryptMock: vi.fn((s: string) => Buffer.from(`enc:${s}`, "utf-8")),
  decryptMock: vi.fn((b: Buffer) => {
    const s = b.toString("utf-8");
    return s.startsWith("enc:") ? s.slice(4) : s;
  }),
  encryptionOn: { value: true },
}));

vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return appState.isPackaged;
    },
    getPath: (name: string) => {
      if (name === "userData") return appState.userData;
      return "/tmp";
    },
  },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => encryptionOn.value,
    encryptStringAsync: async (text: string) => encryptMock(text),
    decryptStringAsync: async (data: Buffer) => ({
      shouldReEncrypt: false,
      result: decryptMock(data),
    }),
  },
}));

const { timeline, noted } = vi.hoisted(() => {
  const timeline: string[] = [];
  return {
    timeline,
    /** The real function, which leaves a note in the timeline before it runs. */
    noted:
      <A extends unknown[], R>(note: (...args: A) => string, fn: (...args: A) => R) =>
      (...args: A): R => {
        timeline.push(note(...args));
        return fn(...args);
      },
  };
});

// The stores use the promise API, so these two show only what the probe itself reads and writes.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: noted((path) => `read ${basename(String(path))}`, actual.readFileSync),
    writeFileSync: noted((path) => `write ${basename(String(path))}`, actual.writeFileSync),
  };
});

vi.mock("../../src/main/calendar/auth/google-token-store.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/main/calendar/auth/google-token-store.js")>();
  return {
    ...actual,
    saveGoogleTokens: noted(() => "saveGoogleTokens", actual.saveGoogleTokens),
    loadGoogleTokensResult: noted(() => "loadGoogleTokensResult", actual.loadGoogleTokensResult),
  };
});

vi.mock("../../src/main/calendar/offline-cache.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/main/calendar/offline-cache.js")>();
  return {
    ...actual,
    saveOfflineCache: noted(() => "saveOfflineCache", actual.saveOfflineCache),
    loadOfflineCache: noted(() => "loadOfflineCache", actual.loadOfflineCache),
  };
});

describe("safeStorage temporary unavailability", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "gogmeet-safe-perf-"));
    appState.userData = dir;
    appState.isPackaged = true;
    encryptionOn.value = true;
    encryptMock.mockClear();
    decryptMock.mockClear();
    encryptMock.mockImplementation((s: string) => Buffer.from(`enc:${s}`, "utf-8"));
    decryptMock.mockImplementation((b: Buffer) => {
      const s = b.toString("utf-8");
      return s.startsWith("enc:") ? s.slice(4) : s;
    });
    process.env["GOOGLE_OAUTH_CLIENT_ID"] = "test-client-id.apps.googleusercontent.com";
    delete process.env["GOGMEET_ALLOW_PLAINTEXT_TOKENS"];
    vi.resetModules();
  });

  afterEach(async () => {
    delete process.env["GOOGLE_OAUTH_CLIENT_ID"];
    await rm(dir, { recursive: true, force: true });
  });

  it("preserves token ciphertext when secure storage becomes unavailable", async () => {
    const { saveGoogleTokens, loadGoogleTokensResult, googleTokenFilePath } = await import(
      "../../src/main/calendar/auth/google-token-store.js"
    );
    await saveGoogleTokens({
      accessToken: "access",
      refreshToken: "refresh",
      expiryMs: Date.now() + 3600_000,
    });
    const path = googleTokenFilePath();
    const before = await readFile(path);

    encryptionOn.value = false;
    const loaded = await loadGoogleTokensResult();
    expect(loaded.kind).toBe("err");
    if (loaded.kind === "err") {
      expect(loaded.reason).toBe("secure-storage-unavailable");
      expect(loaded.preservedCiphertext).toBe(true);
    }
    await access(path, fsConstants.F_OK);
    const after = await readFile(path);
    expect(Buffer.compare(before, after)).toBe(0);
  });

  it("preserves token ciphertext on decrypt throw", async () => {
    const { saveGoogleTokens, loadGoogleTokensResult, googleTokenFilePath } = await import(
      "../../src/main/calendar/auth/google-token-store.js"
    );
    await saveGoogleTokens({
      accessToken: "access",
      refreshToken: "refresh",
      expiryMs: Date.now() + 3600_000,
    });
    const path = googleTokenFilePath();
    decryptMock.mockImplementation(() => {
      throw new Error("decrypt failed");
    });
    const loaded = await loadGoogleTokensResult();
    expect(loaded.kind).toBe("err");
    if (loaded.kind === "err") {
      expect(loaded.reason).toBe("decrypt");
      expect(loaded.preservedCiphertext).toBe(true);
    }
    await access(path, fsConstants.F_OK);
  });

  it("missing file is explicit and does not invent plaintext", async () => {
    const { loadGoogleTokensResult } = await import(
      "../../src/main/calendar/auth/google-token-store.js"
    );
    const loaded = await loadGoogleTokensResult();
    expect(loaded).toEqual({ kind: "err", reason: "missing", preservedCiphertext: false });
  });

  it("offline cache load does not unlink when encryption unavailable", async () => {
    encryptionOn.value = true;
    process.env["GOGMEET_ALLOW_PLAINTEXT_TOKENS"] = "1";
    appState.isPackaged = false;
    vi.resetModules();
    const { saveOfflineCache, offlineCacheFilePath, loadOfflineCache } = await import(
      "../../src/main/calendar/offline-cache.js"
    );
    const now = Date.now();
    await saveOfflineCache([], now);
    const path = offlineCacheFilePath();
    await access(path, fsConstants.F_OK);

    encryptionOn.value = false;
    delete process.env["GOGMEET_ALLOW_PLAINTEXT_TOKENS"];
    appState.isPackaged = true;
    // load may return null but must not delete
    await loadOfflineCache(now);
    await access(path, fsConstants.F_OK);
  });
});

describe("safe storage probe with the real stores", () => {
  const CLIENT_ID = "GOOGLE_OAUTH_CLIENT_ID";
  const scrambled = (text: string): Buffer => Buffer.from(`enc:${btoa(text)}`);
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "gogmeet-safe-perf-"));
    appState.userData = dir;
    appState.isPackaged = true;
    encryptionOn.value = true;
    encryptMock.mockReset().mockImplementation(scrambled);
    decryptMock.mockReset().mockImplementation((data) => atob(data.toString().slice(4)));
    timeline.length = 0;
    vi.stubEnv("GOGMEET_PERF_TRACE", "1");
    vi.stubEnv(CLIENT_ID, undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.resetModules();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  async function runProbe(): Promise<void> {
    const { runSafeStorageProbe } = await import(
      "../../src/main/app/performance-probes/safe-storage-probe.js"
    );
    // After the import, because Vitest reads the clock to time that.
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(noted(() => "clock", now));
    await runSafeStorageProbe(dir);
  }

  it("times one store call at a time and checks the files after the last interval", async () => {
    await runProbe();

    const cycle = [
      "saveGoogleTokens",
      "loadGoogleTokensResult",
      "saveOfflineCache",
      "loadOfflineCache",
    ].flatMap((storeCall) => ["clock", storeCall, "clock"]);
    const cycles = Array.from({ length: 10 }, () => cycle).flat();
    expect(timeline.slice(0, cycles.length)).toEqual(cycles);

    const afterwards = timeline.slice(cycles.length);
    expect(afterwards).not.toContain("clock");
    expect(afterwards).toEqual(
      expect.arrayContaining([
        "read google.enc",
        "read calendar-cache.enc",
        "write google.enc",
        "loadGoogleTokensResult",
      ]),
    );
  });

  it.each([
    ["without a Google client ID", undefined],
    ["with the client ID of a release build", "release.apps.googleusercontent.com"],
  ])("leaves a trace the harness accepts, %s", async (_case, clientId) => {
    vi.stubEnv(CLIENT_ID, clientId);
    await runProbe();

    const trace = await readFile(join(dir, "gogmeet-perf-trace-v1.jsonl"), "utf8");
    const parsed = parseSafeStorageTrace(trace);
    expect(parsed).toMatchObject({ ok: true });
    const durations = Object.entries<number[]>(parsed.durations);
    expect(durations.map(([name, samples]) => [name, samples.length])).toEqual([
      ["auth-save", 10],
      ["auth-load", 10],
      ["cache-save", 10],
      ["cache-load", 10],
    ]);
    expect(trace).not.toMatch(/SYN_|probe-client|googleusercontent/);
    expect(await readdir(join(dir, "calendar-auth"))).toEqual([]);
    expect(await readdir(dir)).not.toContain("calendar-cache.enc");
  });

  it.each([
    ["google.enc", "refreshToken"],
    ["calendar-cache.enc", "observedAt"],
  ])("fails when %s holds readable text", async (fileName, field) => {
    encryptMock.mockImplementation((text) =>
      text.includes(field) ? Buffer.from(text) : scrambled(text),
    );
    decryptMock.mockImplementation((data) => {
      const text = data.toString();
      return text.startsWith("enc:") ? atob(text.slice(4)) : text;
    });
    await expect(runProbe()).rejects.toThrow("plaintext marker found");
    expect(timeline.at(-1)).toBe(`read ${fileName}`);
  });

  it("fails when loading a damaged sign-in file changes it", async () => {
    decryptMock.mockImplementation((data) => {
      if (!data.includes("CORRUPT")) return atob(data.toString().slice(4));
      writeFileSync(join(dir, "calendar-auth", "google.enc"), "");
      throw new Error("decrypt failed");
    });
    await expect(runProbe()).rejects.toThrow("corrupt ciphertext was mutated");
  });
});
