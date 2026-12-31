import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildPackagedHelper, SWIFT_SOURCES } from "../../scripts/swift-helper-package.mjs";
import { compileWithRetries, stripBinary } from "../../src/main/swift/binary-compiler.js";
import { HAS_SWIFT_COMPILER, SWIFT_BUILD_TIMEOUT_MS } from "../main/swift/swift-toolchain.js";

type Run = (command: string, args: readonly string[]) => Promise<{ stdout: string }>;

const { execFileAsyncMock } = vi.hoisted(() => ({ execFileAsyncMock: vi.fn() }));
vi.mock("node:child_process", async (importActual) => {
  const { promisify } = await import("node:util");
  const actual = await importActual<typeof import("node:child_process")>();
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: execFileAsyncMock });
  return { ...actual, execFile };
});

/** The app modules see themselves inside app.asar, as in a packaged app. */
vi.mock("node:url", async (importActual) => ({
  ...(await importActual<typeof import("node:url")>()),
  fileURLToPath: () => join("Resources", "app.asar", "lib", "main", "index.cjs"),
}));

const ARCHITECTURES = ["arm64", "x64"] as const;
const HOST_ARCH = Object.getOwnPropertyDescriptor(process, "arch")!;

/** Bytes that a detour through a string, or a cleanup of line ends, would change. */
const SOURCES = [
  Buffer.from([0xef, 0xbb, 0xbf, 0x2f, 0x2f, 0xff, 0xfe, 0x0d, 0x0a, 0x0a]),
  Buffer.from("  // events without a last newline\r\n// \u00e9"),
];

describe("buildPackagedHelper", () => {
  let directory: string;
  let appPath: string;
  const resources = (): string => join(appPath, "Contents", "Resources");

  async function writeSources(contents: readonly Buffer[]): Promise<void> {
    for (const [index, source] of SWIFT_SOURCES.entries()) {
      const path = join(resources(), "app.asar.unpacked", source);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents[index]!);
    }
  }

  /** Stand-in for `swiftc` and `strip`: the "helper" names its target and holds its source. */
  const compile: Run = async (command, args) => {
    if (command === "swiftc") {
      const target = args[args.indexOf("-target") + 1]!;
      const output = args[args.indexOf("-o") + 1]!;
      await writeFile(output, Buffer.concat([Buffer.from(target), await readFile(args[0]!)]));
    }
    return { stdout: "" };
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "gogmeet-helper-package-"));
    appPath = join(directory, "GogMeet.app");
    await writeSources(SOURCES);
    execFileAsyncMock.mockReset();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    Object.defineProperty(process, "arch", HOST_ARCH);
    Reflect.deleteProperty(process, "resourcesPath");
    await rm(directory, { recursive: true, force: true });
  });

  it.each(ARCHITECTURES)("makes a helper that the packaged %s app accepts", async (arch) => {
    execFileAsyncMock.mockImplementation(compile);
    await buildPackagedHelper(appPath, arch);
    const packagedBytes = await readFile(join(resources(), `googlemeet-events-${arch}`));
    execFileAsyncMock.mockClear();
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, directory);
    Object.defineProperty(process, "arch", { ...HOST_ARCH, value: arch });
    Object.defineProperty(process, "resourcesPath", { value: resources(), configurable: true });
    vi.resetModules();
    const { ensureBinary } = await import("../../src/main/swift/binary-manager.js");
    const { BINARY_PATH, verifyBinaryHash } = await import("../../src/main/swift/binary-cache.js");

    await ensureBinary();

    // A hash, a name or a folder that the app does not expect makes it call the compiler.
    expect(execFileAsyncMock).not.toHaveBeenCalled();
    expect((await readFile(BINARY_PATH)).equals(packagedBytes)).toBe(true);
    await expect(verifyBinaryHash()).resolves.toBe(true);
  });

  it.each(ARCHITECTURES)("compiles for %s with the commands of the app", async (arch) => {
    const commands = async (source: string, output: string, build: () => Promise<void>) => {
      execFileAsyncMock.mockReset().mockImplementation(compile);
      await build();
      return execFileAsyncMock.mock.calls.map(([command, args]: [string, string[]]) => [
        command,
        ...args.map((arg) => (arg.endsWith(source) ? "<source>" : arg === output ? "<output>" : arg)),
      ]);
    };
    const packagedOutput = join(resources(), `googlemeet-events-${arch}`);
    const packagedCommands = await commands(".swift", packagedOutput, () =>
      buildPackagedHelper(appPath, arch),
    );
    const source = join(directory, "unit.swift");
    const output = join(directory, "helper");
    await writeFile(source, "");
    Object.defineProperty(process, "arch", { ...HOST_ARCH, value: arch });

    const appCommands = await commands(".swift", output, async () => {
      await compileWithRetries(source, output, new AbortController().signal);
      await stripBinary(output);
    });

    expect(packagedCommands).toEqual(appCommands);
    expect(packagedCommands.map(([command]) => command)).toEqual(["swiftc", "strip"]);
  });

  it.each(["swiftc", "strip"])("fails when %s fails, and leaves no hash", async (broken) => {
    execFileAsyncMock.mockImplementation(async (command: string, args: string[]) => {
      if (command === broken) throw new Error(`${broken} failed`);
      return compile(command, args);
    });

    await expect(buildPackagedHelper(appPath, "arm64")).rejects.toThrow(`${broken} failed`);

    expect((await readdir(resources())).filter((name) => name.endsWith(".hash"))).toEqual([]);
  });

  it.each(SWIFT_SOURCES)("fails when the app does not hold %s", async (source) => {
    await rm(join(resources(), "app.asar.unpacked", source));

    await expect(buildPackagedHelper(appPath, "arm64")).rejects.toMatchObject({ code: "ENOENT" });
    expect(execFileAsyncMock).not.toHaveBeenCalled();
  });

  it.skipIf(!HAS_SWIFT_COMPILER)(
    "builds the real helper for both architectures on one Mac",
    async () => {
      const { execFile } = await vi.importActual<typeof import("node:child_process")>(
        "node:child_process",
      );
      const { promisify } = await import("node:util");
      const run: Run = promisify(execFile);
      execFileAsyncMock.mockImplementation(run);
      const repository = join(import.meta.dirname, "../..");
      await writeSources(
        await Promise.all(SWIFT_SOURCES.map((source) => readFile(join(repository, source)))),
      );

      for (const [arch, name] of [
        ["arm64", "arm64"],
        ["x64", "x86_64"],
      ] as const) {
        await buildPackagedHelper(appPath, arch);

        const helper = join(resources(), `googlemeet-events-${arch}`);
        expect((await stat(helper)).mode & 0o111).toBe(0o111);
        expect((await run("lipo", ["-archs", helper])).stdout.trim()).toBe(name);
        expect((await run("vtool", ["-show-build", helper])).stdout).toMatch(/minos 13\.0$/m);
      }
    },
    SWIFT_BUILD_TIMEOUT_MS,
  );
});
