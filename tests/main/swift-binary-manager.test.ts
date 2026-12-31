import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calendarLog } from "../../src/main/utils/log.js";
import { captureLog } from "../helpers/main-log.js";

const { execFileAsyncMock, runSwiftHelperProcessMock, spawnMock } = vi.hoisted(() => ({
  execFileAsyncMock: vi.fn(),
  runSwiftHelperProcessMock: vi.fn(),
  spawnMock: vi.fn(),
}));
vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  const fn = Object.assign(vi.fn(), {
    [promisify.custom]: execFileAsyncMock,
  });
  return { execFile: fn, spawn: spawnMock };
});
vi.mock("../../src/main/swift/swift-helper-process.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/main/swift/swift-helper-process.js")
  >("../../src/main/swift/swift-helper-process.js");
  return {
    ...actual,
    runSwiftHelperProcess: runSwiftHelperProcessMock,
  };
});

const {
  accessMock,
  mkdirMock,
  readFileMock,
  writeFileMock,
  unlinkMock,
  statMock,
  copyFileMock,
  renameMock,
  readdirMock,
} = vi.hoisted(() => ({
  accessMock: vi.fn(),
  mkdirMock: vi.fn(),
  readFileMock: vi.fn(),
  writeFileMock: vi.fn(),
  unlinkMock: vi.fn(),
  statMock: vi.fn(),
  copyFileMock: vi.fn(),
  renameMock: vi.fn(),
  readdirMock: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({
  access: accessMock,
  mkdir: mkdirMock,
  readFile: readFileMock,
  writeFile: writeFileMock,
  unlink: unlinkMock,
  stat: statMock,
  copyFile: copyFileMock,
  rename: renameMock,
  readdir: readdirMock,
}));

/** `true` makes the next `loadModule()` see itself inside app.asar, as in a packaged app. */
const packaged = vi.hoisted(() => ({ value: false }));
vi.mock("node:url", async (importActual) => {
  const actual = await importActual<typeof import("node:url")>();
  return {
    ...actual,
    fileURLToPath: (url: string | URL): string =>
      packaged.value
        ? join("GogMeet.app", "Contents", "Resources", "app.asar", "lib", "main", "index.cjs")
        : actual.fileURLToPath(url),
  };
});

async function loadModule() {
  vi.resetModules();
  const [manager, cache] = await Promise.all([
    import("../../src/main/swift/binary-manager.js"),
    import("../../src/main/swift/binary-cache.js"),
  ]);
  return { ...cache, ...manager };
}

const EXPECTED_BINARY_DIR = join(tmpdir(), "googlemeet");
const EXPECTED_BINARY_PATH = join(EXPECTED_BINARY_DIR, "googlemeet-events");
const EXPECTED_COMPILED_SWIFT_SOURCE_PATH = join(EXPECTED_BINARY_DIR, "googlemeet-events.swift");
const EXPECTED_HASH_PATH = join(EXPECTED_BINARY_DIR, "source.hash");

const FAKE_EVENT_SOURCE = Buffer.from("swift-events-source");
const FAKE_IDENTITY_SOURCE = Buffer.from("swift-identity-source");
/** Distinct dual-source concat (identity + "\\n" + events) matching production order. */
const FAKE_COMPILED_SOURCE = Buffer.concat([
  FAKE_IDENTITY_SOURCE,
  Buffer.from("\n"),
  FAKE_EVENT_SOURCE,
]);
/** @deprecated alias for event bytes in older call sites */
const FAKE_SOURCE = FAKE_EVENT_SOURCE;

/** The name under which packaging puts the helper of this architecture into Resources. */
const BUNDLED_HELPER_NAME = `googlemeet-events-${process.arch === "arm64" ? "arm64" : "x64"}`;

/** Load the next module as part of a packaged app with this Resources folder. */
function usePackagedApp(resourcesPath: string): void {
  packaged.value = true;
  Object.defineProperty(process, "resourcesPath", { value: resourcesPath, configurable: true });
}

function setReadFileForSourceAndHash(sourceBytes: Buffer, storedHash: string | null): void {
  readFileMock.mockImplementation(async (path: string, _enc?: string) => {
    if (path === EXPECTED_HASH_PATH) {
      if (storedHash === null) {
        throw new Error("ENOENT");
      }
      return storedHash;
    }
    const pathStr = String(path);
    if (pathStr.endsWith(join("event-occurrence-identity.swift"))) {
      return FAKE_IDENTITY_SOURCE;
    }
    if (pathStr.endsWith(join("googlemeet-events.swift"))) {
      return sourceBytes;
    }
    // Default dual-source reads use identity path vs events path.
    if (pathStr.includes("event-occurrence-identity")) {
      return FAKE_IDENTITY_SOURCE;
    }
    return sourceBytes;
  });
}

async function sha256Hex(bytes: Buffer): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(bytes).digest("hex");
}

async function compiledSwiftSourceHash(): Promise<string> {
  return sha256Hex(FAKE_COMPILED_SOURCE);
}

function swiftcCalls(): unknown[][] {
  return execFileAsyncMock.mock.calls.filter((call) => call[0] === "swiftc");
}

/** The path that a `swiftc` launch writes to. */
function outputPath(call: unknown[] | undefined): string {
  const args = call?.[1] as string[];
  return args[args.indexOf("-o") + 1]!;
}

/** A helper is written under a temporary name beside its final one. */
const STAGED_PATH = expect.stringMatching(/googlemeet[\\/]googlemeet-events\..+\.tmp$/);

/**
 * Compile-retry sleeps use real exponential backoff. Collapsing setTimeout to
 * microtasks avoids Windows CI hangs that fake-timer races do not fix reliably.
 */
function mockImmediateSetTimeout(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(globalThis, "setTimeout").mockImplementation((handler, _ms, ...args) => {
    const handle = {
      unref: () => handle,
      ref: () => handle,
    }.As<ReturnType<typeof setTimeout>>();
    if (typeof handler === "function") {
      queueMicrotask(() => {
        (handler as (...a: unknown[]) => void)(...args);
      });
    }
    return handle;
  });
}

beforeEach(() => {
  execFileAsyncMock.mockReset();
  runSwiftHelperProcessMock.mockReset();
  accessMock.mockReset();
  mkdirMock.mockReset();
  readFileMock.mockReset();
  writeFileMock.mockReset();
  unlinkMock.mockReset();
  statMock.mockReset();
  copyFileMock.mockReset();
  renameMock.mockReset();
  readdirMock.mockReset();
  spawnMock.mockReset();

  // Default stat: mtime stable across calls so memoization tests are deterministic.
  statMock.mockResolvedValue({ mtimeMs: 1_000 });

  mkdirMock.mockResolvedValue(undefined);
  writeFileMock.mockResolvedValue(undefined);
  unlinkMock.mockResolvedValue(undefined);
  copyFileMock.mockResolvedValue(undefined);
  renameMock.mockResolvedValue(undefined);
  readdirMock.mockResolvedValue([]);
  execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
  runSwiftHelperProcessMock.mockResolvedValue({
    stdout: "",
    stderr: "",
    exitCode: 0,
  });
});

afterEach(() => {
  packaged.value = false;
  Reflect.deleteProperty(process, "resourcesPath");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Duck-typed: class identity does not survive `vi.resetModules()`. */
function processError(failureKind: string, fields: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`helper failed: ${failureKind}`), {
    name: "SwiftHelperProcessError",
    failureKind,
    spawnCode: undefined,
    exitCode: undefined,
    signal: undefined,
    stdout: "",
    stderr: "",
    ...fields,
  });
}

/** The cache folder is never created here, so tightening its permissions fails in every test. */
function withoutLockdown(lines: readonly string[]): string[] {
  return lines.filter((line) => !line.includes("cache-lockdown-failed"));
}

describe("BINARY_PATH constant", () => {
  it("is located under the OS temp dir in the googlemeet folder", async () => {
    const mod = await loadModule();
    expect(mod.BINARY_PATH).toBe(EXPECTED_BINARY_PATH);
    expect(mod.BINARY_PATH.startsWith(tmpdir())).toBe(true);
    expect(mod.BINARY_PATH.endsWith("googlemeet-events")).toBe(true);
  });
});

describe("computeSwiftSourceHash", () => {
  it("reads the file and returns a SHA-256 hex digest", async () => {
    readFileMock.mockResolvedValueOnce(FAKE_SOURCE);
    const mod = await loadModule();

    const result = await mod.computeSwiftSourceHash("/tmp/some-source.swift");

    const expected = await sha256Hex(FAKE_SOURCE);
    expect(result).toBe(expected);
    expect(result).toMatch(/^[a-f0-9]{64}$/);
    expect(readFileMock).toHaveBeenCalledWith("/tmp/some-source.swift");
  });

  it("produces different hashes for different content", async () => {
    const mod = await loadModule();

    readFileMock.mockResolvedValueOnce(Buffer.from("aaa"));
    const h1 = await mod.computeSwiftSourceHash("/a");

    readFileMock.mockResolvedValueOnce(Buffer.from("bbb"));
    const h2 = await mod.computeSwiftSourceHash("/b");

    expect(h1).not.toBe(h2);
  });
});

describe("resolveBundledHelperPath", () => {
  it("returns null outside packaged (asar) builds", async () => {
    const mod = await loadModule();
    expect(mod.resolveBundledHelperPath()).toBeNull();
  });

  it("resolves arch-specific Resources path when packaged options are forced", async () => {
    const mod = await loadModule();
    const resources = join("App", "Resources");
    expect(
      mod.resolveBundledHelperPath({
        packaged: true,
        resourcesPath: resources,
        arch: "arm64",
      }),
    ).toBe(join(resources, "googlemeet-events-arm64"));
    expect(
      mod.resolveBundledHelperPath({
        packaged: true,
        resourcesPath: resources,
        arch: "x64",
      }),
    ).toBe(join(resources, "googlemeet-events-x64"));
    expect(mod.resolveBundledHelperPath({ packaged: true, resourcesPath: "" })).toBeNull();
  });

  it("returns null when packaged resolution throws", async () => {
    const mod = await loadModule();
    const throwingPath = {
      toString() {
        throw new Error("bad resources");
      },
    };
    // Force join() to throw by providing a non-string that passes the length check incorrectly —
    // use a getter that throws when read after the type check via Object that fails at join.
    expect(
      mod.resolveBundledHelperPath({
        packaged: true,
        // @ts-expect-error intentional invalid resourcesPath for catch-path coverage
        resourcesPath: {
          get length() {
            return 1;
          },
          [Symbol.toPrimitive]() {
            throw new Error("boom");
          },
        },
      }),
    ).toBeNull();
    void throwingPath;
  });
});

describe("ensureBinary", () => {
  it("returns early (cache hit) when binary exists and stored hash matches", async () => {
    const expectedHash = await compiledSwiftSourceHash();
    setReadFileForSourceAndHash(FAKE_SOURCE, expectedHash);
    accessMock.mockResolvedValueOnce(undefined);

    const mod = await loadModule();
    await mod.ensureBinary();

    expect(mkdirMock).toHaveBeenCalledWith(EXPECTED_BINARY_DIR, {
      recursive: true,
      mode: 0o700,
    });
    expect(unlinkMock).not.toHaveBeenCalled();
    expect(execFileAsyncMock).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("recompiles when stored hash differs from current source hash", async () => {
    setReadFileForSourceAndHash(FAKE_SOURCE, "stale-hash-value");
    accessMock.mockResolvedValueOnce(undefined);

    const mod = await loadModule();
    await mod.ensureBinary();

    expect(unlinkMock).not.toHaveBeenCalled();
    expect(execFileAsyncMock).toHaveBeenCalledTimes(2);
    expect(execFileAsyncMock.mock.calls[0][0]).toBe("swiftc");
    expect(execFileAsyncMock.mock.calls[1][0]).toBe("strip");
    const expectedHash = await compiledSwiftSourceHash();
    expect(writeFileMock).toHaveBeenLastCalledWith(EXPECTED_HASH_PATH, expectedHash, "utf-8");
  });

  it("compiles and strips a temporary file, renames it, and only then writes the hash", async () => {
    setReadFileForSourceAndHash(FAKE_SOURCE, "stale-hash-value");
    accessMock.mockResolvedValue(undefined);
    const steps: string[] = [];
    execFileAsyncMock.mockImplementation(async (command: string, args: string[]) => {
      const target = command === "swiftc" ? args[args.indexOf("-o") + 1] : args.at(-1);
      steps.push(`${command} ${target === EXPECTED_BINARY_PATH ? "final" : "temporary"}`);
      return { stdout: "", stderr: "" };
    });
    renameMock.mockImplementation(async (from: string, to: string) => {
      steps.push(`rename ${from === outputPath(swiftcCalls()[0])} ${to === EXPECTED_BINARY_PATH}`);
    });
    writeFileMock.mockImplementation(async (path: string) => {
      if (path === EXPECTED_HASH_PATH) steps.push("hash");
    });

    const mod = await loadModule();
    await mod.ensureBinary();

    expect(steps).toEqual(["swiftc temporary", "strip temporary", "rename true true", "hash"]);
  });

  it("compiles fresh when binary does not exist", async () => {
    setReadFileForSourceAndHash(FAKE_SOURCE, null);
    accessMock.mockRejectedValue(new Error("ENOENT"));

    const mod = await loadModule();
    await mod.ensureBinary();

    expect(unlinkMock).not.toHaveBeenCalled();
    expect(execFileAsyncMock).toHaveBeenCalledTimes(2);
    const [cmd, args] = execFileAsyncMock.mock.calls[0];
    expect(cmd).toBe("swiftc");
    expect(outputPath(execFileAsyncMock.mock.calls[0])).toEqual(STAGED_PATH);
    expect(args).not.toContain(EXPECTED_BINARY_PATH);
    expect(writeFileMock).toHaveBeenCalledWith(
      EXPECTED_HASH_PATH,
      await compiledSwiftSourceHash(),
      "utf-8",
    );
  });

  it("uses arm64 target on Apple Silicon", async () => {
    vi.stubGlobal("process", { ...process, arch: "arm64" });
    setReadFileForSourceAndHash(FAKE_SOURCE, null);
    accessMock.mockRejectedValueOnce(new Error("ENOENT"));

    const mod = await loadModule();
    await mod.ensureBinary();

    const swiftCall = execFileAsyncMock.mock.calls.find((c) => c[0] === "swiftc");
    expect(swiftCall).toBeDefined();
    const args = swiftCall![1] as string[];
    const tIdx = args.indexOf("-target");
    expect(args[tIdx + 1]).toBe("arm64-apple-macosx13.0");
  });

  it("uses x86_64 target on Intel architecture", async () => {
    vi.stubGlobal("process", { ...process, arch: "x64" });
    setReadFileForSourceAndHash(FAKE_SOURCE, null);
    accessMock.mockRejectedValueOnce(new Error("ENOENT"));

    const mod = await loadModule();
    await mod.ensureBinary();

    const swiftCall = execFileAsyncMock.mock.calls.find((c) => c[0] === "swiftc");
    expect(swiftCall).toBeDefined();
    const args = swiftCall![1] as string[];
    const tIdx = args.indexOf("-target");
    expect(args[tIdx + 1]).toBe("x86_64-apple-macosx13.0");
  });

  it("includes -Osize and -whole-module-optimization flags", async () => {
    setReadFileForSourceAndHash(FAKE_SOURCE, null);
    accessMock.mockRejectedValueOnce(new Error("ENOENT"));

    const mod = await loadModule();
    await mod.ensureBinary();

    const args = execFileAsyncMock.mock.calls[0][1] as string[];
    expect(args).toContain("-Osize");
    expect(args).toContain("-whole-module-optimization");
  });

  it("retries swiftc with explicit SDK path when the first compile fails", async () => {
    setReadFileForSourceAndHash(FAKE_SOURCE, null);
    accessMock.mockRejectedValueOnce(new Error("ENOENT"));

    execFileAsyncMock
      .mockRejectedValueOnce(new Error("swift: command failed"))
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: "", stderr: "" });

    const mod = await loadModule();
    await mod.ensureBinary();

    expect(execFileAsyncMock).toHaveBeenCalledTimes(3);
    const retryArgs = execFileAsyncMock.mock.calls[1][1] as string[];
    expect(execFileAsyncMock.mock.calls[1][0]).toBe("swiftc");
    expect(retryArgs).toContain("-sdk");
    const sdkIdx = retryArgs.indexOf("-sdk");
    expect(retryArgs[sdkIdx + 1]).toBe(
      "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk",
    );
    expect(writeFileMock).toHaveBeenCalledWith(
      EXPECTED_HASH_PATH,
      await compiledSwiftSourceHash(),
      "utf-8",
    );
  });

  it("reports the first compiler error after the retries, not the SDK fallback's", async () => {
    const setTimeoutSpy = mockImmediateSetTimeout();
    try {
      setReadFileForSourceAndHash(FAKE_SOURCE, null);
      accessMock.mockRejectedValueOnce(new Error("ENOENT"));

      // 5 retry attempts × 2 swiftc calls (primary + SDK fallback) = 10 rejections
      const firstError = new Error("error: cannot find 'store' in scope");
      execFileAsyncMock.mockRejectedValueOnce(firstError);
      for (let i = 1; i < 10; i++) {
        execFileAsyncMock.mockRejectedValueOnce(new Error("no such SDK: Xcode.app"));
      }

      const mod = await loadModule();
      const lines = captureLog();
      await expect(mod.ensureBinary()).rejects.toMatchObject({
        message: expect.stringMatching(/after 5 attempts: error: cannot find 'store' in scope$/),
        cause: firstError,
      });
      expect(swiftcCalls()).toHaveLength(10);
      expect(withoutLockdown(lines)).toEqual([
        "[warn] (swift) compile-failed part=default-sdk error=Error message=[redacted]",
        "[warn] (swift) compile-failed part=xcode-sdk error=Error message=[redacted]",
        "[warn] (swift) build-failed error=Error message=[redacted]",
      ]);
      expect(renameMock).not.toHaveBeenCalled();
      expect(writeFileMock).not.toHaveBeenCalledWith(
        EXPECTED_HASH_PATH,
        expect.anything(),
        "utf-8",
      );
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it("succeeds even if strip fails (stripping is optional)", async () => {
    setReadFileForSourceAndHash(FAKE_SOURCE, null);
    accessMock.mockRejectedValueOnce(new Error("ENOENT"));

    execFileAsyncMock
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockRejectedValueOnce(new Error("strip failed"));

    const mod = await loadModule();
    await expect(mod.ensureBinary()).resolves.toBeUndefined();

    expect(writeFileMock).toHaveBeenCalledWith(
      EXPECTED_HASH_PATH,
      await compiledSwiftSourceHash(),
      "utf-8",
    );
  });

  it("treats unreadable hash file as empty (forces recompile)", async () => {
    accessMock.mockResolvedValueOnce(undefined);
    readFileMock.mockImplementation(async (path: string) => {
      if (path === EXPECTED_HASH_PATH) {
        throw new Error("ENOENT");
      }
      return FAKE_SOURCE;
    });

    const mod = await loadModule();
    await mod.ensureBinary();

    expect(unlinkMock).not.toHaveBeenCalled();
    expect(execFileAsyncMock).toHaveBeenCalledWith("swiftc", expect.any(Array), expect.any(Object));
  });

  it("trims whitespace when comparing stored hash", async () => {
    const expectedHash = await compiledSwiftSourceHash();
    setReadFileForSourceAndHash(FAKE_SOURCE, `  ${expectedHash}\n`);
    accessMock.mockResolvedValueOnce(undefined);

    const mod = await loadModule();
    await mod.ensureBinary();

    expect(execFileAsyncMock).not.toHaveBeenCalled();
  });

  it("shares one compilation cycle across concurrent cold-start callers", async () => {
    // Given
    setReadFileForSourceAndHash(FAKE_SOURCE, null);
    accessMock.mockRejectedValue(new Error("ENOENT"));
    let releaseCompile = (): void => {};
    let signalCompileStarted = (): void => {};
    const compilationStarted = new Promise<void>((resolve) => {
      signalCompileStarted = () => resolve();
    });
    const heldCompilation = new Promise<void>((resolve) => {
      releaseCompile = () => resolve();
    });
    execFileAsyncMock
      .mockImplementationOnce(async () => {
        signalCompileStarted();
        await heldCompilation;
        return { stdout: "", stderr: "" };
      })
      .mockResolvedValueOnce({ stdout: "", stderr: "" });
    const mod = await loadModule();

    // When
    const first = mod.ensureBinary();
    const second = mod.ensureBinary();
    const third = mod.ensureBinary();
    await compilationStarted;
    releaseCompile();
    await expect(Promise.all([first, second, third])).resolves.toEqual([
      undefined,
      undefined,
      undefined,
    ]);

    // Then
    const swiftcCalls = execFileAsyncMock.mock.calls.filter((call) => call[0] === "swiftc");
    expect(swiftcCalls).toHaveLength(1);
    expect(second).toBe(first);
    expect(third).toBe(first);
  });

  it.each([
    {
      name: "there is no swiftc at all",
      error: Object.assign(new Error("spawn swiftc ENOENT"), { code: "ENOENT" }),
    },
    {
      name: "swiftc is Apple's stub that offers to install the tools",
      error: Object.assign(
        new Error(
          "Command failed: swiftc\nxcode-select: note: No developer tools were found, requesting install.",
        ),
        { code: 1 },
      ),
    },
    {
      name: "a system update removed the tools",
      error: Object.assign(
        new Error(
          "Command failed: swiftc\nxcrun: error: invalid active developer path (/Library/Developer/CommandLineTools)",
        ),
        { code: 1 },
      ),
    },
  ])("names the Xcode Command Line Tools after one attempt when $name", async ({ error }) => {
    setReadFileForSourceAndHash(FAKE_SOURCE, null);
    accessMock.mockRejectedValue(new Error("ENOENT"));
    execFileAsyncMock.mockRejectedValue(error);

    const mod = await loadModule();
    await expect(mod.ensureBinary()).rejects.toMatchObject({
      message: expect.stringContaining("Xcode Command Line Tools"),
      cause: error,
    });

    expect(swiftcCalls()).toHaveLength(1);
  });
});

describe("ensureBinary in a packaged app", () => {
  const resources = join("GogMeet.app", "Contents", "Resources");
  const bundledPath = join(resources, BUNDLED_HELPER_NAME);

  /** What is in the cache and beside the bundled copy. `null` means that there is no such file. */
  async function givenHelpers(cachedHash: string | null, bundledHash: string | null) {
    usePackagedApp(resources);
    setReadFileForSourceAndHash(FAKE_SOURCE, cachedHash);
    const readOther = readFileMock.getMockImplementation()!;
    readFileMock.mockImplementation(async (path: string, encoding?: string) => {
      if (path !== `${bundledPath}.source.hash`) return readOther(path, encoding);
      if (bundledHash === null) throw new Error("ENOENT");
      return `${bundledHash}\n`;
    });
    accessMock.mockImplementation(async (path: string) => {
      if (path === EXPECTED_BINARY_PATH && cachedHash === null) throw new Error("ENOENT");
    });
    return loadModule();
  }

  it.each([
    ["missing", null],
    ["stale", "hash-of-older-sources"],
  ])("installs a matching copy when the cached helper is %s", async (_case, cachedHash) => {
    const currentHash = await compiledSwiftSourceHash();
    const mod = await givenHelpers(cachedHash, currentHash);

    await mod.ensureBinary();

    expect(copyFileMock.mock.calls).toEqual([[bundledPath, STAGED_PATH]]);
    expect(renameMock.mock.calls).toEqual([
      [copyFileMock.mock.calls[0]?.[1], EXPECTED_BINARY_PATH],
    ]);
    expect(writeFileMock.mock.calls).toEqual([[EXPECTED_HASH_PATH, currentHash, "utf-8"]]);
    expect(writeFileMock.mock.invocationCallOrder[0]).toBeGreaterThan(
      renameMock.mock.invocationCallOrder[0]!,
    );
    // Neither swiftc nor strip: stripping would break the signature.
    expect(execFileAsyncMock).not.toHaveBeenCalled();
  });

  it.each([
    ["was built from other sources", null, "hash-of-other-sources"],
    ["was built from the same old sources as the stale one", "older-hash", "older-hash"],
    ["does not name its sources", null, null],
  ])("compiles when the bundled copy %s", async (_case, cachedHash, bundledHash) => {
    const mod = await givenHelpers(cachedHash, bundledHash);

    await mod.ensureBinary();

    expect(copyFileMock).not.toHaveBeenCalled();
    expect(swiftcCalls()).toHaveLength(1);
    expect(writeFileMock).toHaveBeenLastCalledWith(
      EXPECTED_HASH_PATH,
      await compiledSwiftSourceHash(),
      "utf-8",
    );
  });

  it("compiles when the bundled copy cannot be read", async () => {
    const mod = await givenHelpers(null, await compiledSwiftSourceHash());
    copyFileMock.mockRejectedValue(new Error("ENOENT"));
    const lines = captureLog();

    await mod.ensureBinary();

    expect(swiftcCalls()).toHaveLength(1);
    expect(renameMock.mock.calls).toEqual([[outputPath(swiftcCalls()[0]), EXPECTED_BINARY_PATH]]);
    expect(withoutLockdown(lines)).toEqual([
      "[warn] (swift) bundled-helper-failed error=Error message=[redacted]",
    ]);
  });

  it("leaves a current helper alone", async () => {
    const currentHash = await compiledSwiftSourceHash();
    const mod = await givenHelpers(currentHash, currentHash);

    await mod.ensureBinary();

    expect(copyFileMock).not.toHaveBeenCalled();
    expect(execFileAsyncMock).not.toHaveBeenCalled();
  });
});

describe("helper modes", () => {
  beforeEach(async () => {
    setReadFileForSourceAndHash(FAKE_SOURCE, await compiledSwiftSourceHash());
    accessMock.mockResolvedValue(undefined);
    runSwiftHelperProcessMock.mockResolvedValue({ stdout: "denied\n", stderr: "", exitCode: 0 });
  });

  it.each([
    ["status", { args: ["--status"] }],
    ["request-access", { args: ["--request-access"], interactive: true }],
    ["events", { args: [] }],
  ] as const)("passes the arguments of the %s mode", async (mode, options) => {
    const mod = await loadModule();

    await expect(mod.runSwiftHelper(undefined, mode)).resolves.toBe("denied");
    expect(runSwiftHelperProcessMock.mock.calls).toEqual([
      [{ binaryPath: EXPECTED_BINARY_PATH, ...options }],
    ]);
  });
});

describe("isSwiftHelperReady", () => {
  it.each([
    ["is built from these sources", true, true, true],
    ["is built from other sources", true, false, false],
    ["is missing", false, true, false],
  ])("does not build, and tells whether the helper %s", async (_case, executable, current, ready) => {
    const hash = current ? await compiledSwiftSourceHash() : "other-hash";
    setReadFileForSourceAndHash(FAKE_SOURCE, hash);
    if (executable) accessMock.mockResolvedValue(undefined);
    else accessMock.mockRejectedValue(new Error("ENOENT"));
    const mod = await loadModule();

    await expect(mod.isSwiftHelperReady()).resolves.toBe(ready);
    expect(execFileAsyncMock).not.toHaveBeenCalled();
    expect(runSwiftHelperProcessMock).not.toHaveBeenCalled();
  });
});describe("failed build cooldown", () => {
  const missingCompiler = Object.assign(new Error("spawn swiftc ENOENT"), { code: "ENOENT" });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setReadFileForSourceAndHash(FAKE_SOURCE, null);
    accessMock.mockRejectedValue(new Error("ENOENT"));
    execFileAsyncMock.mockRejectedValue(missingCompiler);
  });

  it("gives every caller the stored error without another compile until it ends", async () => {
    const mod = await loadModule();
    const lines = captureLog();
    const [first, shared] = await Promise.allSettled([mod.ensureBinary(), mod.ensureBinary()]);
    const poll = await Promise.allSettled([mod.runSwiftHelper(new AbortController().signal)]);
    vi.setSystemTime(Date.now() + mod.BUILD_FAILURE_COOLDOWN_MS - 1);
    const warmup = await Promise.allSettled([mod.ensureBinary()]);

    expect(first).toMatchObject({ status: "rejected" });
    expect([shared, poll[0], warmup[0]]).toEqual([first, first, first]);
    expect(withoutLockdown(lines)).toEqual([
      "[warn] (swift) build-failed error=MissingCompilerError code=ENOENT message=[redacted]",
    ]);
    expect(swiftcCalls()).toHaveLength(1);
    expect(runSwiftHelperProcessMock).not.toHaveBeenCalled();
  });

  it("runs a normal cycle once it has ended", async () => {
    const mod = await loadModule();
    await expect(mod.ensureBinary()).rejects.toThrow();
    vi.setSystemTime(Date.now() + mod.BUILD_FAILURE_COOLDOWN_MS);
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    await expect(mod.ensureBinary()).resolves.toBeUndefined();
    expect(swiftcCalls()).toHaveLength(2);
  });

  it("covers a build that fails after the compiler", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
    writeFileMock.mockImplementation(async (path: string) => {
      if (path === EXPECTED_HASH_PATH) throw new Error("hash write failed");
    });
    const mod = await loadModule();

    await expect(mod.ensureBinary()).rejects.toThrow("hash write failed");
    writeFileMock.mockResolvedValue(undefined);
    await expect(mod.ensureBinary()).rejects.toThrow("hash write failed");

    expect(swiftcCalls()).toHaveLength(1);
  });

  it("ends early on request", async () => {
    const mod = await loadModule();
    await expect(mod.ensureBinary()).rejects.toThrow();
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    mod.clearBuildCooldown();

    await expect(mod.ensureBinary()).resolves.toBeUndefined();
    expect(swiftcCalls()).toHaveLength(2);
  });

  it("does not apply to changed sources", async () => {
    const mod = await loadModule();
    await expect(mod.ensureBinary()).rejects.toThrow();
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
    statMock.mockResolvedValue({ mtimeMs: 2_000 });
    setReadFileForSourceAndHash(Buffer.from("updated-events-source"), null);

    await expect(mod.ensureBinary()).resolves.toBeUndefined();
    expect(swiftcCalls()).toHaveLength(2);
  });

  it("keeps the watch sidecar's restarts from building", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    await loadModule();
    const sidecar = await import("../../src/main/swift/calendar-watch-sidecar.js");
    /** Resolves when the sidecar has given up on its next attempt and set the timer for another. */
    const nextFailure = (): Promise<void> =>
      new Promise((resolve) => {
        vi.spyOn(console, "log").mockImplementation((line: unknown) => {
          if (/Restarting in|Giving up/.test(String(line))) resolve();
        });
      });

    let failure = nextFailure();
    sidecar.startWatchSidecar(() => {});
    await failure;
    // Its five restarts, and the first one after its own cooldown.
    for (const delayMs of [1_000, 2_000, 4_000, 8_000, 16_000, 5 * 60_000]) {
      failure = nextFailure();
      vi.advanceTimersByTime(delayMs);
      await failure;
    }
    sidecar.stopWatchSidecar();
    vi.mocked(console.log).mockRestore();

    expect(swiftcCalls()).toHaveLength(1);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("still allows the one rebuild of a helper that cannot run", async () => {
    const mod = await loadModule();
    await expect(mod.ensureBinary()).rejects.toThrow();
    // Another copy of the app installed a helper meanwhile, and it is damaged.
    setReadFileForSourceAndHash(FAKE_SOURCE, await compiledSwiftSourceHash());
    accessMock.mockResolvedValue(undefined);
    unlinkMock.mockImplementation(async (path: string) => {
      if (path === EXPECTED_BINARY_PATH) accessMock.mockRejectedValue(new Error("ENOENT"));
    });
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
    runSwiftHelperProcessMock
      .mockRejectedValueOnce(processError("spawn", { spawnCode: "ENOEXEC" }))
      .mockResolvedValueOnce({ stdout: "fresh", stderr: "", exitCode: 0 });

    await expect(mod.runSwiftHelper()).resolves.toBe("fresh");
    expect(swiftcCalls()).toHaveLength(2);
  });
});

describe("cancelling a build", () => {
  /** `swiftc` that runs until it is released or its signal aborts, like the real `execFile`. */
  function holdCompiler(): {
    readonly started: Promise<void>;
    readonly release: () => void;
    readonly stopped: ReturnType<typeof vi.fn>;
  } {
    const started = Promise.withResolvers<void>();
    const compiled = Promise.withResolvers<{ stdout: string; stderr: string }>();
    const stopped = vi.fn();
    execFileAsyncMock.mockImplementationOnce(
      (_command: string, _args: string[], options: { signal?: AbortSignal }) => {
        started.resolve();
        options.signal?.addEventListener("abort", () => {
          stopped();
          compiled.reject(new DOMException("The operation was aborted", "AbortError"));
        });
        return compiled.promise;
      },
    );
    return {
      started: started.promise,
      release: () => compiled.resolve({ stdout: "", stderr: "" }),
      stopped,
    };
  }

  beforeEach(() => {
    setReadFileForSourceAndHash(FAKE_SOURCE, null);
    accessMock.mockRejectedValue(new Error("ENOENT"));
  });

  it("stops swiftc when the only waiting caller aborts, without a retry or a cooldown", async () => {
    const compiler = holdCompiler();
    const mod = await loadModule();
    const poll = new AbortController();
    const result = mod.runSwiftHelper(poll.signal);
    await compiler.started;

    poll.abort();

    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(compiler.stopped).toHaveBeenCalledOnce();
    await expect(mod.ensureBinary()).resolves.toBeUndefined();
    expect(swiftcCalls()).toHaveLength(2);
  });

  it("keeps building for a caller that still waits", async () => {
    const compiler = holdCompiler();
    const mod = await loadModule();
    const poll = new AbortController();
    const cancelled = mod.runSwiftHelper(poll.signal);
    const warmup = mod.ensureBinary();
    await compiler.started;

    poll.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(compiler.stopped).not.toHaveBeenCalled();
    compiler.release();

    await expect(warmup).resolves.toBeUndefined();
    expect(swiftcCalls()).toHaveLength(1);
  });

  it("does not start a build for a caller that has already aborted", async () => {
    const mod = await loadModule();
    await expect(mod.runSwiftHelper(AbortSignal.abort())).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(execFileAsyncMock).not.toHaveBeenCalled();
  });
});

describe("ensureBinary source-hash memoization", () => {
  it("reuses cached source hash across calls when mtime is unchanged (no repeated source read)", async () => {
    const expectedHash = await compiledSwiftSourceHash();
    setReadFileForSourceAndHash(FAKE_SOURCE, expectedHash);
    accessMock.mockResolvedValue(undefined);
    statMock.mockResolvedValue({ mtimeMs: 12_345 });

    const mod = await loadModule();
    await mod.ensureBinary();
    await mod.ensureBinary();
    await mod.ensureBinary();

    const sourceReads = readFileMock.mock.calls.filter((c) => c[0] !== EXPECTED_HASH_PATH);
    expect(sourceReads.length).toBe(2);
    expect(execFileAsyncMock).not.toHaveBeenCalled();
    expect(unlinkMock).not.toHaveBeenCalled();
  });

  it("invalidates the memoized source hash when mtime changes", async () => {
    const expectedHash = await compiledSwiftSourceHash();
    setReadFileForSourceAndHash(FAKE_SOURCE, expectedHash);
    accessMock.mockResolvedValue(undefined);
    statMock
      .mockResolvedValueOnce({ mtimeMs: 1_000 })
      .mockResolvedValueOnce({ mtimeMs: 1_000 })
      .mockResolvedValueOnce({ mtimeMs: 2_000 })
      .mockResolvedValueOnce({ mtimeMs: 2_000 });

    const mod = await loadModule();
    await mod.ensureBinary();
    await mod.ensureBinary();

    const sourceReads = readFileMock.mock.calls.filter((c) => c[0] !== EXPECTED_HASH_PATH);
    expect(sourceReads.length).toBe(4);
  });

  it("surfaces the clear readSwiftSource error when the source file is missing", async () => {
    // Both stat and readFile fail with ENOENT for the source path; readFile
    // for the hash sidecar should never be reached.
    statMock.mockRejectedValue(
      Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }),
    );
    readFileMock.mockImplementation(async (path: string) => {
      if (path === EXPECTED_HASH_PATH) {
        throw new Error("hash sidecar should not be read when source missing");
      }
      throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    });

    const mod = await loadModule();
    await expect(mod.ensureBinary()).rejects.toThrow(/Swift sources not found/);
  });
});

describe("runSwiftHelper", () => {
  it("returns trimmed stdout from the binary on the happy path", async () => {
    const expectedHash = await compiledSwiftSourceHash();
    setReadFileForSourceAndHash(FAKE_SOURCE, expectedHash);
    accessMock.mockResolvedValue(undefined);

    runSwiftHelperProcessMock.mockResolvedValueOnce({
      stdout: "  line1\nline2  \n",
      stderr: "",
      exitCode: 0,
    });

    const mod = await loadModule();
    const out = await mod.runSwiftHelper();

    expect(out).toBe("line1\nline2");
    expect(runSwiftHelperProcessMock).toHaveBeenCalledWith(
      expect.objectContaining({ binaryPath: EXPECTED_BINARY_PATH, args: [] }),
    );
    expect(unlinkMock).not.toHaveBeenCalled();
  });

  it("recompiles once on integrity spawn ENOENT after revalidation", async () => {
    const expectedHash = await compiledSwiftSourceHash();
    setReadFileForSourceAndHash(FAKE_SOURCE, expectedHash);
    accessMock
      .mockResolvedValueOnce(undefined) // ensureBinary finds the cached helper
      .mockRejectedValueOnce(new Error("ENOENT")) // revalidateIntegrityFailure
      .mockRejectedValueOnce(new Error("ENOENT")) // ensureBinary before the recompile
      .mockResolvedValue(undefined);

    // Use duck-typed error so class identity survives vi.resetModules
    const spawnEnoent = Object.assign(new Error("spawn ENOENT"), {
      name: "SwiftHelperProcessError",
      failureKind: "spawn",
      spawnCode: "ENOENT",
      exitCode: undefined,
      signal: undefined,
      stdout: "",
      stderr: "",
    });

    runSwiftHelperProcessMock.mockRejectedValueOnce(spawnEnoent).mockResolvedValueOnce({
      stdout: "fresh-output\n",
      stderr: "",
      exitCode: 0,
    });

    // After invalidate, ensureBinary recompiles via execFile (swiftc + strip)
    execFileAsyncMock
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: "", stderr: "" });

    const mod = await loadModule();
    const out = await mod.runSwiftHelper();

    expect(out).toBe("fresh-output");
    expect(unlinkMock).toHaveBeenCalledWith(EXPECTED_BINARY_PATH);
    expect(unlinkMock).toHaveBeenCalledWith(EXPECTED_HASH_PATH);
    expect(runSwiftHelperProcessMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: "EMFILE", error: processError("spawn", { spawnCode: "EMFILE" }) },
    { name: "ENFILE", error: processError("spawn", { spawnCode: "ENFILE" }) },
    { name: "an abort", error: processError("abort") },
    { name: "a signal", error: processError("signal", { signal: "SIGKILL" }) },
    { name: "a stderr overflow", error: processError("stderr-overflow") },
    { name: "exit 3", error: processError("exit", { exitCode: 3 }) },
    { name: "exit 4", error: processError("exit", { exitCode: 4 }) },
  ])("neither deletes nor recompiles the binary after $name", async ({ error }) => {
    setReadFileForSourceAndHash(FAKE_SOURCE, await compiledSwiftSourceHash());
    accessMock.mockResolvedValue(undefined);
    runSwiftHelperProcessMock.mockRejectedValueOnce(error);

    const mod = await loadModule();
    await expect(mod.runSwiftHelper()).rejects.toMatchObject({ name: "SwiftHelperError" });

    expect(unlinkMock).not.toHaveBeenCalled();
    expect(execFileAsyncMock).not.toHaveBeenCalled();
    expect(runSwiftHelperProcessMock).toHaveBeenCalledTimes(1);
  });

  it("does not recompile on timeout", async () => {
    const { SwiftHelperProcessError } =
      await import("../../src/main/swift/swift-helper-process.js");
    const expectedHash = await compiledSwiftSourceHash();
    setReadFileForSourceAndHash(FAKE_SOURCE, expectedHash);
    accessMock.mockResolvedValue(undefined);

    runSwiftHelperProcessMock.mockRejectedValueOnce(
      new SwiftHelperProcessError("timeout", "timed out", { signal: "SIGTERM" }),
    );

    const mod = await loadModule();
    const failure: unknown = await mod.runSwiftHelper().catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: "SwiftHelperError", message: "timed out" });
    const lines = captureLog();
    calendarLog.warn("x", { error: failure });
    expect(lines).toEqual([
      "[warn] (calendar) x reason=timeout signal=SIGTERM error=SwiftHelperError message=[redacted]",
    ]);
    expect(unlinkMock).not.toHaveBeenCalled();
    expect(runSwiftHelperProcessMock).toHaveBeenCalledTimes(1);
  });

  it("does not recompile on stdout overflow", async () => {
    const { SwiftHelperProcessError } =
      await import("../../src/main/swift/swift-helper-process.js");
    const expectedHash = await compiledSwiftSourceHash();
    setReadFileForSourceAndHash(FAKE_SOURCE, expectedHash);
    accessMock.mockResolvedValue(undefined);

    runSwiftHelperProcessMock.mockRejectedValueOnce(
      new SwiftHelperProcessError("stdout-overflow", "overflow"),
    );

    const mod = await loadModule();
    await expect(mod.runSwiftHelper()).rejects.toThrow(/overflow|Swift helper/);
    expect(unlinkMock).not.toHaveBeenCalled();
  });

  it("does not recompile on semantic permission exit", async () => {
    const { SwiftHelperProcessError } =
      await import("../../src/main/swift/swift-helper-process.js");
    const expectedHash = await compiledSwiftSourceHash();
    setReadFileForSourceAndHash(FAKE_SOURCE, expectedHash);
    accessMock.mockResolvedValue(undefined);

    runSwiftHelperProcessMock.mockRejectedValueOnce(
      new SwiftHelperProcessError("exit", "permission", {
        exitCode: 2,
        stderr: "denied",
      }),
    );

    const mod = await loadModule();
    await expect(mod.runSwiftHelper()).rejects.toMatchObject({
      name: "SwiftHelperError",
      kind: "permission-denied",
      exitCode: 2,
    });
    expect(unlinkMock).not.toHaveBeenCalled();
  });

  it("throws when recompile after integrity spawn fails", async () => {
    const setTimeoutSpy = mockImmediateSetTimeout();
    try {
      const expectedHash = await compiledSwiftSourceHash();
      setReadFileForSourceAndHash(FAKE_SOURCE, expectedHash);
      accessMock
        .mockResolvedValueOnce(undefined) // initial ensureBinary
        .mockRejectedValueOnce(new Error("ENOENT")) // revalidateIntegrityFailure
        .mockRejectedValueOnce(new Error("ENOENT")); // ensureBinary during recompile

      runSwiftHelperProcessMock.mockRejectedValueOnce(
        Object.assign(new Error("spawn ENOENT"), {
          name: "SwiftHelperProcessError",
          failureKind: "spawn",
          spawnCode: "ENOENT",
          exitCode: undefined,
          signal: undefined,
          stdout: "",
          stderr: "",
        }),
      );

      for (let i = 0; i < 10; i++) {
        execFileAsyncMock.mockRejectedValueOnce(new Error(`swiftc fail ${i}`));
      }

      const mod = await loadModule();
      await expect(mod.runSwiftHelper()).rejects.toThrow(/swiftc fail/);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});

describe("Swift source compilation", () => {
  it("compiles generated source from both dev Swift files", async () => {
    setReadFileForSourceAndHash(FAKE_EVENT_SOURCE, null);
    accessMock.mockRejectedValueOnce(new Error("ENOENT"));

    const mod = await loadModule();
    await mod.ensureBinary();

    const eventReadCall = readFileMock.mock.calls.find(
      (c) =>
        typeof c[0] === "string" && c[0].endsWith(join("src", "main", "googlemeet-events.swift")),
    );
    expect(eventReadCall).toBeDefined();
    expect(eventReadCall![0] as string).not.toContain(".asar");

    const identityReadCall = readFileMock.mock.calls.find(
      (c) =>
        typeof c[0] === "string" && String(c[0]).endsWith(join("event-occurrence-identity.swift")),
    );
    expect(identityReadCall).toBeDefined();

    const swiftCall = execFileAsyncMock.mock.calls.find((c) => c[0] === "swiftc");
    expect(swiftCall).toBeDefined();
    const args = swiftCall![1] as string[];
    expect(args[0]).toBe(EXPECTED_COMPILED_SWIFT_SOURCE_PATH);
    expect(writeFileMock).toHaveBeenCalledWith(
      EXPECTED_COMPILED_SWIFT_SOURCE_PATH,
      FAKE_COMPILED_SOURCE,
    );
    // Order freeze: identity first, then events (not the reverse).
    expect(
      FAKE_COMPILED_SOURCE.equals(
        Buffer.concat([FAKE_EVENT_SOURCE, Buffer.from("\n"), FAKE_IDENTITY_SOURCE]),
      ),
    ).toBe(false);
  });
});

describe.skipIf(process.platform !== "darwin")("a damaged helper on disk", () => {
  let cacheRoot = "";
  let files: typeof import("node:fs/promises");
  const helper = (output: string): string => `#!/bin/sh\necho ${output}\n`;

  /** Stand-in for `swiftc` that writes the given content to its output path. */
  function compilerWrites(content: string | Buffer, failure?: Error): void {
    execFileAsyncMock.mockImplementation(async (command: string, args: string[]) => {
      if (command === "swiftc") {
        await files.writeFile(args[args.indexOf("-o") + 1]!, content);
        if (failure !== undefined) throw failure;
      }
      return { stdout: "", stderr: "" };
    });
  }

  async function truncatedExecutable(): Promise<Buffer> {
    const source = await files.open(process.execPath);
    try {
      return (await source.read(Buffer.alloc(4096), 0, 4096, 0)).buffer;
    } finally {
      await source.close();
    }
  }

  beforeEach(async () => {
    files = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const childProcess =
      await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const helperProcess = await vi.importActual<
      typeof import("../../src/main/swift/swift-helper-process.js")
    >("../../src/main/swift/swift-helper-process.js");
    cacheRoot = await files.mkdtemp(join(tmpdir(), "gogmeet-binary-cache-"));
    vi.stubEnv("TMPDIR", cacheRoot);

    accessMock.mockImplementation(files.access);
    mkdirMock.mockImplementation(files.mkdir);
    writeFileMock.mockImplementation(files.writeFile);
    unlinkMock.mockImplementation(files.unlink);
    copyFileMock.mockImplementation(files.copyFile);
    renameMock.mockImplementation(files.rename);
    readdirMock.mockImplementation(files.readdir);
    readFileMock.mockImplementation(async (path: string, encoding?: BufferEncoding) => {
      if (path.startsWith(cacheRoot)) return files.readFile(path, encoding);
      return path.endsWith("event-occurrence-identity.swift")
        ? FAKE_IDENTITY_SOURCE
        : FAKE_EVENT_SOURCE;
    });
    spawnMock.mockImplementation(childProcess.spawn);
    runSwiftHelperProcessMock.mockImplementation(helperProcess.runSwiftHelperProcess);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await files.rm(cacheRoot, { recursive: true, force: true });
  });

  it("is replaced by one rebuild although its source hash matches", async () => {
    const mod = await loadModule();
    compilerWrites(helper("first build"));
    await expect(mod.runSwiftHelper()).resolves.toBe("first build");
    await files.writeFile(mod.BINARY_PATH, await truncatedExecutable());
    await expect(mod.verifyBinaryHash()).resolves.toBe(true);

    compilerWrites(helper("rebuilt"));
    await expect(mod.runSwiftHelper()).resolves.toBe("rebuilt");

    expect(swiftcCalls()).toHaveLength(2);
    expect((await files.stat(mod.BINARY_DIR)).mode & 0o777).toBe(0o700);
    expect((await files.stat(mod.BINARY_PATH)).mode & 0o777).toBe(0o700);
  });

  it("is an error when the rebuilt helper cannot run either, and later polls do not rebuild", async () => {
    const mod = await loadModule();
    compilerWrites(helper("first build"));
    await mod.ensureBinary();
    const damaged = await truncatedExecutable();
    await files.writeFile(mod.BINARY_PATH, damaged);

    compilerWrites(damaged);
    await expect(mod.runSwiftHelper()).rejects.toMatchObject({ name: "SwiftHelperError" });
    expect(swiftcCalls()).toHaveLength(2);

    await expect(mod.runSwiftHelper()).rejects.toMatchObject({ name: "SwiftHelperError" });
    expect(swiftcCalls()).toHaveLength(2);
  });

  it("never comes from a build that fails halfway: the previous helper and hash stay", async () => {
    const mod = await loadModule();
    compilerWrites(helper("previous"));
    await mod.ensureBinary();
    await files.writeFile(mod.HASH_PATH, "hash-of-older-sources");

    compilerWrites(
      "half a hel",
      Object.assign(new Error("spawn swiftc ENOENT"), { code: "ENOENT" }),
    );
    await expect(mod.ensureBinary()).rejects.toThrow();

    await expect(files.readFile(mod.BINARY_PATH, "utf-8")).resolves.toBe(helper("previous"));
    await expect(files.readFile(mod.HASH_PATH, "utf-8")).resolves.toBe("hash-of-older-sources");
    expect((await files.readdir(mod.BINARY_DIR)).sort()).toEqual([
      "googlemeet-events",
      "googlemeet-events.swift",
      "source.hash",
    ]);
  });

  it("does not outlive the next build when a crash left it under its temporary name", async () => {
    const mod = await loadModule();
    await files.mkdir(mod.BINARY_DIR);
    await files.writeFile(join(mod.BINARY_DIR, "googlemeet-events.crashed.tmp"), "half a hel");

    compilerWrites(helper("fresh"));
    await mod.ensureBinary();

    expect((await files.readdir(mod.BINARY_DIR)).sort()).toEqual([
      "googlemeet-events",
      "googlemeet-events.swift",
      "source.hash",
    ]);
  });

  describe("in a packaged app", () => {
    const missingCompiler = Object.assign(new Error("spawn swiftc ENOENT"), { code: "ENOENT" });

    /** The app ships this helper, and its hash says that it was built from the current sources. */
    async function packagedAppWith(bundled: string | Buffer) {
      const resources = join(cacheRoot, "Resources");
      const sources = join(resources, "app.asar.unpacked", "src", "main");
      await files.mkdir(join(sources, "swift"), { recursive: true });
      await files.writeFile(join(sources, "googlemeet-events.swift"), FAKE_EVENT_SOURCE);
      await files.writeFile(
        join(sources, "swift", "event-occurrence-identity.swift"),
        FAKE_IDENTITY_SOURCE,
      );
      const bundledPath = join(resources, BUNDLED_HELPER_NAME);
      await files.writeFile(bundledPath, bundled, { mode: 0o755 });
      await files.writeFile(`${bundledPath}.source.hash`, await compiledSwiftSourceHash());
      usePackagedApp(resources);
      return loadModule();
    }

    it("runs the bundled copy from the private cache, without a compiler", async () => {
      const mod = await packagedAppWith(helper("bundled"));

      await expect(mod.runSwiftHelper()).resolves.toBe("bundled");

      expect(execFileAsyncMock).not.toHaveBeenCalled();
      expect((await files.stat(mod.BINARY_DIR)).mode & 0o777).toBe(0o700);
      expect((await files.stat(mod.BINARY_PATH)).mode & 0o777).toBe(0o700);
      expect((await files.readdir(mod.BINARY_DIR)).sort()).toEqual([
        "googlemeet-events",
        "source.hash",
      ]);
    });

    it("rebuilds once on the device when macOS refuses to run the bundled copy", async () => {
      const mod = await packagedAppWith(await truncatedExecutable());
      compilerWrites(helper("rebuilt"));

      await expect(mod.runSwiftHelper()).resolves.toBe("rebuilt");
      await expect(mod.runSwiftHelper()).resolves.toBe("rebuilt");

      expect(copyFileMock).toHaveBeenCalledOnce();
      expect(swiftcCalls()).toHaveLength(1);
    });

    it("does not bring a refused copy back while there is no compiler, until the user retries", async () => {
      const mod = await packagedAppWith(await truncatedExecutable());
      compilerWrites("", missingCompiler);

      await expect(mod.runSwiftHelper()).rejects.toThrow("Xcode Command Line Tools");
      await expect(mod.runSwiftHelper()).rejects.toThrow("Xcode Command Line Tools");
      expect(copyFileMock).toHaveBeenCalledOnce();
      expect(swiftcCalls()).toHaveLength(1);

      mod.clearBuildCooldown();
      await expect(mod.runSwiftHelper()).rejects.toThrow("Xcode Command Line Tools");
      expect(copyFileMock).toHaveBeenCalledTimes(2);
      expect(swiftcCalls()).toHaveLength(2);
    });

    it("rebuilds once on the device when the installed copy was damaged later", async () => {
      const mod = await packagedAppWith(helper("bundled"));
      await expect(mod.runSwiftHelper()).resolves.toBe("bundled");
      await files.writeFile(mod.BINARY_PATH, await truncatedExecutable());
      compilerWrites(helper("rebuilt"));

      await expect(mod.runSwiftHelper()).resolves.toBe("rebuilt");

      expect(copyFileMock).toHaveBeenCalledOnce();
      expect(swiftcCalls()).toHaveLength(1);
    });

    it("keeps the bundled copy when it runs and reports an error", async () => {
      const mod = await packagedAppWith("#!/bin/sh\nexit 4\n");

      await expect(mod.runSwiftHelper()).rejects.toMatchObject({ exitCode: 4 });
      await expect(mod.runSwiftHelper()).rejects.toMatchObject({ exitCode: 4 });

      expect(copyFileMock).toHaveBeenCalledOnce();
      expect(execFileAsyncMock).not.toHaveBeenCalled();
    });

    it("keeps the previous helper when neither copying nor compiling works", async () => {
      const mod = await packagedAppWith(helper("previous"));
      await mod.ensureBinary();
      await files.writeFile(mod.HASH_PATH, "hash-of-older-sources");
      copyFileMock.mockImplementation(async (_from: string, to: string) => {
        await files.writeFile(to, "half a hel");
        throw new Error("ENOSPC");
      });
      compilerWrites("half a hel", missingCompiler);

      await expect(mod.ensureBinary()).rejects.toThrow();

      await expect(files.readFile(mod.BINARY_PATH, "utf-8")).resolves.toBe(helper("previous"));
      await expect(files.readFile(mod.HASH_PATH, "utf-8")).resolves.toBe("hash-of-older-sources");
      expect((await files.readdir(mod.BINARY_DIR)).sort()).toEqual([
        "googlemeet-events",
        "googlemeet-events.swift",
        "source.hash",
      ]);
    });
  });
});
